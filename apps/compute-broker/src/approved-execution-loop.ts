import type { ApprovalRequest, Prisma } from "@prisma/client";
import { finalizeComputeApprovalConversation } from "@delegate/web-data";

import { processNextApprovedExecution } from "./executions";
import { recoverInterruptedExecution } from "./interrupted-execution";
import { prisma } from "./prisma";

let processing = false;

export function startApprovedExecutionLoop(input: { intervalMs?: number } = {}) {
  const intervalMs = Math.max(250, input.intervalMs ?? 750);

  const tick = async () => {
    if (processing) return;
    processing = true;
    try {
      await recoverInterruptedApprovedExecutions();
      for (let count = 0; count < 5; count += 1) {
        const processed = await processNextApprovedExecution();
        if (!processed) break;
      }
      await reconcileApprovalConversationResults();
    } catch (error) {
      console.error("approved compute execution loop failed", error);
    } finally {
      processing = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

export async function recoverInterruptedApprovedExecutions() {
  const now = new Date();
  const staleBefore = new Date(now.getTime() - 10 * 60 * 1000);
  const stale = await prisma.toolExecution.findMany({
    where: {
      status: "RUNNING",
      approvalRequestId: { not: null },
      AND: [
        {
          OR: [
            { startedAt: { lt: staleBefore } },
            {
              startedAt: null,
              createdAt: { lt: staleBefore },
            },
          ],
        },
        {
          session: {
            expiresAt: { lte: now },
          },
        },
      ],
    },
    select: {
      id: true,
      sessionId: true,
      executionLeaseToken: true,
      transportOutcome: true,
    },
    take: 20,
  });
  for (const execution of stale) {
    await recoverInterruptedExecution(execution, now, execution.sessionId);
  }
}

// Apply the batch limit after matching the exact receipt. Waiting on a
// provider or reconciliation must never starve the next deliverable result.
export function reconcilableApprovals(tx: Prisma.TransactionClient = prisma) {
  return tx.$queryRaw<Pick<ApprovalRequest, "id" | "status" | "toolExecutionId">[]>`
    SELECT a.id, a.status, a."toolExecutionId"
    FROM "ApprovalRequest" a
    JOIN "GenerationRun" g ON g.id = a."generationRunId"
    LEFT JOIN "ToolExecution" e ON e.id = a."toolExecutionId"
    WHERE g.status = 'WAITING_APPROVAL'
      AND a.id = COALESCE(g."contextSnapshot" #>> '{piApprovalContinuation,approvalId}',
                          g."contextSnapshot" #>> '{v2ComputeApproval,approvalId}', a.id)
      AND (a.status IN ('REJECTED', 'EXPIRED') OR (
        a.status = 'APPROVED' AND e.status IN ('SUCCEEDED', 'FAILED', 'CANCELED')
        AND NOT (
          COALESCE(g."errorCode", '') IN ('v2_stop_requested', 'v2_episode_closed', 'v2_receipt_unknown', 'v2_delivery_revoked')
          AND (COALESCE(e."transportOutcome", '') = 'outcome_unknown' OR COALESCE(e."semanticOutcome", '') = 'unknown')
        )
      ))
    ORDER BY a."resolvedAt", a.id
    LIMIT 20
  `;
}

export async function reconcileApprovalConversationResults() {
  const approvals = await reconcilableApprovals();

  for (const approval of approvals) {
    if (approval.status === "REJECTED" || approval.status === "EXPIRED") {
      await finalizeComputeApprovalConversation({
        approvalId: approval.id,
        outcome: approval.status === "REJECTED" ? "rejected" : "expired",
      });
      continue;
    }
    if (!approval.toolExecutionId) continue;
    const execution = await prisma.toolExecution.findUnique({
      where: { id: approval.toolExecutionId },
      select: {
        status: true,
        requestedPath: true,
        session: { select: { failureReason: true } },
        artifacts: {
          select: {
            id: true,
            kind: true,
            objectKey: true,
            mimeType: true,
            sizeBytes: true,
            summary: true,
          },
        },
      },
    });
    if (!execution || !["SUCCEEDED", "FAILED", "CANCELED"].includes(execution.status)) continue;
    await finalizeComputeApprovalConversation({
      approvalId: approval.id,
      outcome: execution.status === "SUCCEEDED"
          ? "completed"
          : execution.status === "CANCELED"
            ? "policy_denied"
            : "failed",
      ...(execution.session?.failureReason
        ? {
            failureReason: execution.session.failureReason,
          }
        : {}),
      ...(execution.artifacts.length
        ? {
            artifacts: execution.artifacts.map((artifact) => ({
              id: artifact.id,
              kind: artifact.kind.toLowerCase(),
              objectKey: artifact.objectKey,
              mimeType: artifact.mimeType,
              sizeBytes: artifact.sizeBytes,
              summary: artifact.summary,
              ...(artifact.kind === "FILE" && execution.requestedPath
                ? { fileName: execution.requestedPath.split("/").pop() || "result.txt" }
                : {}),
            })),
          }
        : {}),
    });
  }
}
