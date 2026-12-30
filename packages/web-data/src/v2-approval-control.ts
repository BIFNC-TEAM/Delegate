import type { Prisma } from "@prisma/client";
import {
  cancelStartedMemoryUseForGeneration, markGenerationWalletReleased, readGenerationWalletReservation,
  releasePendingGenerationDeliveryBillingInTransaction, runConversationWriteTransaction,
} from "./conversation-platform";
import { releaseConversationEntitlementByGenerationRunId, type ServiceEntitlementClient } from "./service-entitlements";
import { releaseConversationWalletUsage, type UsageChargeClient } from "./agent-wallet-usage-charge";
import { validV2DeliveryIdentity } from "./v2-approval-access";
import { lockComputeApprover } from "./workspace/scope";
import { assertOwnerCanResolveApproval } from "./owner-access";

type Tx = Prisma.TransactionClient;
type Reason = "v2_stop_requested" | "v2_episode_closed" | "v2_delivery_revoked";
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
export function v2Binding(context: unknown) {
  const binding = record(record(context).v2ComputeApproval);
  return binding.protocol === "v2_web_action" && typeof binding.approvalId === "string" &&
    typeof binding.executionId === "string" ? { ...binding, approvalId: binding.approvalId, executionId: binding.executionId } : null;
}

export const v2UnsentResult = {
  status: "COMPLETED", contextSnapshot: { path: ["v2ComputeApproval", "protocol"], equals: "v2_web_action" },
  outputMessage: { is: { contentType: "TOOL_RESULT", externalMessageId: null, deliveryStatus: { in: ["QUEUED", "PROCESSING", "FAILED"] } } },
} satisfies Prisma.GenerationRunWhereInput;

async function cancelExpiry(tx: Tx, approvalRequestId: string, reason: Reason, now: Date) {
  const workflows = await tx.workflowRun.findMany({ where: { approvalRequestId, status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true, engine: true, externalWorkflowId: true } });
  for (const flow of workflows) {
    const temporal = flow.engine === "TEMPORAL" && !!flow.externalWorkflowId;
    const changed = await tx.workflowRun.updateMany({
      where: { id: flow.id, status: { in: ["QUEUED", "RUNNING"] } },
      data: { status: "CANCELED", enginePhase: temporal ? "CANCEL_REQUESTED" : "CANCELED",
        nextWakeAt: null, completedAt: now, cancelRequestedAt: now, lastObservedAt: now, output: { outcome: reason } },
    });
    if (changed.count && temporal) await tx.workflowCommandOutbox.create({ data: {
      workflowRunId: flow.id, commandType: "CANCEL", payload: { source: reason, requestedAt: now.toISOString() },
    } });
  }
}

// The caller holds the conversation lock and has already terminalized this run.
export async function leaveV2ApprovalWait(tx: Tx, conversationId: string, episodeId: string | null, lastMessageAt?: Date) {
  if (!episodeId || await tx.generationRun.findFirst({
    where: { conversationId, episodeId, status: "WAITING_APPROVAL" }, select: { id: true },
  })) return;
  const advanced = await tx.conversation.updateMany({
    where: { id: conversationId, activeEpisodeId: episodeId, state: "WAITING_APPROVAL" },
    data: { state: "WAITING_USER", ...(lastMessageAt ? { lastMessageAt } : {}) },
  });
  if (advanced.count) await tx.conversationEpisode.updateMany({
    where: { id: episodeId, conversationId, status: "WAITING_APPROVAL", endedAt: null },
    data: { status: "WAITING_USER" },
  });
}

