import { currentV2Delivery, leaveV2ApprovalWait, stopV2Run } from "./v2-approval-control";
import { validV2DeliveryIdentity } from "./v2-approval-access";
import { generationEvent } from "./workspace/generation";
import {
  ConversationEpisodeStatus,
  GenerationRunStatus,
  MessageContentType,
  MessageDeliveryStatus,
  MessageSenderType,
  Prisma,
} from "@prisma/client";
import { buildMessageRetentionExpiry } from "@delegate/runtime";

import {
  readGenerationWalletReservation,
  runConversationWriteTransaction,
} from "./conversation-platform";
import {
  releaseConversationWalletUsage,
  type UsageChargeClient,
} from "./agent-wallet-usage-charge";
import { prisma } from "./prisma";
import {
  releaseConversationEntitlementByGenerationRunId,
  type ServiceEntitlementClient,
} from "./service-entitlements";
import {
  markPiApprovalContinuationCompleted,
  readPiApprovalContinuation,
} from "./pi-approval-continuation";

export type ComputeApprovalConversationOutcome =
  | "completed"
  | "failed"
  | "rejected"
  | "expired"
  | "policy_denied";

export async function finalizeComputeApprovalConversation(input: {
  approvalId: string;
  outcome: ComputeApprovalConversationOutcome;
  artifacts?: Array<{
    id: string;
    kind: string;
    summary?: string | null;
    objectKey: string;
    mimeType: string;
    sizeBytes: number;
    fileName?: string;
  }>;
  failureReason?: string;
}) {
  const approvalReference = await prisma.approvalRequest.findUnique({
    where: { id: input.approvalId },
    select: {
      generationRun: {
        select: {
          id: true,
          conversationId: true,
        },
      },
    },
  });
  const runReference = approvalReference?.generationRun;
  if (!runReference) return null;

  const result = await runConversationWriteTransaction(async (tx) => {
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${runReference.conversationId}))
    `;
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${runReference.id}))
    `;
    const approval = await tx.approvalRequest.findUnique({
      where: { id: input.approvalId },
      include: {
        generationRun: true,
        representative: { select: { displayName: true, slug: true } },
      },
    });
    const run = approval?.generationRun;
    if (!approval || !run) return null;
    if (
      run.id !== runReference.id
      || run.conversationId !== runReference.conversationId
    ) {
      return null;
    }
    const webAction = run.contextSnapshot && typeof run.contextSnapshot === "object" && !Array.isArray(run.contextSnapshot)
      ? run.contextSnapshot.v2ComputeApproval : undefined;
    const v2 = webAction && typeof webAction === "object" && !Array.isArray(webAction) ? webAction : null;
    if (v2 && (v2.approvalId !== approval.id || v2.executionId !== approval.toolExecutionId
      || v2.digest !== approval.requestPayloadHash || v2.runId !== run.id || v2.conversationId !== run.conversationId
      || v2.representativeId !== approval.representativeId || v2.contactId !== approval.contactId)) return null;
    const live = v2 ? await tx.conversation.findUniqueOrThrow({
      where: { id: run.conversationId },
      select: { activeEpisodeId: true, state: true, audienceIdentityId: true,
        episodes: { where: { id: run.episodeId ?? "" }, select: { status: true, endedAt: true } } },
    }) : null;
    if (live && v2) {
      const episode = live.episodes[0];
      const closed = !episode || !!episode.endedAt || ["RESOLVED", "ARCHIVED", "FAILED"].includes(episode.status)
        || run.episodeId !== live.activeEpisodeId || v2.episodeId !== run.episodeId || run.errorCode === "v2_episode_closed";
      const stop = run.errorCode === "v2_stop_requested";
      if (closed || stop || run.errorCode === "v2_delivery_revoked" || live.audienceIdentityId !== v2.audienceIdentityId ||
          !await validV2DeliveryIdentity(tx, run.id)) {
        await stopV2Run(tx, run.conversationId, run.id, stop ? "v2_stop_requested" :
          closed ? "v2_episode_closed" : "v2_delivery_revoked", "system", approval.id);
        return null;
      }
    }
    const activeContinuation = readPiApprovalContinuation(run.contextSnapshot);
    // A late/duplicate result for step A must never terminalize or overwrite
    // the currently pending step B in the same generation.
    if (activeContinuation && activeContinuation.approvalId !== approval.id) return null;
    if (activeContinuation?.version === 2 && activeContinuation.status === "completed") return null;
    if (run.status === GenerationRunStatus.COMPLETED && run.outputMessageId) {
      let message = await tx.message.findUnique({ where: { id: run.outputMessageId } });
      if (!message) return null;
      if (
        message.deliveryStatus !== MessageDeliveryStatus.SENT
        && message.deliveryStatus !== MessageDeliveryStatus.CANCELED
        && (!v2 || await currentV2Delivery(tx, run.id, run.conversationId, message.id))
        && !message.externalMessageId
      ) {
        await enqueueComputeApprovalDeliveryInTransaction(tx, {
          workspaceSnapshotId: run.workspaceSnapshotId,
          runId: run.id,
          conversationId: run.conversationId,
          inputMessageId: run.inputMessageId,
          outputMessageId: message.id,
          approvalId: approval.id,
        });
      }
      return {
        message,
      };
    }
    if (run.status !== GenerationRunStatus.WAITING_APPROVAL) {
      return null;
    }

    const now = new Date();
    const conversation = await tx.conversation.findUnique({
      where: { id: run.conversationId },
      select: { state: true },
    });
    if (!conversation) {
      throw new Error("Compute approval conversation not found.");
    }
    const walletReservation = readGenerationWalletReservation(
      run.runtimePolicySnapshot,
    );
    if (!v2 && (conversation.state === "HUMAN_ACTIVE" || conversation.state === "NEEDS_HUMAN")) {
      const releasedSnapshot =
        walletReservation
          ? markComputeGenerationWalletReleased(
              run.runtimePolicySnapshot,
              now,
            )
          : null;
      const deferred = await tx.generationRun.updateMany({
        where: {
          id: run.id,
          status: GenerationRunStatus.WAITING_APPROVAL,
        },
        data: {
          status: GenerationRunStatus.WAITING_HUMAN,
          completedAt: null,
          canceledAt: null,
          ...(releasedSnapshot
            ? { runtimePolicySnapshot: releasedSnapshot }
            : {}),
        },
      });
      if (deferred.count !== 1) {
        throw new Error(
          "Compute generation changed while deferring its approval result to human control.",
        );
      }
      await releaseConversationEntitlementByGenerationRunId(
        {
          generationRunId: run.id,
          reason: "generation_deferred_for_human",
        },
        tx as unknown as ServiceEntitlementClient,
      );
      if (walletReservation) {
        await releaseConversationWalletUsage(
          {
            usageChargeId: walletReservation.usageChargeId,
            expectedGenerationRunId: run.id,
            reason: "generation_deferred_to_human",
            idempotencyKey: `generation:${run.id}:release`,
          },
          tx as unknown as UsageChargeClient,
        );
      }
      return null;
    }

    const piContinuation = readPiApprovalContinuation(run.contextSnapshot);
    if (
      (input.outcome === "completed" || (input.outcome === "failed"
        && piContinuation?.version === 2
        && ["browse_in_sandbox", "search_current_web", "read_public_web"].includes(
          String((piContinuation.checkpoint?.["pending"] as Record<string, unknown> | undefined)?.["toolName"]))))
      && piContinuation?.status === "pending"
      && piContinuation.approvalId === approval.id
    ) {
      const continuationArtifacts = (input.artifacts ?? []).map((artifact) => ({
        id: artifact.id,
        kind: artifact.kind,
        mimeType: artifact.mimeType,
        sizeBytes: artifact.sizeBytes,
        ...(artifact.fileName ? { fileName: artifact.fileName } : {}),
      }));
      const resumedRun = await tx.generationRun.updateMany({
        where: {
          id: run.id,
          status: GenerationRunStatus.WAITING_APPROVAL,
        },
        data: {
          status: GenerationRunStatus.QUEUED,
          outputMessageId: null,
          completedAt: null,
          canceledAt: null,
          errorCode: null,
          errorMessage: null,
          contextSnapshot: markPiApprovalContinuationCompleted(
            run.contextSnapshot,
            {
              approvalId: approval.id,
              completedAt: now,
              artifacts: continuationArtifacts,
              resultStatus: input.outcome === "completed" ? "completed" : "failed",
            },
          ),
        },
      });
      if (resumedRun.count !== 1) {
        throw new Error(
          "Compute generation changed while resuming its approved Pi continuation.",
        );
      }
      const resumedConversation = await tx.conversation.updateMany({
        where: {
          id: run.conversationId,
          state: { notIn: ["HUMAN_ACTIVE", "NEEDS_HUMAN"] },
        },
        data: { state: "AI_QUEUED", lastMessageAt: now },
      });
      if (resumedConversation.count !== 1) {
        throw new Error(
          "Compute approval conversation changed while resuming Pi.",
        );
      }
      if (run.episodeId) {
        await tx.conversationEpisode.updateMany({
          where: {
            id: run.episodeId,
            status: ConversationEpisodeStatus.WAITING_APPROVAL,
          },
          data: { status: ConversationEpisodeStatus.ACTIVE },
        });
      }
      await tx.outboxEvent.upsert({
        where: {
          idempotencyKey:
            `generation.approval-continuation:${run.id}:${approval.id}`,
        },
        create: {
          conversationId: run.conversationId,
          aggregateType: "generation_run",
          aggregateId: run.id,
          eventType: generationEvent(run.workspaceSnapshotId),
          payload: {
            runId: run.id,
            conversationId: run.conversationId,
            messageId: run.inputMessageId,
            ...(run.workspaceSnapshotId ? { workspaceSnapshotId: run.workspaceSnapshotId } : {}),
            approvalId: approval.id,
            approvalContinuation: true,
          },
          idempotencyKey:
            `generation.approval-continuation:${run.id}:${approval.id}`,
        },
        update: {},
      });
      return null;
    }

    // V2 has no resumed model to select deliverables. Derive them again from
    // the execution receipt, including after a crash between execution and delivery.
    // Never attach logs, arbitrary provider JSON or artifacts from failed work.
    let confirmedTimeout = false;
    if (v2) {
      const execution = await tx.toolExecution.findFirst({ where: { id: approval.toolExecutionId!,
        sessionId: approval.sessionId, approvalRequestId: approval.id, requestPayloadHash: approval.requestPayloadHash,
        session: { generationRunId: run.id, conversationId: run.conversationId, representativeId: approval.representativeId,
          contactId: approval.contactId, conversation: { audienceIdentityId: String(v2.audienceIdentityId) } } },
        select: { id: true, status: true, transportOutcome: true, semanticOutcome: true, requestedPath: true, capability: true,
          requestedCommand: true, responseSnapshot: true, exitCode: true, finishedAt: true,
          artifacts: { where: { sessionId: approval.sessionId, conversationId: run.conversationId,
            contactId: approval.contactId, representativeId: approval.representativeId },
            select: { id: true, objectKey: true, kind: true, summary: true, mimeType: true, sizeBytes: true } } } });
      if (!execution || execution.status === "RUNNING" || (input.outcome === "completed" && (execution.status !== "SUCCEEDED" || approval.status !== "APPROVED"))) return null;
      const unknown = execution.transportOutcome === "outcome_unknown" || execution.semanticOutcome === "unknown";
      if (unknown) {
        // No automatic replay, release or charge on an indeterminate transport
        // receipt. Keep the original operation available for reconciliation.
        if (run.errorCode === "v2_receipt_unknown") return null;
        const notice = await tx.message.upsert({
          where: { conversationId_clientMessageId: { conversationId: run.conversationId,
            clientMessageId: "compute-approval-unknown:" + approval.id } },
          update: {},
          create: { conversationId: run.conversationId, episodeId: run.episodeId,
            clientMessageId: "compute-approval-unknown:" + approval.id,
            senderType: "REPRESENTATIVE", senderDisplayName: approval.representative.displayName,
            text: "执行结果尚未确认。请联系创建者核对记录，系统不会自动重试。",
            contentType: "TEXT", content: { kind: "compute_approval_unknown", approvalId: approval.id },
            deliveryStatus: "SENT", retentionExpiresAt: buildMessageRetentionExpiry(now) },
        });
        await tx.generationRun.update({ where: { id: run.id },
          data: { outputMessageId: notice.id, errorCode: "v2_receipt_unknown" } });
        return { message: notice };
      }
      if (input.outcome === "failed" && !["FAILED", "CANCELED"].includes(execution.status)) return null;
      // A session can be reused. A timeout must come from this execution's
      // own durable response, never the last error on the current session.
      const response = execution.responseSnapshot;
      if (input.outcome === "failed" && approval.status === "APPROVED" && execution.status === "FAILED"
        && execution.capability === "EXEC" && execution.requestedCommand === "isolated_python"
        && execution.transportOutcome === "response_received" && execution.semanticOutcome === "failed"
        && execution.exitCode === 124 && execution.finishedAt && !execution.artifacts.some(a => a.kind === "FILE")
        && response && typeof response === "object" && !Array.isArray(response)) {
        const snapshot = response.execution, session = response.session;
        confirmedTimeout = Boolean(response.outcome === "failed"
          && snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) && snapshot.id === execution.id
          && session && typeof session === "object" && !Array.isArray(session) && session.id === approval.sessionId
          && session.failureReason === "isolated_python_command_timeout");
      }
      const kind = execution.capability === "BROWSER" ? "SCREENSHOT" : execution.capability === "EXEC"
        ? execution.requestedPath ? "FILE" : "STDOUT" : null;
      const artifacts = input.outcome === "completed" ? execution.artifacts.filter(a => a.kind === kind).map(a => ({
        ...a, kind: a.kind.toLowerCase(), ...(execution.requestedPath ? { fileName: execution.requestedPath.split("/").pop()! } : {}),
      })) : [];
      input = { ...input, artifacts };
    }
    const text = confirmedTimeout
      ? "审批已通过，但隔离计算已超时，未交付结果。系统没有重新执行。"
      : formatComputeOutcome(input);
    const message = await tx.message.upsert({
      where: {
        conversationId_clientMessageId: {
          conversationId: run.conversationId,
          clientMessageId: `compute-approval-result:${approval.id}`,
        },
      },
      create: {
        conversationId: run.conversationId,
        episodeId: run.episodeId,
        senderType: MessageSenderType.REPRESENTATIVE,
        senderDisplayName: approval.representative.displayName,
        contentType: MessageContentType.TOOL_RESULT,
        text,
        content: {
          kind: "compute_approval_result",
          ...(v2 ? { requiresGenerationDelivery: true } : {}),
          approvalId: approval.id,
          outcome: input.outcome,
          artifactIds: input.artifacts?.map((artifact) => artifact.id) ?? [],
        },
        clientMessageId: `compute-approval-result:${approval.id}`,
        deliveryStatus: MessageDeliveryStatus.QUEUED,
        retentionExpiresAt: buildMessageRetentionExpiry(now),
        createdAt: now,
      },
      update: {
        text,
        content: {
          kind: "compute_approval_result",
          ...(v2 ? { requiresGenerationDelivery: true } : {}),
          approvalId: approval.id,
          outcome: input.outcome,
          artifactIds: input.artifacts?.map((artifact) => artifact.id) ?? [],
        },
        deliveryStatus: MessageDeliveryStatus.QUEUED,
      },
    });

    await tx.messageAttachment.deleteMany({ where: { messageId: message.id } });
    if (input.artifacts?.length) {
      await tx.messageAttachment.createMany({
        data: input.artifacts.map((artifact) => ({
          messageId: message.id,
          fileName: resolveConversationArtifactFileName(artifact),
          mimeType: artifact.mimeType,
          sizeBytes: artifact.sizeBytes,
          objectKey: artifact.id,
          externalUrl: `/reps/${approval.representative.slug}/chat/artifacts/${artifact.id}/download`,
        })),
      });
    }

    const completedRun = await tx.generationRun.updateMany({
      where: {
        id: run.id,
        status: GenerationRunStatus.WAITING_APPROVAL,
      },
      data: {
        status: GenerationRunStatus.COMPLETED,
        outputMessageId: message.id,
        completedAt: now,
        ...(input.outcome === "completed"
          ? {
              contextSnapshot: markComputeGenerationDeliveryBillingPending(
                run.contextSnapshot,
              ),
            }
          : {}),
        errorCode: input.outcome === "failed" || input.outcome === "policy_denied"
          ? `compute_${input.outcome}`
          : null,
        errorMessage: input.failureReason?.slice(0, 1000) ?? null,
      },
    });
    if (completedRun.count !== 1) {
      throw new Error(
        "Compute generation changed while completing its approval result.",
      );
    }
    if (v2) {
      // The original task may finish after human takeover or a newer turn.
      // Only advance this episode when it is still awaiting this operation.
      await leaveV2ApprovalWait(tx, run.conversationId, run.episodeId, now);
    } else {
      const settledConversation = await tx.conversation.updateMany({
        where: {
          id: run.conversationId,
          state: { notIn: ["HUMAN_ACTIVE", "NEEDS_HUMAN"] },
        },
        data: {
          state: "WAITING_USER",
          lastMessageAt: now,
        },
      });
      if (settledConversation.count !== 1) {
        throw new Error(
          "Compute approval conversation changed while completing its result.",
        );
      }
      if (run.episodeId) {
        const settledEpisode = await tx.conversationEpisode.updateMany({
          where: {
            id: run.episodeId,
            status: {
              notIn: [
                ConversationEpisodeStatus.HUMAN_ACTIVE,
                ConversationEpisodeStatus.NEEDS_HUMAN,
              ],
            },
          },
          data: { status: ConversationEpisodeStatus.WAITING_USER },
        });
        if (settledEpisode.count !== 1) {
          throw new Error(
            "Compute approval episode changed while completing its result.",
          );
        }
      }
    }
    if (input.outcome !== "completed") {
      await releaseConversationEntitlementByGenerationRunId(
        {
          generationRunId: run.id,
          reason: `compute_${input.outcome}`,
        },
        tx as unknown as ServiceEntitlementClient,
      );
    }
    if (walletReservation) {
      if (input.outcome !== "completed") {
        await releaseConversationWalletUsage(
          {
            usageChargeId: walletReservation.usageChargeId,
            expectedGenerationRunId: run.id,
            failed:
              input.outcome === "failed"
              || input.outcome === "policy_denied",
            reason: `compute_${input.outcome}`,
            idempotencyKey: `generation:${run.id}:release`,
          },
          tx as unknown as UsageChargeClient,
        );
      }
    }
    await enqueueComputeApprovalDeliveryInTransaction(tx, {
      workspaceSnapshotId: run.workspaceSnapshotId,
      runId: run.id,
      conversationId: run.conversationId,
      inputMessageId: run.inputMessageId,
      outputMessageId: message.id,
      approvalId: approval.id,
    });
    return {
      message,
    };
  });
  if (!result) return null;
  if (!result.message) return null;
  return result.message;
}

async function enqueueComputeApprovalDeliveryInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    runId: string;
    conversationId: string;
    inputMessageId: string;
    workspaceSnapshotId: string | null;
    outputMessageId: string;
    approvalId: string;
  },
) {
  return tx.outboxEvent.upsert({
    where: {
      idempotencyKey:
        `generation.delivery.requested:${input.runId}:${input.outputMessageId}`,
    },
    create: {
      conversationId: input.conversationId,
      aggregateType: "generation_run",
      aggregateId: input.runId,
      eventType: generationEvent(input.workspaceSnapshotId),
      payload: {
        runId: input.runId,
        conversationId: input.conversationId,
        messageId: input.inputMessageId,
        ...(input.workspaceSnapshotId ? { workspaceSnapshotId: input.workspaceSnapshotId } : {}),
        outputMessageId: input.outputMessageId,
        approvalId: input.approvalId,
        deliveryOnly: true,
      },
      idempotencyKey:
        `generation.delivery.requested:${input.runId}:${input.outputMessageId}`,
    },
    update: {},
  });
}

export function formatComputeOutcome(input: {
  outcome: ComputeApprovalConversationOutcome;
  artifacts?: Array<{
    id: string;
    kind: string;
    summary?: string | null;
    objectKey: string;
    mimeType: string;
    fileName?: string;
  }>;
  failureReason?: string;
}) {
  const publicFailureReason = input.failureReason
    ? renderPublicComputeFailureReason(input.failureReason)
    : null;
  if (input.outcome === "rejected") {
    return "委托任务未获批准，因此没有执行。";
  }
  if (input.outcome === "expired") {
    return "委托任务审批已超时，任务未执行。如仍需要，请重新提交请求。";
  }
  if (input.outcome === "policy_denied") {
    return `审批后安全策略复核未通过，任务没有执行。${publicFailureReason ? `\n\n原因：${publicFailureReason}` : ""}`;
  }

  const artifacts = input.artifacts?.length
    ? input.artifacts.map((artifact) => {
        const label = artifact.kind.toLowerCase() === "file" ? "已生成文件" : "已生成结果";
        return `${label}：${resolveConversationArtifactFileName(artifact)}`;
      }).join("\n")
    : "没有生成可展示的结果文件。";
  if (input.outcome === "failed") {
    return `审批已通过，但委托任务执行失败。\n\n${artifacts}${publicFailureReason ? `\n\n原因：${publicFailureReason}` : ""}`;
  }
  return `审批已通过，委托任务执行完成。\n\n${artifacts}`;
}

