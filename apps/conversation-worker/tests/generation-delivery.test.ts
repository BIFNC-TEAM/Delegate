import { afterEach, describe, expect, it, vi } from "vitest";
import { publicKnowledgeIncompleteMessage } from "@delegate/runtime";
import type { GenerationItem } from "../src/generation-lease";

const mocks = vi.hoisted(() => ({
  prepare: vi.fn(), render: vi.fn(), sendMatrix: vi.fn(), complete: vi.fn(),
  admit: vi.fn(), recordAcceptance: vi.fn(), resolveTelegramCredential: vi.fn(), checkFollowUp: vi.fn(),
}));

vi.mock("@delegate/web-data", async original => ({
  ...await original<typeof import("@delegate/web-data")>(),
  prepareGenerationMessageChannelDelivery: mocks.prepare,
  assertConversationChannelDeliveryAvailable: vi.fn(),
  renderPrivateChannelGenerationDeliveryText: mocks.render,
  admitGenerationMessageProviderDelivery: mocks.admit,
  recordGenerationMessageProviderAcceptance: mocks.recordAcceptance,
  markGenerationDeliveryComplete: mocks.complete,
  resolveTelegramBotRuntimeCredential: mocks.resolveTelegramCredential,
  checkFollowUpBeforeDispatch: mocks.checkFollowUp,
  hasPersistedTelegramBotConnections: vi.fn(async () => true),
  withActiveTelegramRepresentativeChannelFence: async (_: unknown, operation: (tx: unknown) => Promise<unknown>) =>
    ({ executed: true, value: await operation({ channel: "telegram" }) }),
  withGenerationMessageProviderDeliveryFence: async (_: unknown, __: unknown, send: () => Promise<unknown>) =>
    ({ executed: true, value: await send() }),
}));

vi.mock("../src/matrix-outbound", () => ({ sendMatrixRepresentativeMessage: mocks.sendMatrix }));

import { privateChannelSourceVerificationUnavailableStatement } from "@delegate/web-data";
import { buildProviderOutcomeUnknownRetry, deliverGenerationOutput, GenerationProviderPreSendError, sendTelegramMessage } from "../src/generation-delivery";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function acceptedTelegramReply(chatId = 4321) {
  return Response.json({ ok: true, result: { message_id: 1234, chat: { id: chatId } } });
}

describe("C018 Telegram operator and follow-up delivery", () => {
  const config = { port: 4040, pollMs: 500, telegramConversationPlatformMode: "worker" as const };
  const input = { config, conversationId: "conversation", chatId: "4321", connectionId: "123", text: "Reply" };
  const followUp = { outboxId: "outbox", leaseAttempt: 1, messageId: "message", followUpRequestId: "ask" };

  it("revalidates after resolving credentials and skips stale requests before marking a provider attempt", async () => {
    mocks.resolveTelegramCredential.mockResolvedValueOnce({ token: "123:synthetic-test", botId: "123" });
    mocks.checkFollowUp.mockResolvedValueOnce(false);
    const fetchStub = vi.fn();
    const onProviderRequestStart = vi.fn();
    vi.stubGlobal("fetch", fetchStub);
    await expect(sendTelegramMessage({ ...input, followUp, onProviderRequestStart }))
      .rejects.toMatchObject({ code: "follow_up_dispatch_skipped" });
    expect(mocks.resolveTelegramCredential).toHaveBeenCalledBefore(mocks.checkFollowUp);
    expect(mocks.checkFollowUp).toHaveBeenCalledWith(followUp, { channel: "telegram" });
    expect(onProviderRequestStart).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it.each([
    ["operator", { message_id: 1234, chat: { id: 9999 } }],
    ["operator", { message_id: 1234 }],
    ["follow-up", { message_id: 1234, chat: { id: 9999 } }],
    ["follow-up", { message_id: 1234 }],
  ] as const)("treats a missing or mismatched %s chat as unknown even with a message ID", async (kind, result) => {
    mocks.resolveTelegramCredential.mockResolvedValueOnce({ token: "123:synthetic-test", botId: "123" });
    mocks.checkFollowUp.mockResolvedValue(true);
    const fetchStub = vi.fn().mockResolvedValueOnce(Response.json({ ok: true, result }));
    vi.stubGlobal("fetch", fetchStub);
    const onProviderAccepted = vi.fn();
    const error = await sendTelegramMessage({ ...input, onProviderAccepted, ...(kind === "operator" ? {} : { followUp }) })
      .then(() => null, (failure: unknown) => failure);
    expect(onProviderAccepted).not.toHaveBeenCalled();
    expect(buildProviderOutcomeUnknownRetry(error)).toEqual({
      providerOutcomeUnknown: true, providerOutcomeCode: "telegram_provider_outcome_unknown",
    });
    expect(fetchStub).toHaveBeenCalledOnce();
  });
});

describe("delivery of an incomplete public knowledge answer", () => {
  it.each(["matrix", "telegram"] as const)("keeps the stored notice once on first send and retry in %s", async channel => {
    const outputMessageId = "stored-reply";
    const text = "Stored reply";
    mocks.resolveTelegramCredential.mockResolvedValue({ token: "123:synthetic-test", botId: "123" });
    mocks.prepare.mockImplementation(async ({ leaseAttempt }) => ({
      allowNeedsHumanDelivery: false, publicKnowledgeIncomplete: true,
      deliveryAdmission: { attemptNumber: leaseAttempt, leaseToken: "synthetic" },
    }));
    mocks.render.mockResolvedValue(text);
    mocks.sendMatrix.mockRejectedValueOnce(new Error("confirmed transport failure")).mockResolvedValueOnce("matrix-reply");
    const fetchStub = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: false, description: "confirmed transport failure" }, { status: 429 }))
      .mockResolvedValueOnce(acceptedTelegramReply());
    vi.stubGlobal("fetch", fetchStub);
    const item = {
      channel, runId: "run", conversationId: "conversation", outboxId: "outbox", leaseAttempt: 1,
      userText: "Question", externalConversationId: channel === "telegram" ? "4321" : "!audience:fake", matrixSenderUserId: "@rep:fake",
      matrixEndpointLifecycleRevision: 1, telegramConnectionId: "123",
    } as GenerationItem;
    const config = { port: 4040, pollMs: 500, telegramConversationPlatformMode: "worker" as const };
    await expect(deliverGenerationOutput({ config, item, outputMessageId, text })).rejects.toThrow("confirmed transport failure");
    await deliverGenerationOutput({ config, item: { ...item, leaseAttempt: 2 }, outputMessageId, text });
    const delivered = channel === "matrix"
      ? mocks.sendMatrix.mock.calls.map(([payload]) => payload.text)
      : fetchStub.mock.calls.map(([, request]) => JSON.parse(request.body).text);
    expect(delivered).toEqual(Array(2).fill(`${publicKnowledgeIncompleteMessage}\n\n${text}`));
    if (channel === "matrix") {
      expect(mocks.sendMatrix.mock.calls.map(([payload]) => payload.deliveryId)).toEqual(["run", "run"]);
    } else {
      const [originalRequest, retryRequest] = fetchStub.mock.calls;
      expect(retryRequest?.[0]).toBe(originalRequest?.[0]);
      expect(retryRequest?.[1].body).toBe(originalRequest?.[1].body);
    }
    expect(mocks.render.mock.calls.map(([input]) => input.text)).toEqual([text, text]);
    expect(mocks.complete).toHaveBeenCalledOnce();
  });
});

