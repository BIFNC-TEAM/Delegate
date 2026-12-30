import { assertOwnerCanResolveApproval, lockComputeApprover, fenceGenerationWorkLease, v2ApprovalAccess, v2ApprovalLoginDigest } from "@delegate/web-data";
import { buildMessageRetentionExpiry } from "@delegate/runtime";
import type { ApprovalRequest, Prisma, ToolExecution } from "@prisma/client";
import { prisma } from "./prisma";
import { SessionError } from "./session-error";

type Lease = { outboxId: string; leaseAttempt: number };
const changed = () => new SessionError(409, "v2_approval_scope_changed");
const record = (v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const protocol = "v2_web_action";

export function isV2Approval(approval: Pick<ApprovalRequest, "maximumApprovedEffect">) {
  return record(approval.maximumApprovedEffect).protocol === protocol;
}

export type McpApprovalBinding = {
  mcpBindingId: string; mcpRevision: number; mcpToolName: string;
  mcpSchemaHash: string; mcpDefinitionHash: string;
};

// This lock is held through parking, approval or the final dispatch marker.
// Health counters and observation timestamps do not identify a tool.
async function assertMcpBinding(
  tx: Prisma.TransactionClient, representativeId: string,
  execution: Pick<ToolExecution, "capability" | "mcpBindingId" | "requestedCommand">,
  bound: Record<string, unknown>,
) {
  if (execution.capability !== "MCP") {
    if (bound.mcpBindingId !== undefined) throw changed();
    return;
  }
  const { mcpBindingId, mcpRevision, mcpToolName, mcpSchemaHash, mcpDefinitionHash } = bound;
  if (!mcpBindingId || mcpBindingId !== execution.mcpBindingId || !mcpToolName || mcpToolName !== execution.requestedCommand
    || typeof mcpRevision !== "number" || !Number.isSafeInteger(mcpRevision)
    || typeof mcpSchemaHash !== "string" || typeof mcpDefinitionHash !== "string") throw changed();
  const row = await tx.$queryRaw<{ id: string }[]>`
    SELECT b.id FROM "RepresentativeMcpBinding" b
    JOIN "McpToolDefinition" d ON d."bindingId" = b.id AND d."bindingRevision" = b."configRevision"
    WHERE b.id = ${mcpBindingId} AND b."representativeId" = ${representativeId} AND b.enabled
      AND b."configRevision" = ${mcpRevision} AND d."exactToolName" = ${mcpToolName}
      AND d."toolSchemaHash" = ${mcpSchemaHash} AND d."bindingDefinitionHash" = ${mcpDefinitionHash}
      AND d.availability = 'ready' AND d."supersededAt" IS NULL
    FOR SHARE OF b, d`;
  if (row.length !== 1) throw changed();
}

/** Same transaction as the approval and its expiry workflow. No gap in which
 * a creator can approve a live model turn. The original web outbox ends here.
 * The broker's existing delivery-only outbox will carry the terminal result. */
export async function parkV2Approval(tx: Prisma.TransactionClient, approval: ApprovalRequest, lease: Lease, mcpApproval?: McpApprovalBinding) {
  const { generationRunId: runId, conversationId, requestPayloadHash: digest } = approval;
  if (!runId || !conversationId || !digest || !approval.toolExecutionId || !approval.sessionId) throw changed();
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${conversationId}))`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${runId}))`;
  await fenceGenerationWorkLease(tx, { ...lease, runId });
  const run = await tx.generationRun.findUnique({ where: { id: runId }, include: {
    inputMessage: { select: { sourceIdentityLinkId: true } },
    conversation: { select: { sourceChannel: true, audienceIdentityId: true, contactId: true, representativeId: true,
      representative: { select: { displayName: true, activeVersionId: true, ownerId: true, lifecycleState: true } } } },
  } });
  const c = run?.conversation;
  const snapshot = record(run?.contextSnapshot);
  if (!run || !c || run.status !== "PROCESSING" || run.conversationId !== conversationId || run.outputMessageId
    || snapshot.agentVariant !== "v2" || snapshot.v2ComputeApproval || snapshot.piApprovalContinuation
    || c.sourceChannel !== "web" || !c.audienceIdentityId || !c.contactId || c.contactId !== approval.contactId
    || c.representativeId !== approval.representativeId || c.representative.lifecycleState !== "PUBLISHED"
    || !run.representativeVersionId || c.representative.activeVersionId !== run.representativeVersionId
    || !run.episodeId || !run.inputMessage.sourceIdentityLinkId) throw changed();
  if (await v2ApprovalAccess({ runId, conversationId, representativeId: c.representativeId, contactId: c.contactId,
    versionId: run.representativeVersionId, audienceIdentityId: c.audienceIdentityId }, tx) !== "eligible") throw changed();
  const execution = await tx.toolExecution.findFirst({ where: { id: approval.toolExecutionId,
    sessionId: approval.sessionId, status: "BLOCKED", approvalRequestId: approval.id, requestPayloadHash: digest,
    session: { generationRunId: runId, representativeId: c.representativeId, contactId: c.contactId,
      requestedBy: "AUDIENCE", conversationId, representativeVersionId: run.representativeVersionId } },
    select: { actionIdentity: true, capability: true, mcpBindingId: true, requestedCommand: true, session: { select: { expiresAt: true } } } });
  const identity = record(execution?.actionIdentity);
  if (!execution?.session?.expiresAt || identity.originMessageId !== run.inputMessageId || identity.generationRunId !== runId) throw changed();
  const now = new Date();
  const expiresAt = new Date(Math.min(approval.expiresAt?.getTime() ?? 0, execution.session.expiresAt.getTime()));
  if (expiresAt <= now) throw changed();
  const binding = {
    ...mcpApproval,
    protocol, approvalId: approval.id, executionId: approval.toolExecutionId, sessionId: approval.sessionId, digest,
    runId, conversationId, contactId: c.contactId, audienceIdentityId: c.audienceIdentityId,
    ownerId: c.representative.ownerId, representativeId: c.representativeId,
    episodeId: run.episodeId,
    loginDigest: v2ApprovalLoginDigest(snapshot, run.inputMessage.sourceIdentityLinkId),
    versionId: run.representativeVersionId, messageId: run.inputMessageId, expiresAt: expiresAt.toISOString(),
  };
  await assertMcpBinding(tx, c.representativeId, execution, binding);
  const current = await tx.approvalRequest.update({ where: { id: approval.id }, data: { expiresAt, maximumApprovedEffect: binding } });
  const notice = await tx.message.create({ data: {
    conversationId, episodeId: run.episodeId, senderType: "REPRESENTATIVE", senderDisplayName: c.representative.displayName,
    contentType: "TEXT", text: "这项操作需要创建者审批，暂未执行。结果会发到本对话。审批前可发送「取消任务」撤回。",
    content: { kind: "compute_approval_pending", approvalId: approval.id },
    clientMessageId: `compute-approval-pending:${approval.id}`, deliveryStatus: "SENT",
    retentionExpiresAt: buildMessageRetentionExpiry(now), createdAt: now,
  } });
  const parked = await tx.generationRun.updateMany({ where: { id: runId, status: "PROCESSING", outputMessageId: null },
    data: { status: "WAITING_APPROVAL", outputMessageId: notice.id,
      contextSnapshot: { ...snapshot, v2ComputeApproval: binding } as Prisma.InputJsonObject } });
  const waiting = await tx.conversation.updateMany({ where: { id: conversationId, activeEpisodeId: run.episodeId, state: { notIn: ["NEEDS_HUMAN", "HUMAN_ACTIVE"] } },
    data: { state: "WAITING_APPROVAL", lastMessageAt: now } });
  if (!parked.count || !waiting.count) throw changed();
  if (run.episodeId) await tx.conversationEpisode.update({ where: { id: run.episodeId }, data: { status: "WAITING_APPROVAL" } });
  await tx.message.update({ where: { id: run.inputMessageId }, data: { deliveryStatus: "SENT" } });
  await tx.outboxEvent.update({ where: { id: lease.outboxId }, data: { status: "PROCESSED", processedAt: now } });
  return current;
}