function markComputeGenerationWalletReleased(
  snapshot: Prisma.JsonValue | null,
  now: Date,
): Prisma.InputJsonObject | null {
  if (
    !snapshot
    || typeof snapshot !== "object"
    || Array.isArray(snapshot)
    || !readGenerationWalletReservation(snapshot)
  ) {
    return null;
  }
  const {
    walletReservation: _walletReservation,
    ...rest
  } = snapshot as Prisma.JsonObject;
  return {
    ...rest,
    billingMode: "service_credit_released",
    billingFinalizedAt: now.toISOString(),
  } as Prisma.InputJsonObject;
}

function markComputeGenerationDeliveryBillingPending(
  snapshot: Prisma.JsonValue | null,
): Prisma.InputJsonObject {
  const current = snapshot
    && typeof snapshot === "object"
    && !Array.isArray(snapshot)
      ? snapshot as Prisma.JsonObject
      : {};
  return {
    ...current,
    deliveryBilling: {
      version: 1,
      status: "pending",
    },
  };
}

function renderPublicComputeFailureReason(failureReason: string) {
  if (failureReason.includes("path_outside_allowed_workspace")) {
    return "输出位置不符合沙盒安全规则；请重新描述希望生成的内容，文件位置将由系统自动管理。";
  }
  if (failureReason.includes("external_tool_error_result")) {
    return "外部数据服务返回了错误，本次查询未完成。请稍后重试，或改用其他已发布的数据源。";
  }
  return "执行过程中出现错误，详细原因已记录供代表所有者查看。";
}

function resolveConversationArtifactFileName(artifact: {
  id: string;
  kind: string;
  mimeType: string;
  summary?: string | null;
  fileName?: string;
}) {
  if (artifact.fileName?.trim()) return artifact.fileName.trim().split("/").pop() || artifact.fileName.trim();
  if (artifact.kind.toLowerCase() === "file" && artifact.summary?.includes(":")) {
    const path = artifact.summary.split(":", 1)[0]?.trim();
    if (path) return path.split("/").pop() || path;
  }
  const extension = artifact.mimeType.includes("json")
    ? "json"
    : artifact.mimeType.includes("csv")
      ? "csv"
      : artifact.mimeType.includes("png")
        ? "png"
        : artifact.mimeType.includes("jpeg")
          ? "jpg"
          : "txt";
  return `${artifact.kind.toLowerCase()}-${artifact.id}.${extension}`;
}