// Caller holds the conversation lock. The broker takes the same locks before
// marking possible dispatch. A RUNNING claim alone is still safe to cancel.
export async function stopV2Run(tx: Tx, conversationId: string, runId: string, reason: Reason,
  actor: string, expectedApprovalId?: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${runId}))`;
  const run = await tx.generationRun.findFirst({ where: { id: runId, conversationId,
    OR: [{ status: "WAITING_APPROVAL" }, v2UnsentResult] } });
  const binding = v2Binding(run?.contextSnapshot);
  if (!run || !binding || (expectedApprovalId && binding.approvalId !== expectedApprovalId)) return false;
  const execution = await tx.toolExecution.findFirst({ where: { id: binding.executionId, approvalRequestId: binding.approvalId,
    session: { generationRunId: runId, conversationId } }, select: { status: true, transportOutcome: true, semanticOutcome: true } });
  if (!execution) throw new Error("v2_execution_binding_changed");
  const now = new Date();
  // A later episode close cannot make a previously stopped result readable again.
  if (run.errorCode === "v2_stop_requested") reason = "v2_stop_requested";
  else if (reason === "v2_episode_closed" && run.errorCode === "v2_delivery_revoked") reason = "v2_delivery_revoked";
  const uncertain = execution.transportOutcome === "outcome_unknown" || execution.semanticOutcome === "unknown";
  if (uncertain || (execution.status === "RUNNING" && execution.transportOutcome !== "confirmed_not_sent")) {
    // Keep the run discoverable by the receipt reconciler. No settlement
    // until the operation's real terminal state has been established.
    if (run.errorCode === "v2_stop_requested" || run.errorCode === reason) return false;
    await tx.generationRun.update({ where: { id: run.id }, data: {
      errorCode: reason, errorMessage: "Awaiting the original execution receipt.",
    } });
    return true;
  }

  const rejected = await tx.approvalRequest.updateMany({ where: {
    id: binding.approvalId, generationRunId: runId, conversationId, status: "PENDING",
  }, data: { status: "REJECTED", resolvedBy: actor, resolvedAt: now, decisionNote: reason } });
  if (rejected.count) await cancelExpiry(tx, binding.approvalId, reason, now);
  if (["QUEUED", "BLOCKED", "RUNNING"].includes(execution.status)) {
    const canceled = await tx.toolExecution.updateMany({ where: { id: binding.executionId, approvalRequestId: binding.approvalId,
      status: { in: ["QUEUED", "BLOCKED", "RUNNING"] }, OR: [{ transportOutcome: null }, { transportOutcome: "confirmed_not_sent" }] },
      data: { status: "CANCELED", finishedAt: now, executionLeaseToken: null, transportOutcome: "confirmed_not_sent" } });
    if (!canceled.count) throw new Error("v2_dispatch_state_changed");
  }
  if (run.status === "COMPLETED" && run.outputMessageId) {
    const message = await tx.message.updateMany({ where: { id: run.outputMessageId, conversationId, externalMessageId: null,
      deliveryStatus: { in: ["QUEUED", "PROCESSING", "FAILED"] } }, data: { deliveryStatus: "CANCELED", failureCode: reason } });
    if (!message.count) throw new Error("v2_delivery_state_changed");
    await tx.messageDeliveryAttempt.updateMany({
      where: { messageId: run.outputMessageId, conversationId, externalMessageId: null,
        status: { in: ["QUEUED", "PROCESSING", "FAILED"] }, attemptPhase: { in: ["CREATED", "CALL_PREPARED"] } },
      data: { status: "CANCELED", attemptPhase: "CANCELED_BEFORE_START", completedAt: now,
        leaseToken: null, leaseExpiresAt: null, failureCode: reason },
    });
    await releasePendingGenerationDeliveryBillingInTransaction(tx, { generationRunId: run.id, releasedAt: now, reason, canceled: true });
  }
  await tx.outboxEvent.updateMany({ where: { aggregateType: "generation_run", aggregateId: runId,
    status: { in: ["PENDING", "PROCESSING", "FAILED"] } }, data: { status: "PROCESSED", processedAt: now, lastError: reason } });
  await cancelStartedMemoryUseForGeneration(tx, runId, "memory_generation_canceled", now);
  // No successful delivery: reconcile this generation's own reservation only.
  const wallet = run.status === "WAITING_APPROVAL" && readGenerationWalletReservation(run.runtimePolicySnapshot);
  if (run.status === "WAITING_APPROVAL") {
    await releaseConversationEntitlementByGenerationRunId({ generationRunId: runId, reason }, tx as unknown as ServiceEntitlementClient);
    if (wallet) await releaseConversationWalletUsage({ usageChargeId: wallet.usageChargeId, expectedGenerationRunId: runId,
      reason, idempotencyKey: "generation:" + runId + ":release" }, tx as unknown as UsageChargeClient);
  }
  const released = wallet && markGenerationWalletReleased(run.runtimePolicySnapshot, now);
  const retain = reason === "v2_episode_closed" && execution.status === "SUCCEEDED"
    && await validV2DeliveryIdentity(tx, runId);
  await tx.generationRun.update({ where: { id: runId }, data: {
    ...(retain ? { status: "COMPLETED", completedAt: run.completedAt ?? now, outputMessageId: null } as const
      : { status: "CANCELED", canceledAt: now } as const),
    errorCode: reason, errorMessage: null, ...(released ? { runtimePolicySnapshot: released } : {}) } });
  if (reason !== "v2_episode_closed") await leaveV2ApprovalWait(tx, conversationId, run.episodeId);
  return true;
}

export async function closeV2Episode(tx: Tx, conversationId: string, episodeId: string) {
  const runs = await tx.generationRun.findMany({ where: { conversationId, episodeId,
    OR: [{ status: "WAITING_APPROVAL", contextSnapshot: { path: ["v2ComputeApproval", "protocol"], equals: "v2_web_action" } },
      v2UnsentResult] }, select: { id: true }, orderBy: { id: "asc" } });
  for (const run of runs) await stopV2Run(tx, conversationId, run.id, "v2_episode_closed", "system");
}

export async function stopV2ApprovalByOwner(input: { ownerId: string; representativeSlug: string; approvalId: string }) {
  if (await assertOwnerCanResolveApproval(input) !== "compute") throw new Error("v2_approval_scope_changed");
  return runConversationWriteTransaction(async tx => {
    const ref = await tx.approvalRequest.findUniqueOrThrow({ where: { id: input.approvalId },
      select: { conversationId: true, generationRunId: true } });
    if (!ref.conversationId || !ref.generationRunId) throw new Error("v2_approval_scope_changed");
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ref.conversationId}))`;
    await lockComputeApprover(tx, input.ownerId);
    const approval = await tx.approvalRequest.findFirstOrThrow({ where: {
      id: input.approvalId, conversationId: ref.conversationId, generationRunId: ref.generationRunId,
      representative: { slug: input.representativeSlug, ownerId: input.ownerId },
      maximumApprovedEffect: { path: ["protocol"], equals: "v2_web_action" },
    }, select: { representativeId: true } });
    const changed = await stopV2Run(tx, ref.conversationId, ref.generationRunId, "v2_stop_requested", input.ownerId, input.approvalId);
    if (changed) await tx.eventAudit.create({ data: { type: "APPROVAL_RESOLVED", ownerId: input.ownerId,
      representativeId: approval.representativeId, conversationId: ref.conversationId,
      payload: { action: "v2_stop_requested", approvalId: input.approvalId, runId: ref.generationRunId } } });
    return { outcome: changed ? "stop_requested" as const : "unchanged" as const };
  });
}

