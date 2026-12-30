import {
  approvalExpirationDedupeKey,
  getWorkflowEngineConfig,
  resolveWorkflowDispatchTarget,
  scheduleApprovalExpiration,
  shouldDispatchWorkflowViaTemporalOutbox,
} from "@delegate/workflows";
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { parkV2Approval, type McpApprovalBinding } from "./v2-approval";
import { SessionError } from "./session-error";

const approvalTimeoutMinutes = parseInt(
  process.env.WORKFLOW_APPROVAL_TIMEOUT_MINUTES?.trim() || "30",
  10,
);
const workflowEngineConfig = getWorkflowEngineConfig(process.env);

type ApprovalRequestContext = {
  representativeId: string;
  contactId: string | null;
  conversationId: string | null;
  generationRunId: string | null;
  sessionId: string | null;
  toolExecutionId: string | null;
  subagentId: string | null;
  reason: string;
  requestedActionSummary: string;
  riskSummary: string;
  requestPayloadHash: string | null;
  matchedPolicyRuleId: string | null;
};

type ApprovalRequestParams = {
  webLease?: { outboxId: string; leaseAttempt: number };
  mcpApproval?: McpApprovalBinding;
  representativeId: string;
  contactId?: string | null;
  conversationId?: string | null;
  generationRunId?: string | null;
  sessionId: string;
  executionId: string;
  subagentId: string;
  reason: string;
  requestedActionSummary: string;
  riskSummary: string;
  requestPayloadHash?: string;
  matchedPolicyRuleId?: string;
};

export async function createApprovalRequestForExecution(
  params: ApprovalRequestParams,
) {
  try {
    return await prisma.$transaction(async (tx) => {
      const existingApproval = await tx.approvalRequest.findUnique({
        where: {
          toolExecutionId: params.executionId,
        },
      });
      if (existingApproval) {
        assertApprovalRequestContext(existingApproval, params);
        return existingApproval;
      }

      let scheduledAt = scheduleApprovalExpiration(
        new Date(),
        approvalTimeoutMinutes,
      );
      let approval = await tx.approvalRequest.create({
        data: {
          representativeId: params.representativeId,
          contactId: params.contactId ?? null,
          conversationId: params.conversationId ?? null,
          generationRunId: params.generationRunId ?? null,
          sessionId: params.sessionId,
          toolExecutionId: params.executionId,
          subagentId: params.subagentId,
          status: "PENDING",
          reason: params.reason,
          requestedActionSummary: params.requestedActionSummary,
          riskSummary: params.riskSummary,
          expiresAt: scheduledAt,
          requestPayloadHash: params.requestPayloadHash ?? null,
          matchedPolicyRuleId: params.matchedPolicyRuleId ?? null,
          maximumApprovedEffect: Prisma.JsonNull,
        },
      });

      await tx.toolExecution.update({
        where: { id: params.executionId },
        data: {
          approvalRequestId: approval.id,
        },
      });

      await tx.eventAudit.create({
        data: {
          representativeId: params.representativeId,
          contactId: params.contactId ?? null,
          conversationId: params.conversationId ?? null,
          type: "APPROVAL_REQUESTED",
          payload: {
            approvalRequestId: approval.id,
            executionId: params.executionId,
            subagentId: params.subagentId,
            reason: params.reason,
          },
        },
      });

      if (params.webLease) {
        approval = await parkV2Approval(tx, approval, params.webLease, params.mcpApproval);
        scheduledAt = approval.expiresAt!;
      }

      const dedupeKey = approvalExpirationDedupeKey(approval.id);
      const existingWorkflow = await tx.workflowRun.findUnique({
        where: {
          dedupeKey,
        },
        select: {
          id: true,
        },
      });

      if (!existingWorkflow) {
        const dispatchTarget = resolveWorkflowDispatchTarget({
          config: workflowEngineConfig,
          kind: "approval_expiration",
          representativeKey: params.representativeId,
          subjectId: approval.id,
        });
        const isTemporal =
          shouldDispatchWorkflowViaTemporalOutbox(dispatchTarget);
        const workflow = await tx.workflowRun.create({
          data: {
            representativeId: params.representativeId,
            contactId: params.contactId ?? null,
            conversationId: params.conversationId ?? null,
            approvalRequestId: approval.id,
            subagentId: params.subagentId,
            kind: "APPROVAL_EXPIRATION",
            engine: isTemporal ? "TEMPORAL" : "LOCAL_RUNNER",
            status: "QUEUED",
            ...(isTemporal
              ? {
                  enginePhase: "DISPATCH_PENDING",
                  nextWakeAt: scheduledAt,
                }
              : {}),
            dedupeKey,
            queueName: dispatchTarget.queueName,
            externalWorkflowId: dispatchTarget.externalWorkflowId,
            scheduledAt,
            input: {
              approvalId: approval.id,
              subagentId: params.subagentId,
              timeoutMinutes: approvalTimeoutMinutes,
            },
            ...(isTemporal
              ? {
                  commandOutbox: {
                    create: {
                      commandType: "START",
                      payload: {
                        source: "approval_expiration_enqueue",
                        scheduledAt: scheduledAt.toISOString(),
                      },
                    },
                  },
                }
              : {}),
          },
        });

        await tx.eventAudit.create({
          data: {
            representativeId: params.representativeId,
            contactId: params.contactId ?? null,
            conversationId: params.conversationId ?? null,
            type: "WORKFLOW_ENQUEUED",
            payload: {
              workflowRunId: workflow.id,
              workflowKind: "approval_expiration",
              approvalRequestId: approval.id,
              subagentId: params.subagentId,
              configuredEngine: dispatchTarget.configuredEngine,
              effectiveEngine: dispatchTarget.effectiveEngine,
              queueName: dispatchTarget.queueName,
              externalWorkflowId: dispatchTarget.externalWorkflowId,
              temporalReady: dispatchTarget.temporalReady,
              fallbackReason: dispatchTarget.fallbackReason,
              scheduledAt: scheduledAt.toISOString(),
            },
          },
        });
      }

      return approval;
    });
  } catch (error) {
    if (!isPrismaUniqueConstraintError(error)) {
      throw error;
    }

    const existingApproval = await prisma.approvalRequest.findUnique({
      where: {
        toolExecutionId: params.executionId,
      },
    });
    if (!existingApproval) {
      throw error;
    }

    assertApprovalRequestContext(existingApproval, params);
    return existingApproval;
  }
}

function assertApprovalRequestContext(
  approval: ApprovalRequestContext,
  params: ApprovalRequestParams,
) {
  const matches =
    approval.representativeId === params.representativeId &&
    approval.contactId === (params.contactId ?? null) &&
    approval.conversationId === (params.conversationId ?? null) &&
    approval.generationRunId === (params.generationRunId ?? null) &&
    approval.sessionId === params.sessionId &&
    approval.toolExecutionId === params.executionId &&
    approval.subagentId === params.subagentId &&
    approval.reason === params.reason &&
    approval.requestedActionSummary === params.requestedActionSummary &&
    approval.riskSummary === params.riskSummary &&
    approval.requestPayloadHash === (params.requestPayloadHash ?? null) &&
    approval.matchedPolicyRuleId === (params.matchedPolicyRuleId ?? null);

  if (!matches) {
    throw new SessionError(409, "approval_request_execution_context_mismatch");
  }
}

function isPrismaUniqueConstraintError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "P2002"
  );
}
