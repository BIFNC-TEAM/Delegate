import type { ApprovalRequest, Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { SessionError } from "./session-error";
import { assertV2Approval, isV2Approval } from "./v2-approval";

export type V2DispatchFence = (rawResultRef?: string) => Promise<void>;
const changed = () => new SessionError(409, "v2_approval_scope_changed");

// Revoking compute locks the representative before enumerating conversations.
// Approving and dispatching must follow the same order to avoid a lock cycle.
export async function lockV2ApprovalScope(
  tx: Prisma.TransactionClient,
  representativeId: string,
  conversationId: string,
  runId: string,
  rejecting = false,
) {
  const live = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Representative" WHERE id = ${representativeId} AND (${rejecting} OR "computeEnabled") FOR SHARE
  `;
  if (!live.length) throw changed();
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${conversationId}))`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${runId}))`;
}

/** RUNNING means claimed. Only this committed marker authorizes the transport
 * to submit. A concurrent stop either wins these locks or sees a possible send. */
export function createV2DispatchFence(input: {
  conversationId: string | null; runId: string | null; representativeId: string;
  executionId: string; executionLeaseToken: string; approvalId: string;
  requestPayload: string; requestPayloadHash: string;
  checkPolicy: (approval: ApprovalRequest) => Promise<void>;
}): V2DispatchFence {
  let attempted = false;
  return async rawResultRef => {
    const { conversationId, runId, representativeId } = input;
    if (attempted || !conversationId || !runId) throw changed();
    attempted = true;
    await prisma.$transaction(async tx => {
      await lockV2ApprovalScope(tx, representativeId, conversationId, runId);
      const approval = await tx.approvalRequest.findUnique({ where: { id: input.approvalId } });
      if (!approval || !isV2Approval(approval) || approval.status !== "APPROVED"
        || approval.representativeId !== representativeId || approval.conversationId !== conversationId
        || approval.generationRunId !== runId || approval.requestPayloadHash !== input.requestPayloadHash) throw changed();
      const where = {
        id: input.executionId, status: "RUNNING" as const, executionLeaseToken: input.executionLeaseToken,
        approvalRequestId: input.approvalId, requestPayloadHash: input.requestPayloadHash,
        requestPayload: { equals: input.requestPayload }, transportOutcome: "confirmed_not_sent",
      };
      const execution = await tx.toolExecution.findFirst({ where });
      if (!execution) throw changed();
      await input.checkPolicy(approval);
      await assertV2Approval(approval, execution, approval.resolvedBy ?? undefined, false, tx);
      const marked = await tx.toolExecution.updateMany({
        where,
        data: { transportOutcome: "outcome_unknown", ...(rawResultRef ? { rawResultRef } : {}) },
      });
      if (marked.count !== 1) throw new SessionError(409, "compute_execution_claim_lost");
    });
  };
}