// Final Web publication uses this check again under the conversation and run locks.
export async function currentV2Delivery(tx: Tx, runId: string, conversationId: string, outputMessageId: string) {
  const row = await tx.generationRun.findFirst({ where: {
    id: runId, conversationId, outputMessageId, status: "COMPLETED",
    outputMessage: { is: { id: outputMessageId, conversationId, contentType: "TOOL_RESULT", senderType: "REPRESENTATIVE" } },
  }, select: { episodeId: true, contextSnapshot: true, outputMessage: { select: { episodeId: true, content: true } },
    episode: { select: { status: true, endedAt: true } }, conversation: { select: { activeEpisodeId: true, sourceChannel: true } } } });
  const binding = v2Binding(row?.contextSnapshot);
  const content = record(row?.outputMessage?.content);
  return !!row && !!binding && row.conversation.sourceChannel === "web" && row.episodeId === row.conversation.activeEpisodeId &&
    row.episodeId === row.outputMessage?.episodeId && row.episode && !row.episode.endedAt &&
    !["RESOLVED", "ARCHIVED", "FAILED"].includes(row.episode.status) &&
    content.kind === "compute_approval_result" && content.approvalId === binding.approvalId &&
    await validV2DeliveryIdentity(tx, runId);
}

// Disabling compute withdraws future dispatch permission. Only an explicit
// stop also suppresses work that crossed the dispatch boundary.
export async function restrictV2Runs(tx: Tx, representativeId: string, ownerId: string, stopRunning: boolean) {
  const targets = await tx.generationRun.findMany({
    where: { conversation: { representativeId }, OR: [
      { status: "WAITING_APPROVAL", contextSnapshot: { path: ["v2ComputeApproval", "protocol"], equals: "v2_web_action" } },
      ...(stopRunning ? [v2UnsentResult] : []),
    ] },
    select: { id: true, conversationId: true, contextSnapshot: true },
    orderBy: [{ conversationId: "asc" }, { id: "asc" }],
  });
  for (const target of targets) {
    const binding = v2Binding(target.contextSnapshot);
    if (!binding) continue;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${target.conversationId}))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${target.id}))`;
    if (!stopRunning) {
      const action = await tx.toolExecution.findUniqueOrThrow({ where: { id: binding.executionId },
        select: { status: true, transportOutcome: true } });
      if (action.status === "RUNNING" ? action.transportOutcome !== "confirmed_not_sent"
        : !["BLOCKED", "QUEUED"].includes(action.status)) continue;
    }
    await stopV2Run(tx, target.conversationId, target.id, "v2_stop_requested", ownerId, binding.approvalId);
  }
}
