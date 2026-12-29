import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTechnicalApprovals } from "../../../packages/web-data/src/technical-approvals";

const mocks = vi.hoisted(() => ({ features: vi.fn(), approvals: vi.fn(), actions: vi.fn() }));
vi.mock("../../../packages/web-data/src/compute-client", () => ({ callComputeBroker: mocks.features }));
vi.mock("../../../packages/web-data/src/owner-access", () => ({
  assertOwnerCanAccessRepresentative: async () => ({ id: "rep" }),
  assertOwnerCanApproveCompute: async () => {},
}));
vi.mock("../../../packages/web-data/src/prisma", () => ({ prisma: {
  approvalRequest: { findMany: mocks.approvals }, toolExecution: { findMany: mocks.actions },
} }));
vi.mock("../../../packages/web-data/src/v2-approval-control", () => ({
  stopV2ApprovalByOwner: vi.fn(), v2UnsentResult: {},
}));

describe("technical approval snapshots", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.approvals.mockResolvedValue([]);
    mocks.features.mockResolvedValue({ v2Approval: 1, v2ApprovalWaitEnabled: true });
  });

  it.each([true, false, undefined])("distinguishes the wait flag (%s) from Broker availability", async enabled => {
    mocks.features.mockResolvedValue({ v2Approval: 1, v2ApprovalWaitEnabled: enabled });
    expect(await getTechnicalApprovals("1234567", "owner")).toMatchObject({
      available: true, approvalWaitEnabled: enabled === true,
    });
  });

  it.each([
    ["REJECTED", "owner", "CANCELED", null, "CANCELED"],
    ["REJECTED", "audience", "CANCELED", null, "WITHDRAWN"],
    ["APPROVED", "owner", "RUNNING", null, "RUNNING"],
    ["APPROVED", "owner", "RUNNING", "outcome_unknown", "RUNNING"],
    ["APPROVED", "owner", "FAILED", "outcome_unknown", "UNKNOWN"],
    ["APPROVED", "owner", "FAILED", null, "FAILED"],
    ["APPROVED", "owner", "SUCCEEDED", null, "SUCCEEDED"],
  ])("retains the receipt for %s by %s with execution %s (%s)", async (approval, actor, status, transportOutcome, expected) => {
    const unresolved = status === "RUNNING" || transportOutcome === "outcome_unknown";
    const row = {
      id: "approval", sessionId: "session", toolExecutionId: "action", requestPayloadHash: "digest",
      requestedAt: new Date(), status: approval, resolvedBy: actor,
      generationRun: { status: unresolved ? "WAITING_APPROVAL" : "CANCELED", errorCode: "v2_stop_requested" },
    };
    mocks.approvals.mockResolvedValueOnce([]).mockResolvedValueOnce(unresolved ? [row] : []).mockResolvedValueOnce([row]);
    mocks.actions.mockResolvedValue([{
      id: "action", approvalRequestId: row.id, sessionId: row.sessionId, requestPayloadHash: row.requestPayloadHash,
      status, transportOutcome, requestPayload: {
        capability: "browser", subagentId: "browser-agent", url: "https://public.test",
        logicalAction: { version: 1, ordinal: 1 }, v2Approval: "required",
      },
    }]);
    const snapshot = await getTechnicalApprovals("1234567", "owner");
    expect(snapshot.items).toMatchObject([{ id: row.id, status: expected, stopRequested: true, canStop: false }]);
  });
});