/** Recheck identity, expiry and the current creator's permission at both
 * resolution and dispatch. Effective policy is separately evaluated live. */
export async function assertV2Approval(approval: ApprovalRequest, execution: ToolExecution | null, actor?: string, reject = false, tx: Prisma.TransactionClient = prisma) {
  const bound = record(approval.maximumApprovedEffect);
  if (!execution || !actor || actor !== bound.ownerId || !approval.generationRunId || !approval.sessionId
    || !approval.conversationId || !approval.requestPayloadHash || !approval.expiresAt
    || execution.id !== approval.toolExecutionId || execution.sessionId !== approval.sessionId
    || execution.approvalRequestId !== approval.id || execution.requestPayloadHash !== approval.requestPayloadHash
    || approval.expiresAt.toISOString() !== bound.expiresAt || approval.expiresAt <= new Date()
    || bound.approvalId !== approval.id || bound.executionId !== execution.id || bound.sessionId !== execution.sessionId
    || bound.runId !== approval.generationRunId || bound.digest !== approval.requestPayloadHash
    || bound.contactId !== approval.contactId || bound.conversationId !== approval.conversationId
    || bound.representativeId !== approval.representativeId) throw changed();
  const run = await tx.generationRun.findUnique({ where: { id: approval.generationRunId }, select: {
    inputMessageId: true, episodeId: true, status: true, conversationId: true, representativeVersionId: true, contextSnapshot: true,
    conversation: { select: { representativeId: true, sourceChannel: true, contactId: true, audienceIdentityId: true,
      representative: { select: { ownerId: true, slug: true } } } } } });
  const c = run?.conversation;
  const frozen = record(record(run?.contextSnapshot).v2ComputeApproval);
  if (!run || !c || run.status !== "WAITING_APPROVAL" || run.inputMessageId !== bound.messageId
    || !run.episodeId || run.episodeId !== bound.episodeId
    || run.conversationId !== approval.conversationId || c.representative.ownerId !== actor
    || run.representativeVersionId !== bound.versionId || c.representativeId !== approval.representativeId
    || c.contactId !== approval.contactId || c.sourceChannel !== "web" || c.audienceIdentityId !== bound.audienceIdentityId
    || Object.keys(frozen).length !== Object.keys(bound).length || Object.keys(bound).some(k => frozen[k] !== bound[k])
  ) throw changed();
  if (!reject) {
    if (!run.representativeVersionId || !c.contactId || !c.audienceIdentityId ||
        await v2ApprovalAccess({ runId: approval.generationRunId, conversationId: run.conversationId,
          representativeId: c.representativeId, contactId: c.contactId, versionId: run.representativeVersionId,
          audienceIdentityId: c.audienceIdentityId }, tx) !== "eligible") throw changed();
    const session = await tx.computeSession.findFirst({ where: {
      id: approval.sessionId, generationRunId: approval.generationRunId, conversationId: run.conversationId,
      representativeId: c.representativeId, contactId: c.contactId, representativeVersionId: run.representativeVersionId,
      requestedBy: "AUDIENCE", status: { in: ["REQUESTED", "STARTING", "IDLE", "RUNNING"] }, expiresAt: { gt: new Date() },
    }, select: { id: true } });
    if (!session) throw changed();
    await assertMcpBinding(tx, c.representativeId, execution, bound);
  }
  if (tx !== prisma) await lockComputeApprover(tx, actor);
  if (await assertOwnerCanResolveApproval({ ownerId: actor, representativeSlug: c.representative.slug,
    approvalId: approval.id }) !== "compute") throw changed();
}