describe("final channel delivery evidence", () => {
  const item = {
    channel: "telegram", runId: "run", conversationId: "conversation", outboxId: "outbox", leaseAttempt: 1,
    userText: "Question", externalConversationId: "4321", telegramConnectionId: "123",
  } as GenerationItem;
  const config = { port: 4040, pollMs: 500, telegramConversationPlatformMode: "worker" as const };

  it("records a source verification substitution at provider admission", async () => {
    mocks.resolveTelegramCredential.mockResolvedValue({ token: "123:synthetic-test", botId: "123" });
    mocks.prepare.mockResolvedValue({ deliveryAdmission: { attemptNumber: 1, leaseToken: "synthetic" } });
    mocks.render.mockRejectedValueOnce(new Error("cannot verify source"));
    const fetchStub = vi.fn().mockResolvedValueOnce(acceptedTelegramReply());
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
    mocks.resolveTelegramCredential.mockResolvedValue({ token: "123:synthetic-test", botId: "123" });
    mocks.prepare.mockResolvedValue({ deliveryAdmission: { attemptNumber: 1, leaseToken: "synthetic" } });
    mocks.render.mockResolvedValue("Original reply");
    mocks.recordAcceptance.mockRejectedValueOnce(new Error("database temporarily unavailable"));
    const fetchStub = vi.fn().mockResolvedValueOnce(acceptedTelegramReply());
    vi.stubGlobal("fetch", fetchStub);

    await expect(deliverGenerationOutput({ config, item, outputMessageId: "stored-reply", text: "Original reply" }))
      .rejects.toMatchObject({ code: "provider_acceptance_pending_commit" });
    expect(fetchStub).toHaveBeenCalledOnce();
    expect(mocks.complete).not.toHaveBeenCalled();
  });

  it.each([
    [429, 90, { providerRejected: true, providerRetryAfterMs: 90_000 }],
    [429, -1, { providerRejected: true }],
    [429, "90", { providerRejected: true }],
    [408, 90, { providerOutcomeUnknown: true, providerOutcomeCode: "telegram_provider_outcome_unknown" }],
    [502, 90, { providerOutcomeUnknown: true, providerOutcomeCode: "telegram_provider_outcome_unknown" }],
  ])("classifies Telegram HTTP %s with retry_after %s from the provider response", async (status, retryAfter, retry) => {
    mocks.resolveTelegramCredential.mockResolvedValue({ token: "123:synthetic-test", botId: "123" });
    mocks.prepare.mockResolvedValue({ deliveryAdmission: { attemptNumber: 1, leaseToken: "synthetic" } });
    mocks.render.mockResolvedValue("Original reply");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({
      ok: false, description: "provider error", parameters: { retry_after: retryAfter },
    }, { status })));

    const error = await deliverGenerationOutput({ config, item, outputMessageId: "stored-reply", text: "Original reply" })
      .then(() => null, (failure: unknown) => failure);
    expect(buildProviderOutcomeUnknownRetry(error)).toEqual(retry);
  });

  it("keeps a missing Telegram credential distinct from an ambiguous send", async () => {
    mocks.prepare.mockResolvedValue({ deliveryAdmission: { attemptNumber: 1, leaseToken: "synthetic" } });
    mocks.render.mockResolvedValue("Original reply");
    mocks.resolveTelegramCredential.mockResolvedValueOnce(null);
    const fetchStub = vi.fn();
    vi.stubGlobal("fetch", fetchStub);

    await expect(deliverGenerationOutput({ config, item, outputMessageId: "stored-reply", text: "Original reply" }))
      .rejects.toBeInstanceOf(GenerationProviderPreSendError);
    expect(mocks.admit).toHaveBeenCalledOnce();
    expect(fetchStub).not.toHaveBeenCalled();
    expect(mocks.recordAcceptance).not.toHaveBeenCalled();
  });

  it("keeps missing Matrix configuration distinct from an ambiguous send", async () => {
    mocks.prepare.mockResolvedValue({ deliveryAdmission: { attemptNumber: 1, leaseToken: "synthetic" } });
    mocks.render.mockResolvedValue("Original reply");
    const { sendMatrixRepresentativeMessage } = await vi.importActual<typeof import("../src/matrix-outbound")>("../src/matrix-outbound");
    mocks.sendMatrix.mockImplementationOnce(sendMatrixRepresentativeMessage);
    const fetchStub = vi.fn();
    vi.stubGlobal("fetch", fetchStub);

    await expect(deliverGenerationOutput({
      config, item: {
        ...item, channel: "matrix", externalConversationId: "!audience:fake",
        matrixSenderUserId: "@rep:fake", matrixEndpointLifecycleRevision: 1,
      }, outputMessageId: "stored-reply", text: "Original reply",
    })).rejects.toBeInstanceOf(GenerationProviderPreSendError);
    expect(mocks.admit).toHaveBeenCalledWith(expect.objectContaining({
      providerTarget: { roomId: "!audience:fake", senderUserId: "@rep:fake" },
    }));
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it.each([
    () => Promise.reject(new Error("network timed out")),
    () => Promise.resolve(acceptedTelegramReply(9999)),
  ])("retains the unknown outcome of an attempted Telegram send", async providerResponse => {
    mocks.prepare.mockResolvedValue({ deliveryAdmission: { attemptNumber: 1, leaseToken: "synthetic" } });
    mocks.render.mockResolvedValue("Original reply");
    mocks.resolveTelegramCredential.mockResolvedValue({ token: "123:synthetic-test", botId: "123" });
    const fetchStub = vi.fn().mockImplementationOnce(providerResponse);
    vi.stubGlobal("fetch", fetchStub);

    await expect(deliverGenerationOutput({ config, item, outputMessageId: "stored-reply", text: "Original reply" }))
      .rejects.toMatchObject({ code: "telegram_provider_outcome_unknown" });
    expect(fetchStub).toHaveBeenCalledOnce();
    expect(mocks.recordAcceptance).not.toHaveBeenCalled();
  });
});

