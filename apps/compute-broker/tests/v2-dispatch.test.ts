import { beforeEach, describe, expect, it, vi } from "vitest";
import { createV2DispatchFence } from "../src/v2-dispatch";

const mock = vi.hoisted(() => ({
  lock: vi.fn(), live: vi.fn(), approval: vi.fn(), action: vi.fn(), update: vi.fn(),
  check: vi.fn(), policy: vi.fn(),
}));
vi.mock("../src/prisma", () => ({ prisma: { $transaction: (work: (tx: unknown) => Promise<unknown>) => work({
  $executeRaw: mock.lock, $queryRaw: mock.live,
  approvalRequest: { findUnique: mock.approval },
  toolExecution: { findFirst: mock.action, updateMany: mock.update },
}) } }));
vi.mock("../src/v2-approval", () => ({ isV2Approval: () => true, assertV2Approval: mock.check }));

const params = { conversationId: "conversation", runId: "run", executionId: "execution", executionLeaseToken: "lease",
  approvalId: "approval", representativeId: "rep", requestPayload: "payload", requestPayloadHash: "hash", checkPolicy: mock.policy };
describe("approved action dispatch and cancellation share a serialization point", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mock.live.mockResolvedValue([{ id: "rep" }]);
    mock.approval.mockResolvedValue({ id: "approval", status: "APPROVED", representativeId: "rep", generationRunId: "run",
      conversationId: "conversation", requestPayloadHash: "hash", resolvedBy: "owner" });
    mock.action.mockResolvedValue({ id: "execution" });
    mock.update.mockResolvedValue({ count: 1 });
  });
  it("locks conversation then run and records a possible external effect before dispatch", async () => {
    const fence = createV2DispatchFence(params);
    await fence("provider metadata");
    expect(mock.live).toHaveBeenCalledBefore(mock.lock);
    expect(mock.lock.mock.calls.map(call => call[1])).toEqual(["conversation", "run"]);
    expect(mock.check).toHaveBeenCalledWith(expect.anything(), expect.anything(), "owner", false, expect.anything());
    expect(mock.policy).toHaveBeenCalledOnce();
    expect(mock.update).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "execution", approvalRequestId: "approval", status: "RUNNING",
        executionLeaseToken: "lease", transportOutcome: "confirmed_not_sent", requestPayloadHash: "hash" }),
      data: { transportOutcome: "outcome_unknown", rawResultRef: "provider metadata" },
    });
    await expect(fence()).rejects.toThrow();
    expect(mock.update).toHaveBeenCalledOnce();
  });
  it.each(["approval", "actor", "policy", "owner", "execution", "lease"])("never grants dispatch after %s changes", async change => {
    if (change === "approval") mock.approval.mockResolvedValue(null);
    if (change === "actor") mock.check.mockRejectedValue(new Error("auth"));
    if (change === "policy") mock.policy.mockRejectedValue(new Error("disabled"));
    if (change === "owner") mock.live.mockResolvedValue([]);
    if (change === "execution") mock.action.mockResolvedValue(null);
    if (change === "lease") mock.update.mockResolvedValue({ count: 0 });
    await expect(createV2DispatchFence(params)()).rejects.toThrow();
    if (change !== "lease") expect(mock.update).not.toHaveBeenCalled();
  });
});
