import { beforeEach, describe, expect, it, vi } from "vitest";
import { reconcilePythonExecutions, runBrokerPythonExecution } from "../src/isolated-python/broker-execution";

const fake = vi.hoisted(() => ({
  execute: vi.fn(), read: vi.fn(), checked: vi.fn(), fence: vi.fn(), persisted: vi.fn(),
  approval: vi.fn(), stale: vi.fn(), recover: vi.fn(),
}));
vi.mock("../src/prisma", () => ({ prisma: {
  toolExecution: { findUnique: fake.read, findMany: fake.stale, updateMany: fake.recover },
  approvalRequest: { findUnique: fake.approval },
  sandboxLease: { findUnique: vi.fn(), findMany: vi.fn(async () => []) },
} }));
vi.mock("../src/leases", () => ({ selectProviderForNewComputeIdentity: vi.fn() }));
vi.mock("../src/sandbox-leases", () => ({
  createConfiguredProviderRegistry: () => ({ create: async () => ({ executeIsolatedPython: fake.execute }) }),
  ensureUserSandboxLease: async () => ({ lease: { id: "lease" }, providerLease: { provider: "tencent" } }),
}));
vi.mock("../src/artifacts", () => ({ persistExecutionArtifacts: fake.persisted }));
vi.mock("../src/config", () => ({ computeBrokerConfig: {} }));
vi.mock("../src/isolated-python/request", () => ({
  verifyPythonInputManifest: vi.fn(), loadVerifiedPythonInputs: vi.fn(async () => []),
}));

const receipt = { termination: "exit", exitCode: 0, stdout: "100", stderr: "" };
function execute() {
  return runBrokerPythonExecution({
    executionId: "exec", executionLeaseToken: "token",
    request: {} as never, context: { session: { representative: { slug: "test" } }, profile: {} } as never,
    assertCurrentPermission: fake.checked,
    beforeV2Dispatch: fake.fence,
  });
}
describe("approved V2 Python dispatch", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    fake.read.mockResolvedValue({ id: "exec", executionLeaseToken: "token", status: "RUNNING", approvalRequestId: "decision",
      session: { generationRun: { status: "WAITING_APPROVAL", errorCode: null } } });
    fake.approval.mockResolvedValue({ status: "APPROVED", toolExecutionId: "exec", expiresAt: new Date(Date.now() + 60_000) });
    fake.persisted.mockResolvedValue([]);
  });
  it.each(["confirmed_not_sent", "outcome_unknown", null])("guards the Python recovery scan against a concurrent dispatch (%s)", async transportOutcome => {
    const id = "pa_approved_python";
    fake.stale.mockResolvedValue([{ id, executionLeaseToken: "lease", transportOutcome }]);
    fake.recover.mockResolvedValue({ count: 1 });
    await reconcilePythonExecutions();
    const sent = transportOutcome !== "confirmed_not_sent";
    expect(fake.recover).toHaveBeenCalledWith({
      where: { id, status: "RUNNING", executionLeaseToken: "lease", transportOutcome },
      data: expect.objectContaining({
        status: "FAILED", executionLeaseToken: null, transportOutcome: sent ? "outcome_unknown" : "confirmed_not_sent",
        semanticOutcome: sent ? "unknown" : "failed",
      }),
    });
  });
  it("blocks a cancellation that won the last dispatch check", async () => {
    const remote = vi.fn();
    fake.fence.mockRejectedValue(new Error("cancelled before dispatch"));
    fake.execute.mockImplementation(async input => {
      await input.beforeDispatch("directory");
      remote();
      return receipt;
    });
    expect(await execute()).toMatchObject({ transportOutcome: "confirmed_not_sent" });
    expect(remote).not.toHaveBeenCalled();
    expect(fake.persisted).not.toHaveBeenCalled();
  });
  it.each(["exit", "command_timeout"])("records a confirmed %s even after compute permission narrows", async termination => {
    fake.execute.mockImplementation(async input => {
      await input.beforeDispatch("directory");
      fake.checked.mockRejectedValue(new Error("closed"));
      return { ...receipt, termination };
    });
    expect(await execute()).toMatchObject({ exitCode: termination === "exit" ? 0 : 124, transportOutcome: "response_received" });
    expect(fake.fence).toHaveBeenCalledOnce();
    expect(fake.persisted).toHaveBeenCalledOnce();
  });
  it("requests termination on an explicit stop and still records the confirmed receipt", async () => {
    vi.useFakeTimers();
    try {
      fake.execute.mockImplementation(async input => {
        await input.beforeDispatch("directory");
        fake.read.mockResolvedValue({ id: "exec", executionLeaseToken: "token", status: "RUNNING",
          session: { generationRun: { status: "WAITING_APPROVAL", errorCode: "v2_stop_requested" } } });
        await vi.advanceTimersByTimeAsync(251);
        expect(input.signal.aborted).toBe(true);
        return { ...receipt, termination: "cancelled" };
      });
      expect(await execute()).toMatchObject({ canceled: true, transportOutcome: "response_received" });
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps an already submitted operation running after the episode closes", async () => {
    vi.useFakeTimers();
    try {
      fake.execute.mockImplementation(async input => {
        await input.beforeDispatch("directory");
        fake.read.mockResolvedValue({ id: "exec", executionLeaseToken: "token", status: "RUNNING",
          session: { generationRun: { status: "WAITING_APPROVAL", errorCode: "v2_episode_closed" } } });
        fake.checked.mockRejectedValue(new Error("episode closed"));
        await vi.advanceTimersByTimeAsync(251);
        expect(input.signal.aborted).toBe(false);
        return receipt;
      });
      expect(await execute()).toMatchObject({ exitCode: 0, transportOutcome: "response_received" });
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not invent a receipt for an unconfirmed submission", async () => {
    fake.execute.mockImplementation(async input => {
      await input.beforeDispatch("directory");
      throw new Error("lost");
    });
    expect(await execute()).toMatchObject({ transportOutcome: "outcome_unknown" });
    expect(fake.persisted).not.toHaveBeenCalled();
  });
});
