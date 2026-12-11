import { afterEach, describe, expect, it, vi } from "vitest";
import { publicKnowledgeIncompleteMessage } from "@delegate/runtime";
import type { GenerationItem } from "../src/generation-lease";

const mocks = vi.hoisted(() => ({
  prepare: vi.fn(), render: vi.fn(), sendMatrix: vi.fn(), complete: vi.fn(),
  admit: vi.fn(), recordAcceptance: vi.fn(),
}));

vi.mock("@delegate/web-data", async original => ({
  ...await original<typeof import("@delegate/web-data")>(),
  prepareGenerationMessageChannelDelivery: mocks.prepare,
  assertConversationChannelDeliveryAvailable: vi.fn(),
  renderPrivateChannelGenerationDeliveryText: mocks.render,
  admitGenerationMessageProviderDelivery: mocks.admit,
  recordGenerationMessageProviderAcceptance: mocks.recordAcceptance,
  markGenerationDeliveryComplete: mocks.complete,
  resolveTelegramBotRuntimeCredential: vi.fn(async () => ({ token: "123:synthetic-test", botId: "123" })),
  withActiveTelegramRepresentativeChannelFence: async (_: unknown, operation: () => Promise<unknown>) =>
    ({ executed: true, value: await operation() }),
  withGenerationMessageProviderDeliveryFence: async (_: unknown, __: unknown, send: () => Promise<unknown>) =>
    ({ executed: true, value: await send() }),
}));

vi.mock("../src/matrix-outbound", () => ({ sendMatrixRepresentativeMessage: mocks.sendMatrix }));

import { privateChannelSourceVerificationUnavailableStatement } from "@delegate/web-data";
import { buildProviderOutcomeUnknownRetry, deliverGenerationOutput } from "../src/generation-delivery";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("delivery of an incomplete public knowledge answer", () => {
  it.each(["matrix", "telegram"] as const)("keeps the stored notice once on first send and retry in %s", async channel => {
    const outputMessageId = "stored-reply";
    const text = "Stored reply";
    mocks.prepare.mockImplementation(async ({ leaseAttempt }) => ({
      allowNeedsHumanDelivery: false, publicKnowledgeIncomplete: true,
      deliveryAdmission: { attemptNumber: leaseAttempt, leaseToken: "synthetic" },
    }));
    mocks.render.mockResolvedValue(text);
    mocks.sendMatrix.mockRejectedValueOnce(new Error("confirmed transport failure")).mockResolvedValueOnce("matrix-reply");
    const fetchStub = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: false, description: "confirmed transport failure" }, { status: 429 }))
      .mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 1234 } }));
    vi.stubGlobal("fetch", fetchStub);
    const item = {
      channel, runId: "run", conversationId: "conversation", outboxId: "outbox", leaseAttempt: 1,
      userText: "Question", externalConversationId: "audience-thread", matrixSenderUserId: "@rep:fake",
      matrixEndpointLifecycleRevision: 1, telegramConnectionId: "123",
    } as GenerationItem;
    const config = { port: 4040, pollMs: 500, telegramConversationPlatformMode: "worker" as const };
    await expect(deliverGenerationOutput({ config, item, outputMessageId, text })).rejects.toThrow("confirmed transport failure");
    await deliverGenerationOutput({ config, item: { ...item, leaseAttempt: 2 }, outputMessageId, text });
    const delivered = channel === "matrix"
      ? mocks.sendMatrix.mock.calls.map(([payload]) => payload.text)
      : fetchStub.mock.calls.map(([, request]) => JSON.parse(request.body).text);
    expect(delivered).toEqual(Array(2).fill(`${publicKnowledgeIncompleteMessage}\n\n${text}`));
    expect(mocks.render.mock.calls.map(([input]) => input.text)).toEqual([text, text]);
    expect(mocks.complete).toHaveBeenCalledOnce();
  });
});

describe("final channel delivery evidence", () => {
  const item = {
    channel: "telegram", runId: "run", conversationId: "conversation", outboxId: "outbox", leaseAttempt: 1,
    userText: "Question", externalConversationId: "audience-thread", telegramConnectionId: "123",
  } as GenerationItem;
  const config = { port: 4040, pollMs: 500, telegramConversationPlatformMode: "worker" as const };

  it("records a source verification substitution at provider admission", async () => {
    mocks.prepare.mockResolvedValue({ deliveryAdmission: { attemptNumber: 1, leaseToken: "synthetic" } });
    mocks.render.mockRejectedValueOnce(new Error("cannot verify source"));
    const fetchStub = vi.fn().mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 1234 } }));
    vi.stubGlobal("fetch", fetchStub);

    await deliverGenerationOutput({ config, item, outputMessageId: "stored-reply", text: "Original reply" });

    expect(mocks.admit).toHaveBeenCalledWith(expect.objectContaining({
      deliveryText: privateChannelSourceVerificationUnavailableStatement,
      sourceVerificationNotice: true,
    }));
    expect(JSON.parse(fetchStub.mock.calls[0]![1].body).text).toBe(privateChannelSourceVerificationUnavailableStatement);
    expect(mocks.admit.mock.invocationCallOrder[0]).toBeLessThan(fetchStub.mock.invocationCallOrder[0]!);
  });

  it("keeps delivery pending reconciliation when Telegram succeeded but saving acceptance failed", async () => {
    mocks.prepare.mockResolvedValue({ deliveryAdmission: { attemptNumber: 1, leaseToken: "synthetic" } });
    mocks.render.mockResolvedValue("Original reply");
    mocks.recordAcceptance.mockRejectedValueOnce(new Error("database temporarily unavailable"));
    const fetchStub = vi.fn().mockResolvedValueOnce(Response.json({ ok: true, result: { message_id: 1234 } }));
    vi.stubGlobal("fetch", fetchStub);

    await expect(deliverGenerationOutput({ config, item, outputMessageId: "stored-reply", text: "Original reply" }))
      .rejects.toMatchObject({ code: "provider_acceptance_pending_commit" });
    expect(fetchStub).toHaveBeenCalledOnce();
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it.each([
    [429, { providerRejected: true }],
    [408, { providerOutcomeUnknown: true, providerOutcomeCode: "telegram_provider_outcome_unknown" }],
    [502, { providerOutcomeUnknown: true, providerOutcomeCode: "telegram_provider_outcome_unknown" }],
  ])("classifies Telegram HTTP %s using provider response evidence", async (status, retry) => {
    mocks.prepare.mockResolvedValue({ deliveryAdmission: { attemptNumber: 1, leaseToken: "synthetic" } });
    mocks.render.mockResolvedValue("Original reply");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ ok: false, description: "provider error" }, { status })));

    const error = await deliverGenerationOutput({ config, item, outputMessageId: "stored-reply", text: "Original reply" })
      .then(() => null, (failure: unknown) => failure);
    expect(buildProviderOutcomeUnknownRetry(error)).toEqual(retry);
  });
});