describe("serialized tool calls never reach channel providers", () => {
  it.each(["matrix", "telegram"] as const)("checks persisted and rendered text before %s admission", async channel => {
    const leak = '<｜｜DSML｜｜ invoke name="lookup">';
    const item = { channel, runId: "run", outboxId: "outbox", leaseAttempt: 1, userText: "question",
      conversationId: "conversation", externalConversationId: "4321", matrixSenderUserId: "@rep:fake",
      matrixEndpointLifecycleRevision: 1, telegramConnectionId: "123" } as GenerationItem;
    const config = { port: 4040, pollMs: 500, telegramConversationPlatformMode: "worker" as const };
    mocks.prepare.mockResolvedValue({ allowNeedsHumanDelivery: false, deliveryAdmission: {} });
    mocks.render.mockResolvedValue(leak);
    const fetchStub = vi.fn();
    vi.stubGlobal("fetch", fetchStub);
    for (const text of [leak, "safe body"]) {
      await expect(deliverGenerationOutput({ config, item, text, outputMessageId: "pending" }))
        .rejects.toThrow("tool_protocol_output_blocked");
    }
    expect(mocks.render).toHaveBeenCalledOnce();
    expect(mocks.admit).not.toHaveBeenCalled();
    expect(mocks.sendMatrix).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
    expect(mocks.complete).not.toHaveBeenCalled();
  });
});
