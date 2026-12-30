import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockDb, tx } = vi.hoisted(() => {
  const tx = {
    $queryRaw: vi.fn(),
    workflowRun: { updateMany: vi.fn() },
    eventAudit: { create: vi.fn() },
  };
  const mockDb = {
    workflowRun: { findUnique: vi.fn() },
    $transaction: vi.fn((action: (client: typeof tx) => Promise<void>) => action(tx)),
  };
  return { mockDb, tx };
});
vi.mock("../src/prisma", () => ({ prisma: mockDb }));

import { processWorkflowRunById } from "../src/runner";

describe("handoff follow-up audit", () => {
  const run = {
    id: "window-1",
    kind: "HANDOFF_FOLLOW_UP",
    status: "RUNNING",
    input: { handoffId: "request-1", handoffWindowHours: 7 },
    handoffRequestId: "request-1",
    handoffRequest: { id: "request-1", status: "OPEN", inboxCompleted: false,
      representativeId: "rep-1", contactId: "contact-1", conversationId: "chat-1" },
    representativeId: "rep-1",
    contactId: "contact-1",
    conversationId: "chat-1",
  };
  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.workflowRun.findUnique.mockResolvedValue(run);
    tx.$queryRaw.mockResolvedValue([run.handoffRequest]);
    tx.workflowRun.updateMany.mockResolvedValue({ count: 1 });
  });

  it("only writes an audit for the winning transition on overlapping activities", async () => {
    tx.workflowRun.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    await Promise.all([processWorkflowRunById(run.id), processWorkflowRunById(run.id)]);
    expect(mockDb.$transaction).toHaveBeenCalledTimes(2);
    expect(tx.workflowRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: run.id, kind: run.kind, handoffRequestId: run.handoffRequestId,
        cancelRequestedAt: null, status: { in: ["QUEUED", "RUNNING"] },
      }),
    }));
    expect(tx.eventAudit.create).toHaveBeenCalledTimes(1);
    expect(tx.eventAudit.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "WORKFLOW_COMPLETED", representativeId: "rep-1", contactId: "contact-1", conversationId: "chat-1",
        payload: expect.objectContaining({
          workflowRunId: run.id, handoffId: run.handoffRequestId, action: "owner_follow_up_due",
        }),
      }),
    });
  });

  it.each([
    { inboxCompleted: true }, { representativeId: "other" }, { contactId: "other" }, { conversationId: "other" },
  ])("C018 does not remind for a completed or misbound handoff %j", async change => {
    tx.$queryRaw.mockResolvedValue([{ ...run.handoffRequest, ...change }]);
    await processWorkflowRunById(run.id);
    expect(tx.eventAudit.create).not.toHaveBeenCalled();
    expect(tx.workflowRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ output: expect.objectContaining({ outcome: "skipped_handoff_resolved" }) }),
    }));
  });

  it("C018 ignores a handoff ID different from the workflow subject", async () => {
    mockDb.workflowRun.findUnique.mockResolvedValue({ ...run, input: { ...run.input, handoffId: "another" } });
    await processWorkflowRunById(run.id);
    expect(tx.eventAudit.create).not.toHaveBeenCalled();
  });

  it("does not remind when cancellation wins after the initial read", async () => {
    tx.workflowRun.updateMany.mockResolvedValue({ count: 0 });
    await processWorkflowRunById(run.id);
    expect(tx.eventAudit.create).not.toHaveBeenCalled();
  });

  it.each(["CLOSED", "ACCEPTED", "DECLINED"])("rechecks a stale open handoff changed to %s", async status => {
    tx.$queryRaw.mockResolvedValue([{ id: run.handoffRequestId, status }]);
    await processWorkflowRunById(run.id);
    expect(tx.workflowRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        output: {
          handoffId: run.handoffRequestId, handoffStatus: status.toLowerCase(), outcome: "skipped_handoff_resolved",
        },
      }),
    }));
    expect(tx.eventAudit.create).not.toHaveBeenCalled();
  });
});
