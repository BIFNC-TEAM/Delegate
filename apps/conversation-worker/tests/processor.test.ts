import { beforeEach, describe, expect, it, vi } from "vitest";
import { AgentContextTemporaryError, AgentContextUnavailableError, agentContextTemporaryMessage } from "@delegate/runtime";
const mocks = vi.hoisted(() => ({ claim: vi.fn(), operator: vi.fn(), deliveryWork: vi.fn(), setup: vi.fn(), pin: vi.fn(), fail: vi.fn(), run: vi.fn(), deliver: vi.fn(), defer: vi.fn(), cancel: vi.fn(), complete: vi.fn(), retryDelivery: vi.fn(), retryConversation: vi.fn() }));
vi.mock("@delegate/web-data", async original => ({
  ...await original<typeof import("@delegate/web-data")>(),
  claimNextGenerationWorkItem: mocks.claim, claimNextOperatorMessageWorkItem: mocks.operator,
  claimNextConversationMessageDeliveryWorkItem: mocks.deliveryWork, getRepresentativeRuntimeSetupSnapshot: mocks.setup,
  pinGenerationAgentVariant: mocks.pin, failGenerationRun: mocks.fail, deferGenerationRunForHuman: mocks.defer,
  cancelGenerationPendingApprovals: mocks.cancel, completeInlineGenerationRun: mocks.complete,
  retryGenerationDelivery: mocks.retryDelivery, retryConversationMessageDelivery: mocks.retryConversation,
}));
vi.mock("../src/generation-lease", () => ({ startGenerationLeaseHeartbeat: () => ({ confirmOwned: async () => undefined, assertOwned() { }, isLost: () => false, stop() { } }) }));
vi.mock("../src/processor-v2", () => ({ processV2ConversationTurn: mocks.run }));
vi.mock("../src/generation-delivery", async original => ({ ...await original<typeof import("../src/generation-delivery")>(), deliverGenerationOutput: mocks.deliver }));
import { processNextConversationWork } from "../src/processor";
import { GenerationProviderPreSendError } from "../src/generation-delivery";
const config = { port: 4040, pollMs: 500, telegramConversationPlatformMode: "worker" as const };
const item = () => ({ outboxId: "outbox", leaseAttempt: 1, runId: "run", conversationId: "conversation", representativeSlug: "any-representative", representativeVersionId: "version", representativeName: "Rep", channel: "web", userText: "Explain a map", contextSnapshot: {}, inputAttachments: [] });
beforeEach(() => {
  vi.clearAllMocks(); mocks.operator.mockResolvedValue(null); mocks.deliveryWork.mockResolvedValue(null);
  mocks.claim.mockResolvedValue(item()); mocks.setup.mockResolvedValue({ id: "rep" }); mocks.pin.mockResolvedValue("v2");
  mocks.run.mockResolvedValue({ processed: true, status: "completed" }); mocks.cancel.mockResolvedValue({ canceledCount: 1 });
  mocks.complete.mockResolvedValue({ message: { id: "output" } });
});
describe("single V2 worker entry", () => {
  it("persists earlier model revisions on a blocked completion without adding agent delivery requirements", async () => {
    const revisions = ["a".repeat(64), "b".repeat(64), "b".repeat(64)];
    mocks.run.mockImplementationOnce(async input => {
      input.onPlatformSystemRevisions(revisions);
      throw new AgentContextUnavailableError();
    });
    await expect(processNextConversationWork(config)).resolves.toMatchObject({ status: "context_blocked" });
    expect(mocks.complete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      countUsage: false, platformSystemRevisions: revisions,
      evidenceIndependentSystemFailure: { failureCode: "agent_context_unavailable" },
    }));
    expect(mocks.complete.mock.calls[0]![0]).not.toHaveProperty("agentTrace");
    expect(mocks.fail).not.toHaveBeenCalled();
  });
  it("saves a source-independent temporary failure without charging or replaying the generation", async () => {
    mocks.run.mockRejectedValueOnce(new AgentContextTemporaryError());
    await processNextConversationWork(config);
    expect(mocks.complete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      replyText: agentContextTemporaryMessage, countUsage: false,
      evidenceIndependentSystemFailure: { failureCode: "agent_context_temporarily_unavailable" },
    }));
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(mocks.fail).not.toHaveBeenCalled();
  });
  it("retries delivery using the already committed reply", async () => {
    mocks.run.mockImplementationOnce(async (input) => {
      input.onOutputCommitted("output");
      throw new Error("temporary transport failure");
    });
    await processNextConversationWork(config);
    expect(mocks.retryDelivery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      outputMessageId: "output", errorMessage: "temporary transport failure",
    }));
    expect(mocks.fail).not.toHaveBeenCalled();
  });
  it("saves a generic server failure after authorization could not be checked, without replay or usage", async () => {
    mocks.run.mockRejectedValueOnce(new AgentContextUnavailableError({ cause: new Error("database fixture") }));
    await processNextConversationWork(config);
    expect(mocks.complete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      replyText: "服务器异常，请稍候重试", countUsage: false,
      evidenceIndependentSystemFailure: { failureCode: "agent_context_unavailable" },
    }));
    expect(mocks.run).toHaveBeenCalledOnce();
    expect(mocks.fail).not.toHaveBeenCalled();
  });
  it("routes a new request for any representative to V2 without an allowlist", async () => {
    await processNextConversationWork(config);
    expect(mocks.pin).toHaveBeenCalledExactlyOnceWith({ runId: "run", outboxId: "outbox", leaseAttempt: 1 });
    expect(mocks.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ item: expect.objectContaining({ representativeSlug: "any-representative" }) }));
  });
  it("retires an old checkpoint without model/tool replay or automatic retries", async () => {
    mocks.pin.mockResolvedValue("pi");
    mocks.claim.mockResolvedValue({ ...item(), contextSnapshot: { piApprovalContinuation: { status: "completed", checkpoint: { secret: "historical" } } } });
    expect(await processNextConversationWork(config)).toMatchObject({ status: "legacy_retired" });
    expect(mocks.run).not.toHaveBeenCalled(); expect(mocks.deliver).not.toHaveBeenCalled();
    expect(mocks.fail).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "legacy_agent_runtime_retired", retryable: false }));
  });
  it("still delivers a persisted historical answer without generating or replaying anything", async () => {
    mocks.claim.mockResolvedValue({ ...item(), deliveryOnly: true, outputMessageId: "old-reply", outputText: "Persisted answer", contextSnapshot: { agentVariant: "pi" } });
    await processNextConversationWork(config);
    expect(mocks.deliver).toHaveBeenCalledWith(expect.objectContaining({ text: "Persisted answer", outputMessageId: "old-reply" }));
    expect(mocks.pin).not.toHaveBeenCalled(); expect(mocks.run).not.toHaveBeenCalled();
  });
  it("retries a persisted deterministic reply when no provider request was sent", async () => {
    mocks.claim.mockResolvedValue({ ...item(), channel: "telegram", userText: "删除我的记忆" });
    mocks.deliver.mockRejectedValueOnce(new GenerationProviderPreSendError(new Error("missing credential")));
    await expect(processNextConversationWork(config)).resolves.toMatchObject({ status: "failed" });
    expect(mocks.retryDelivery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      outputMessageId: "output",
      providerRequestNotSent: true,
      errorMessage: "missing credential",
    }));
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.fail).not.toHaveBeenCalled();
  });
  it("preserves human ownership before the model boundary", async () => {
    mocks.claim.mockResolvedValue({ ...item(), controlState: "HUMAN_ACTIVE" });
    expect(await processNextConversationWork(config)).toMatchObject({ status: "waiting_human" });
    expect(mocks.defer).toHaveBeenCalledOnce(); expect(mocks.run).not.toHaveBeenCalled();
  });
  it("keeps deterministic cancellation of pending approvals without a model call", async () => {
    mocks.claim.mockResolvedValue({ ...item(), userText: "取消任务" });
    await processNextConversationWork(config);
    expect(mocks.cancel).toHaveBeenCalledOnce(); expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.complete).toHaveBeenCalledWith(expect.objectContaining({ countUsage: false }));
  });
  it("returns idle when the queue is empty", async () => {
    mocks.claim.mockResolvedValue(null);
    expect(await processNextConversationWork(config)).toEqual({ processed: false });
    expect(mocks.run).not.toHaveBeenCalled();
  });
});

it("terminally blocks historical protocol text without regenerating or admitting delivery", async () => {
  const outputText = '<||DSML|| calls>';
  mocks.claim.mockResolvedValueOnce({ ...item(), deliveryOnly: true, outputMessageId: "historical", outputText });
  await expect(processNextConversationWork(config)).resolves.toMatchObject({ status: "failed" });
  expect(mocks.retryDelivery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    outputMessageId: "historical", blockedToolProtocol: true, errorMessage: "tool_protocol_output_blocked",
  }));
  mocks.deliveryWork.mockResolvedValueOnce({ ...item(), messageId: "other", deliveryKind: "representative_result", text: outputText });
  await expect(processNextConversationWork(config)).resolves.toMatchObject({ status: "failed" });
  expect(mocks.retryConversation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    messageId: "other", blockedToolProtocol: true, errorMessage: "tool_protocol_output_blocked",
  }));
  expect(mocks.run).not.toHaveBeenCalled();
  expect(mocks.deliver).not.toHaveBeenCalled();
  expect(mocks.fail).not.toHaveBeenCalled();
});
