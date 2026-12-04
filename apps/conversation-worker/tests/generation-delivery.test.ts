import { afterEach, describe, expect, it, vi } from "vitest";
import { publicKnowledgeIncompleteMessage } from "@delegate/runtime";
import type { GenerationItem } from "../src/generation-lease";

const mocks = vi.hoisted(() => ({
  prepare: vi.fn(), render: vi.fn(), sendMatrix: vi.fn(), complete: vi.fn(),
}));

vi.mock("@delegate/web-data", async original => ({
  ...await original<typeof import("@delegate/web-data")>(),
  prepareGenerationMessageChannelDelivery: mocks.prepare,
  assertConversationChannelDeliveryAvailable: vi.fn(),
  renderPrivateChannelGenerationDeliveryText: mocks.render,
  admitGenerationMessageProviderDelivery: vi.fn(),
  recordGenerationMessageProviderAcceptance: vi.fn(),
  markGenerationDeliveryComplete: mocks.complete,
  resolveTelegramBotRuntimeCredential: vi.fn(async () => ({ token: "123:synthetic-test", botId: "123" })),
  withActiveTelegramRepresentativeChannelFence: async (_: unknown, operation: () => Promise<unknown>) =>
    ({ executed: true, value: await operation() }),
  withGenerationMessageProviderDeliveryFence: async (_: unknown, __: unknown, send: () => Promise<unknown>) =>
    ({ executed: true, value: await send() }),
}));

vi.mock("../src/matrix-outbound", () => ({ sendMatrixRepresentativeMessage: mocks.sendMatrix }));

import { deliverGenerationOutput } from "../src/generation-delivery";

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
      .mockResolvedValueOnce(Response.json({ ok: false, description: "confirmed transport failure" }, { status: 502 }))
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
