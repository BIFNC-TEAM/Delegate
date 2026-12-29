import { createHash, randomBytes } from "node:crypto";
import { posix as pathPosix } from "node:path";

import {
  executeToolResponseSchema,
  compiledSandboxTaskMetadataSchema,
  listApprovalsResponseSchema,
  listArtifactsResponseSchema,
  nativeComputerUseExecutionResponseSchema,
  resolveComputeSubagentIdForCapability,
  resolveApprovalRequestSchema,
  resolveApprovalResponseSchema,
  toolExecutionRequestSchema,
  type CapabilityKind,
  type CompiledSandboxTaskMetadata,
  type BrowserExecutionMode,
  type ComputeFilesystemMode,
  type ComputeSubagentId,
  type ExecuteToolResponse,
  type NativeComputerProvider,
  type ToolExecutionRequest,
  type IsolatedPythonRequest,
} from "@delegate/compute-protocol";
import { Prisma, type ApprovalRequest } from "@prisma/client";
import { auditErrorCode, auditReference, isAgentContextAuthorizationError } from "@delegate/runtime";
import {
  finalizeComputeApprovalConversation, v2ApprovalAccess,
  assertAgentContextForExecution,
  captureAgentExecutionSources,
  persistAgentExecutionSourceReceipt,
} from "@delegate/web-data";

import { assertV2Approval, isV2Approval } from "./v2-approval";
import { createV2DispatchFence, lockV2ApprovalScope, type V2DispatchFence } from "./v2-dispatch";
import { createApprovalRequestForExecution } from "./approvals";
import {
  recordExecutionCosts,
  type ExecutionCostSummary,
} from "./billing";
import {
  buildOpenCodeCaptureCommand,
  buildOpenCodeComputerUseCommand,
  buildPlaywrightBrowseCommand,
  buildPlaywrightNativeCommand,
  parsePlaywrightBrowseArtifactPayload,
} from "./browser";
import { recordBrowserNavigation } from "./browser-sessions";
import { computeBrokerConfig } from "./config";
import { ensureComputeSessionLease } from "./leases";
import {
  persistExecutionArtifacts,
  persistFileArtifact,
  persistJsonArtifact,
  persistScreenshotArtifact,
} from "./artifacts";
import { computeLifecycleHooks } from "./lifecycle-hooks";
import {
  beginRepresentativeMcpBindingHealthObservation,
  loadRepresentativeMcpBinding,
  recordRepresentativeMcpBindingFailure,
  recordRepresentativeMcpBindingSuccess,
  resolveMcpToolName,
  type RepresentativeMcpBindingHealthObservation,
} from "./mcp-bindings";
import {
  callRemoteMcpTool,
  isMcpToolErrorResult,
  toMcpExecutionFailureSummary,
  toMcpHealthFailureCode,
} from "./mcp";
import { assertLiveMcpToolSchemaPin } from "./mcp-tool-definitions";
import { executeNativeComputerUseLoop } from "./native-browser";
import { loadLatestNativeBrowserSeed } from "./native-browser-seed";
import { extractHostname, isHostnameAllowed, normalizeNetworkAllowlist } from "./network-allowlist";
import { normalizeContainerPath } from "./path-utils";
import { prisma } from "./prisma";
import { evaluateExecutionRequest, loadSessionPolicyContext } from "./policy";
import { runRunnerExecution } from "./runner";
import type { SandboxProviderLease } from "./sandbox-provider";
import { createConfiguredProviderRegistry } from "./sandbox-leases";
import {
  mapCapabilityFromDb,
  mapCapabilityToDb,
  mapRunnerTypeFromDb,
  mapPolicyDecisionToDb,
  serializeApprovalRequest,
  serializeArtifact,
  serializeExecution,
  serializeSession,
} from "./serializers";
import { SessionError } from "./session-error";
import { assertMcpProviderOperationCurrent, pinMcpProviderOperation } from "./mcp-provider-operation";
import { assertLogicalActionDispatch, logicalPayloadHash, prepareLogicalAction, type ActionEffect } from "./logical-actions";
import { evaluateCodeExecutionPreflight, evaluatePythonExecutionPreflight, requiresGeneralCodeProfile } from "./code-preflight";
import { pythonActionId, validatePythonRequest, verifyPythonInputManifest } from "./isolated-python/request";
import { runBrokerPythonExecution } from "./isolated-python/broker-execution";

type PolicyExecutionContext = Awaited<ReturnType<typeof loadSessionPolicyContext>>;
type LeasedSessionRecord = {
  id: string;
  representativeId: string;
  contactId: string | null;
  conversationId: string | null;
  runnerType: string;
  runnerLeaseId: string | null;
  sandboxLeaseId: string | null;
  containerId: string | null;
  startedAt: Date | null;
};
type NormalizedExecutionInput = {
  logicalAction?: ToolExecutionRequest["logicalAction"];
  rejectApprovalWait?: boolean;
  v2Approval?: ToolExecutionRequest["v2Approval"];
  capability: CapabilityKind;
  subagentId: ComputeSubagentId;
  browserMode: BrowserExecutionMode;
  command: string | undefined;
  content: string | undefined;
  path: string | undefined;
  domain: string | undefined;
  url: string | undefined;
  task: string | undefined;
  nativeProvider: NativeComputerProvider | undefined;
  maxSteps: number;
  allowMutations: boolean;
  bindingId: string | undefined;
  bindingSlug: string | undefined;
  toolName: string | undefined;
  toolArguments: Record<string, unknown> | undefined;
  approvalRequired: boolean;
  workingDirectory: string | undefined;
  estimatedTokens: number | undefined;
  hasPaidEntitlement: boolean;
  compiledTask?: CompiledSandboxTaskMetadata;
  isolatedPython?: IsolatedPythonRequest;
  generationWorkLease?: ToolExecutionRequest["generationWorkLease"];
  inlineCodeIntegrityVerified?: boolean;
  serverVerifiedReadOnlyMcp?: boolean;
};

type ExecutionPlan = {
  capability: CapabilityKind;
  requestedCommand: string | undefined;
  requestedPath: string | undefined;
  workingDirectory: string | undefined;
  runnerImage: string;
  command: string;
  networkMode: PolicyExecutionContext["profile"]["networkMode"];
  filesystemMode: PolicyExecutionContext["profile"]["filesystemMode"];
};

type SandboxLeaseForExecution = {
  id: string;
  provider: string;
  providerSandboxId: string | null;
  runnerLeaseId: string | null;
  containerId: string | null;
  sessionRoot: string | null;
  sandboxIdentityId: string;
};

type BrowserCaptureSummary = {
  transportKind: "playwright" | "openai_computer" | "claude_computer_use" | "opencode_computer_use";
  profilePath?: string;
  title?: string;
  finalUrl?: string;
  textSnippet?: string;
  screenshotArtifactId?: string;
  jsonArtifactId?: string;
  traceArtifactId?: string;
  nativeFinalText?: string | undefined;
};

type RuntimeExecutionResult = {
  exitCode: number;
  wallMs: number;
  bytesRead: number;
  artifacts: Awaited<ReturnType<typeof persistExecutionArtifacts>>;
  failureSummary?: string | undefined;
  browserCapture?: BrowserCaptureSummary | undefined;
  transport: "docker" | "mcp";
  transportOutcome?: "response_received" | "confirmed_not_sent" | "outcome_unknown";
  semanticOutcome?: "succeeded" | "failed" | "unknown";
  canceled?: boolean;
  remoteUrl?: string | undefined;
  providerCostCents?: number | undefined;
  browserCostCents?: number | undefined;
  mcpCostCents?: number | undefined;
  nativeComputerUse?:
    | {
        provider: NativeComputerProvider;
        executionMode: "native";
        maxSteps: number;
        allowMutations: boolean;
        traceArtifactId?: string | null | undefined;
        finalText?: string | null | undefined;
      }
    | undefined;
};

async function replayPythonAction(id: string, generationRunId: string, input: NormalizedExecutionInput) {
  const previous = await prisma.toolExecution.findUnique({ where: { id }, include: { session: true } });
  if (!previous) return null;
  if (previous.session?.generationRunId !== generationRunId || previous.requestPayloadHash !== hashRequestPayload(buildExecutionRequestPayload(input))) {
    throw new SessionError(409, "isolated_python_action_parameters_changed");
  }
  const saved = executeToolResponseSchema.safeParse(previous.responseSnapshot);
  if (saved.success) return saved.data;
  const approval = previous.approvalRequestId ? await prisma.approvalRequest.findUnique({ where: { id: previous.approvalRequestId } }) : null;
  return executeToolResponseSchema.parse({ outcome: approval?.status === "PENDING" ? "pending_approval" : "failed",
    session: serializeSession(previous.session),
    execution: serializeExecution({ ...previous, transportOutcome: previous.transportOutcome ?? "outcome_unknown", semanticOutcome: previous.semanticOutcome ?? "unknown" }),
    ...(approval?.status === "PENDING" ? { approvalRequest: serializeApprovalRequest(approval) } : {}), artifacts: [] });
}

function actionEffect(input: NormalizedExecutionInput): ActionEffect {
  return input.capability === "read" || (input.capability === "browser" && !input.allowMutations)
    || (input.capability === "mcp" && input.serverVerifiedReadOnlyMcp) ? "read" : "write";
}
async function replayLogicalAction(previous: Awaited<ReturnType<typeof prisma.toolExecution.findUniqueOrThrow>>) {
  if (["RUNNING", "QUEUED"].includes(previous.status)) throw new SessionError(409, "logical_action_in_progress");
  const session = await prisma.computeSession.findUniqueOrThrow({ where: { id: previous.sessionId! } });
  const approval = previous.approvalRequestId ? await prisma.approvalRequest.findUnique({ where: { id: previous.approvalRequestId } }) : null;
  if (previous.status === "BLOCKED" && !approval) throw new SessionError(409, "logical_action_in_progress");
  if (approval?.status === "PENDING") return executeToolResponseSchema.parse({ outcome: "pending_approval", session: serializeSession(session),
    execution: serializeExecution(previous), approvalRequest: serializeApprovalRequest(approval), artifacts: [] });
  const saved = executeToolResponseSchema.safeParse(previous.responseSnapshot);
  if (saved.success && saved.data.outcome !== "pending_approval") return saved.data;
  const artifacts = previous.status === "SUCCEEDED" ? await prisma.artifact.findMany({ where: { toolExecutionId: previous.id } }) : [];
  return executeToolResponseSchema.parse({ outcome: previous.status === "SUCCEEDED" ? "completed" : "failed", session: serializeSession(session),
    execution: serializeExecution(previous), artifacts: artifacts.map(serializeArtifact) });
}

export async function executeTool(sessionId: string, rawInput: unknown) {
  const {
    input,
    context,
    decision,
    mcpBinding,
    serverVerifiedReadOnlyMcp,
    inlineCodeIntegrityVerified,
    sessionSubagentId,
  } =
    await evaluateExecutionRequest(sessionId, rawInput);
  const normalized = normalizeExecutionInput(
    input,
    mcpBinding,
    serverVerifiedReadOnlyMcp,
    inlineCodeIntegrityVerified,
  );
  let effectiveDecision = resolveEffectiveDecision({
    context,
    input: normalized,
    decision,
  });
  if (normalized.v2Approval && (!normalized.logicalAction || !normalized.generationWorkLease || !context.audienceAuthorization
    || !(normalized.isolatedPython || normalized.capability === "mcp" || (normalized.capability === "browser" && normalized.browserMode === "deterministic")))) {
    throw new SessionError(409, "v2_approval_context_required");
  }
  if (effectiveDecision.decision === "ask" && context.audienceAuthorization) {
    const session = context.session;
    // A caller cannot turn a V2 turn into a legacy approval by stripping its
    // protocol flag. Existing non-V2 approvals retain their own control path.
    if (!normalized.v2Approval && session.generationRunId) {
      const run = await prisma.generationRun.findUnique({ where: { id: session.generationRunId },
        select: { contextSnapshot: true } });
      const snapshot = run?.contextSnapshot;
      if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot) && snapshot.agentVariant === "v2")
        effectiveDecision = { decision: "deny", reason: "v2_approval_context_required" };
    } else if (normalized.v2Approval) {
      const access = session.generationRunId && session.conversationId && session.contactId && session.representativeVersionId
        ? await v2ApprovalAccess({ runId: session.generationRunId, conversationId: session.conversationId,
          contactId: session.contactId, representativeId: session.representativeId, versionId: session.representativeVersionId })
        : "forbidden";
      if (access !== "eligible") effectiveDecision = { decision: "deny", reason: "v2_approval_" + access };
    }
  }
  if (normalized.isolatedPython && effectiveDecision.decision !== "deny") {
    await verifyPythonInputManifest(context.session.generationRunId!, normalized.isolatedPython);
  }
  if (normalized.isolatedPython && !normalized.logicalAction && effectiveDecision.decision !== "deny") {
    const id = pythonActionId(context.session.generationRunId!, normalized.isolatedPython.actionKey);
    const previous = await replayPythonAction(id, context.session.generationRunId!, normalized);
    if (previous) return previous;
    const unresolved = await prisma.toolExecution.findFirst({ where: {
      id: { startsWith: "py_" }, session: { generationRunId: context.session.generationRunId },
      OR: [{ status: "RUNNING" }, { transportOutcome: "outcome_unknown" }],
    }, select: { id: true } });
    if (unresolved) throw new SessionError(409, "isolated_python_previous_action_unresolved");
  }
  await computeLifecycleHooks.emit({
    kind: "tool_preflight",
    scope: {
      representativeId: context.session.representativeId,
      representativeSlug: context.session.representative.slug,
      contactId: context.session.contactId ?? null,
      conversationId: context.session.conversationId ?? null,
    },
    sessionId,
    subagentId: sessionSubagentId,
    capability: normalized.capability,
    decision: effectiveDecision.decision,
    reason: effectiveDecision.reason,
    ...(requiresGeneralCodeProfile(normalized) ? {
      codeClassification: "untrusted_code" as const,
      inlineCodeIntegrityVerified: Boolean(normalized.inlineCodeIntegrityVerified),
      codeExecutionProfileId: (normalized.isolatedPython ? evaluatePythonExecutionPreflight(context.profile) : evaluateCodeExecutionPreflight(context.profile)).profileId,
    } : {}),
    ...(normalized.command ? { requestedCommand: normalized.command } : {}),
    ...(normalized.path ? { requestedPath: normalized.path } : {}),
    ...(normalized.workingDirectory ? { workingDirectory: normalized.workingDirectory } : {}),
    ...(normalized.capability === "mcp"
      ? {
          transport: "mcp",
          ...(normalized.bindingId ? { bindingId: normalized.bindingId } : {}),
          ...(normalized.url ? { remoteUrl: normalized.url } : {}),
        }
      : {}),
  });
  if (effectiveDecision.decision === "deny") {
    const requestPayload = buildExecutionRequestPayload(normalized);
    return blockExecution({
      session: context.session,
      subagentId: sessionSubagentId,
      capability: normalized.capability,
      requestedCommand: getPersistedCommand(normalized),
      requestedPath: normalized.path,
      workingDirectory: normalized.workingDirectory,
      policyDecision: "deny",
      reason: effectiveDecision.reason,
      ...(requestPayload ? { requestPayload } : {}),
      mcpBindingId: normalized.bindingId,
    });
  }

  const requestPayload = buildExecutionRequestPayload(normalized);
  // Capture the definition from the same server-side grant as the policy
  // decision. A subsequent discovery must never change what the owner approves.
  const mcpApproval = (() => {
    if (!normalized.v2Approval || effectiveDecision.decision !== "ask" || normalized.capability !== "mcp") return;
    const definition = context.runtimeAuthority.mcpBindings
      .find(grant => grant.id === mcpBinding?.id)?.toolDefinitions?.find(tool =>
        tool.exactToolName === normalized.toolName && tool.bindingRevision === mcpBinding?.configRevision);
    if (!mcpBinding || !definition?.toolSchemaHash || !definition.bindingDefinitionHash) {
      throw new SessionError(409, "v2_approval_scope_changed");
    }
    return {
      mcpBindingId: mcpBinding.id, mcpRevision: mcpBinding.configRevision,
      mcpToolName: definition.exactToolName,
      mcpSchemaHash: definition.toolSchemaHash.replace(/^sha256:/u, ""),
      mcpDefinitionHash: definition.bindingDefinitionHash.replace(/^sha256:/u, ""),
    };
  })();
  const reservation = await prepareLogicalAction({ session: context.session, effect: actionEffect(normalized),
    ...(normalized.logicalAction ? { action: normalized.logicalAction } : {}),
    ...(normalized.generationWorkLease ? { workLease: normalized.generationWorkLease } : {}),
    payloadHash: hashRequestPayload(requestPayload), needsApproval: effectiveDecision.decision === "ask",
    executionData: { sessionId, capability: mapCapabilityToDb(normalized.capability), subagentId: sessionSubagentId,
      requestedCommand: normalized.isolatedPython ? "isolated_python" : getPersistedCommand(normalized) ?? null, requestedPath: normalized.path ?? null, requestPayload,
      workingDirectory: normalized.workingDirectory ?? null, mcpBindingId: normalized.bindingId ?? null,
      policyDecision: mapPolicyDecisionToDb(effectiveDecision.decision) },
  });
  if (reservation?.kind === "replay") return replayLogicalAction(reservation.execution);

  if (effectiveDecision.decision === "ask") {
    const requestPayload = buildExecutionRequestPayload(normalized);
    const execution = reservation?.execution ?? await prisma.toolExecution.create({
        data: {
          ...(normalized.isolatedPython ? { id: pythonActionId(context.session.generationRunId!, normalized.isolatedPython.actionKey), requestPayloadHash: hashRequestPayload(requestPayload) } : {}),
          sessionId,
          capability: mapCapabilityToDb(normalized.capability),
          subagentId: sessionSubagentId,
          status: "BLOCKED",
          requestedCommand: getPersistedCommand(normalized) ?? null,
          requestedPath: normalized.path ?? null,
          ...(requestPayload ? { requestPayload } : {}),
          workingDirectory: normalized.workingDirectory ?? null,
          mcpBindingId: normalized.bindingId ?? null,
          policyDecision: mapPolicyDecisionToDb("ask"),
        },
      }).catch(async error => {
        if (normalized.isolatedPython && error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
          throw new SessionError(409, "isolated_python_action_already_recorded");
        }
        throw error;
      });

    const approval = await createApprovalRequestForExecution({
      ...(normalized.v2Approval ? { webLease: normalized.generationWorkLease! } : {}),
      ...(mcpApproval ? { mcpApproval } : {}),
      representativeId: context.session.representativeId,
      contactId: context.session.contactId ?? null,
      conversationId: context.session.conversationId ?? null,
      generationRunId: context.session.generationRunId ?? null,
      sessionId,
      executionId: execution.id,
      subagentId: sessionSubagentId,
      reason: effectiveDecision.reason,
      requestedActionSummary: summarizeAction(normalized),
      riskSummary: buildRiskSummary(effectiveDecision.reason),
      ...(requestPayload ? { requestPayloadHash: hashRequestPayload(requestPayload) } : {}),
      ...(effectiveDecision.matchedRuleId
        ? { matchedPolicyRuleId: effectiveDecision.matchedRuleId }
        : {}),
    }).catch(async error => {
      // The logical action was reserved in a separate transaction. If parking
      // failed, do not leave its ordinal waiting for an approval that cannot
      // arrive. A committed approval or an active lease wins this race.
      if (normalized.v2Approval && reservation?.kind === "reserved") {
        await prisma.toolExecution.updateMany({
          where: {
            id: execution.id, sessionId, requestPayloadHash: execution.requestPayloadHash,
            status: "BLOCKED", approvalRequestId: null, executionLeaseToken: null,
            transportOutcome: null, startedAt: null, finishedAt: null,
          },
          data: {
            status: "FAILED", transportOutcome: "confirmed_not_sent",
            semanticOutcome: "failed", finishedAt: new Date(),
          },
        });
      }
      throw error;
    });

    const session = await touchSessionIdle(sessionId);

    await prisma.eventAudit.create({
      data: {
        representativeId: context.session.representativeId,
        contactId: context.session.contactId ?? null,
        conversationId: context.session.conversationId ?? null,
        type: "TOOL_EXECUTION_BLOCKED",
        payload: {
          sessionId,
          executionId: execution.id,
          subagentId: sessionSubagentId,
          decision: "ask",
          reasonRef: auditReference(effectiveDecision.reason),
          approvalRequestId: approval.id,
        },
      },
    });

    const response = executeToolResponseSchema.parse({
      outcome: "pending_approval",
      session: serializeSession(session),
      execution: serializeExecution({
        ...execution,
        approvalRequestId: approval.id,
      }),
      approvalRequest: serializeApprovalRequest(approval),
      artifacts: [],
    });
    return response;
  }

  return runAllowedExecution({
    context,
    ...(reservation?.kind === "reserved" ? { existingExecutionId: reservation.execution.id, expectedExecutionLeaseToken: reservation.executionLeaseToken! } : {}),
    input: {
      ...normalized,
      subagentId: sessionSubagentId,
    },
  }).catch(async error => {
    if (normalized.isolatedPython && !normalized.logicalAction && error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const replay = await replayPythonAction(pythonActionId(context.session.generationRunId!, normalized.isolatedPython.actionKey), context.session.generationRunId!, normalized);
      if (replay) return replay;
    }
    throw error;
  });
}

// The original generation lease ends when the action is parked. Recheck the
// exact stored request against current policy and entitlements at both gates.
async function checkV2ActionPolicy(
  approval: ApprovalRequest,
  executionId: string,
  sessionId: string,
  request: NormalizedExecutionInput,
) {
  const current = await evaluateExecutionRequest(sessionId, toToolExecutionRequest(request), { approvedExecutionId: executionId });
  const checked = normalizeExecutionInput(current.input, current.mcpBinding,
    current.serverVerifiedReadOnlyMcp, current.inlineCodeIntegrityVerified);
  const permission = resolveEffectiveDecision({ context: current.context, input: checked, decision: current.decision });
  if (!checked.v2Approval || !checked.logicalAction || permission.decision === "deny"
    || (permission.decision === "ask" && (permission.matchedRuleId ?? null) !== approval.matchedPolicyRuleId)
    || hashRequestPayload(buildExecutionRequestPayload(checked)) !== approval.requestPayloadHash) {
    throw new SessionError(409, "v2_approval_scope_changed");
  }
}

export async function resolveApproval(approvalId: string, rawInput: unknown) {
  const input = resolveApprovalRequestSchema.parse(rawInput);

  const approval = await prisma.approvalRequest.findUnique({
    where: { id: approvalId },
    include: {
      representative: {
        select: { computeMaxSessionMinutes: true },
      },
      session: {
        select: { expiresAt: true },
      },
    },
  });

  if (!approval) {
    throw new SessionError(404, "approval_request_not_found");
  }
  if (
    approval.workspaceSkillReleaseId !== null
    || approval.reason === "skill_version_update_review"
  ) {
    throw new SessionError(409, "approval_request_domain_mismatch");
  }

  if (approval.status !== "PENDING") {
    throw new SessionError(409, "approval_request_already_resolved");
  }

  const resolutionStartedAt = new Date();
  if (approval.expiresAt && approval.expiresAt <= resolutionStartedAt) {
    const didExpire = await prisma.$transaction(async (tx) => {
      const expired = await tx.approvalRequest.updateMany({
        where: {
          id: approval.id,
          status: "PENDING",
          expiresAt: { lte: resolutionStartedAt },
        },
        data: {
          status: "EXPIRED",
          resolvedAt: resolutionStartedAt,
          resolvedBy: "compute-broker",
        },
      });
      if (expired.count !== 1) return false;

      await tx.toolExecution.updateMany({
        where: {
          approvalRequestId: approval.id,
          status: "BLOCKED",
        },
        data: {
          status: "CANCELED",
          finishedAt: resolutionStartedAt,
        },
      });
      await tx.eventAudit.create({
        data: {
          representativeId: approval.representativeId,
          contactId: approval.contactId ?? null,
          conversationId: approval.conversationId ?? null,
          type: "APPROVAL_RESOLVED",
          payload: {
            approvalRequestId: approval.id,
            resolution: "expired",
            resolvedBy: "compute-broker",
          },
        },
      });
      await cancelApprovalWorkflowsTx(tx, {
        approvalId: approval.id,
        resolvedAt: resolutionStartedAt,
        outcome: "canceled_after_expiration",
      });
      return true;
    });

    if (didExpire) {
      await finalizeComputeApprovalConversation({
        approvalId: approval.id,
        outcome: "expired",
      });
      throw new SessionError(409, "approval_request_expired");
    }
    throw new SessionError(409, "approval_request_already_resolved");
  }

  const blockedExecution =
    approval.toolExecutionId
      ? await prisma.toolExecution.findUnique({
          where: { id: approval.toolExecutionId },
        })
      : null;

  if (approval.toolExecutionId && !blockedExecution) {
    throw new SessionError(409, "approval_request_execution_missing");
  }

  // An approval can race both a visitor stop and an episode close. Re-read
  // under the same lock order as the dispatch marker and those controls.
  async function verifyPendingAction(tx: Prisma.TransactionClient) {
    if (!approval || !isV2Approval(approval)) return;
    if (!approval.conversationId || !approval.generationRunId || !blockedExecution) {
      throw new SessionError(409, "v2_approval_scope_changed");
    }
    await lockV2ApprovalScope(tx, approval.representativeId, approval.conversationId, approval.generationRunId,
      input.resolution === "rejected");
    const current = await tx.approvalRequest.findUnique({ where: { id: approval.id } });
    if (current?.status !== "PENDING") throw new SessionError(409, "approval_request_already_resolved");
    if (!isV2Approval(current) || current.representativeId !== approval.representativeId
      || current.generationRunId !== approval.generationRunId
      || current.conversationId !== approval.conversationId || current.requestPayloadHash !== approval.requestPayloadHash) {
      throw new SessionError(409, "v2_approval_scope_changed");
    }
    const execution = await tx.toolExecution.findUnique({ where: { id: blockedExecution.id } });
    await assertV2Approval(current, execution, input.resolvedBy, input.resolution === "rejected", tx);
    if (input.resolution !== "approved") return;
    if (!execution || execution.status !== "BLOCKED" || execution.transportOutcome || execution.semanticOutcome
      || hashRequestPayload(normalizePersistedRequestPayload(execution.requestPayload)) !== current.requestPayloadHash) {
      throw new SessionError(409, "approval_request_payload_changed");
    }
    await checkV2ActionPolicy(current, execution.id, requireExecutionSessionId(execution), reconstructExecutionInput(execution));
  }

  if (input.resolution === "rejected") {
    const resolvedAt = new Date();
    const { updatedApproval, updatedExecution, updatedSession } = await prisma.$transaction(
      async (tx) => {
        await verifyPendingAction(tx);
        const claimedApproval = await tx.approvalRequest.updateMany({
          where: { id: approval.id, status: "PENDING" },
          data: {
            status: "REJECTED",
            resolvedAt,
            resolvedBy: input.resolvedBy ?? "owner-dashboard",
            decisionNote: input.decisionNote ?? null,
          },
        });
        if (claimedApproval.count !== 1) {
          throw new SessionError(409, "approval_request_already_resolved");
        }
        const nextApproval = await tx.approvalRequest.findUniqueOrThrow({
          where: { id: approval.id },
        });

        const nextExecution = blockedExecution
          ? await tx.toolExecution.update({
              where: { id: blockedExecution.id },
              data: {
                status: "CANCELED",
                finishedAt: resolvedAt,
              },
            })
          : null;

        const nextSession =
          approval.sessionId
            ? await tx.computeSession.update({
                where: { id: approval.sessionId },
                data: {
                  status: "IDLE",
                  lastHeartbeatAt: resolvedAt,
                },
              })
            : null;

        await tx.eventAudit.create({
          data: {
            representativeId: approval.representativeId,
            contactId: approval.contactId ?? null,
            conversationId: approval.conversationId ?? null,
            type: "APPROVAL_RESOLVED",
            payload: {
              approvalRequestId: approval.id,
              resolution: "rejected",
              toolExecutionId: approval.toolExecutionId ?? null,
              subagentId: blockedExecution?.subagentId ?? null,
            },
          },
        });

        await cancelApprovalWorkflowsTx(tx, {
          approvalId: approval.id,
          resolvedAt,
          outcome: "canceled_after_manual_rejection",
        });

        return {
          updatedApproval: nextApproval,
          updatedExecution: nextExecution,
          updatedSession: nextSession,
        };
      },
    );

    await finalizeComputeApprovalConversation({
      approvalId: approval.id,
      outcome: "rejected",
    });

    return resolveApprovalResponseSchema.parse({
      outcome: "rejected",
      approvalRequest: serializeApprovalRequest(updatedApproval),
      session: updatedSession ? serializeSession(updatedSession) : null,
      execution: updatedExecution ? serializeExecution(updatedExecution) : null,
      artifacts: [],
    });
  }

  const resolvedAt = new Date();
  const updatedApproval = await prisma.$transaction(async (tx) => {
    await verifyPendingAction(tx);
    const claimedApproval = await tx.approvalRequest.updateMany({
      where: { id: approval.id, status: "PENDING", ...(isV2Approval(approval) ? { expiresAt: { gt: new Date() } } : {}) },
      data: {
        status: "APPROVED",
        resolvedAt,
        resolvedBy: input.resolvedBy ?? "owner-dashboard",
        decisionNote: input.decisionNote ?? null,
      },
    });
    if (claimedApproval.count !== 1) {
      throw new SessionError(409, "approval_request_already_resolved");
    }
    const nextApproval = await tx.approvalRequest.findUniqueOrThrow({
      where: { id: approval.id },
    });

    if (blockedExecution) {
      const queued = await tx.toolExecution.updateMany({
        where: { id: blockedExecution.id, status: "BLOCKED" },
        data: {
          status: "QUEUED",
          startedAt: null,
          finishedAt: null,
          executionLeaseToken: null,
          responseSnapshot: Prisma.DbNull,
        },
      });
      if (queued.count !== 1) {
        throw new SessionError(409, "approval_request_execution_not_blocked");
      }
    }

    await tx.eventAudit.create({
      data: {
        representativeId: approval.representativeId,
        contactId: approval.contactId ?? null,
        conversationId: approval.conversationId ?? null,
        type: "APPROVAL_RESOLVED",
        payload: {
          approvalRequestId: approval.id,
          resolution: "approved",
          toolExecutionId: approval.toolExecutionId ?? null,
          subagentId: blockedExecution?.subagentId ?? null,
        },
      },
    });

    await cancelApprovalWorkflowsTx(tx, {
      approvalId: approval.id,
      resolvedAt,
      outcome: "canceled_after_manual_approval",
    });

    if (approval.contactId) {
      await tx.contact.update({
        where: { id: approval.contactId },
        data: {
          lastApprovalGrantedAt: resolvedAt,
        },
      });
    }

    if (approval.sessionId) {
      const expiryCeiling = resolveApprovalSessionExpiryCeiling({
        existingExpiresAt: approval.session?.expiresAt ?? null,
        resolvedAt,
        currentMaxSessionMinutes:
          approval.representative.computeMaxSessionMinutes,
      });
      await tx.computeSession.updateMany({
        where: {
          id: approval.sessionId,
          expiresAt: { gt: expiryCeiling },
        },
        data: {
          expiresAt: expiryCeiling,
        },
      });
      await tx.computeSession.update({
        where: { id: approval.sessionId },
        data: {
          lastHeartbeatAt: resolvedAt,
          failureReason: null,
        },
      });
    }

    return nextApproval;
  });

  return resolveApprovalResponseSchema.parse({
    outcome: "approved",
    approvalRequest: serializeApprovalRequest(updatedApproval),
    execution: blockedExecution
      ? serializeExecution({ ...blockedExecution, status: "QUEUED" })
      : null,
    artifacts: [],
  });
}

export function resolveApprovalSessionExpiryCeiling(params: {
  existingExpiresAt: Date | null;
  resolvedAt: Date;
  currentMaxSessionMinutes: number;
}) {
  if (!params.existingExpiresAt) {
    throw new SessionError(409, "compute_session_expiry_missing");
  }

  return new Date(
    params.resolvedAt.getTime() +
      Math.max(0, params.currentMaxSessionMinutes) * 60 * 1000,
  );
}

export async function processNextApprovedExecution(onlyApprovalId?: string) {
  const queuedExecutions = await prisma.toolExecution.findMany({
    where: {
      status: "QUEUED",
      approvalRequestId: onlyApprovalId ?? { not: null },
    },
    orderBy: { createdAt: "asc" },
    take: 20,
  });
  let claim:
    | {
        kind: "claimed";
        execution: (typeof queuedExecutions)[number];
        approval: NonNullable<
          Awaited<ReturnType<typeof prisma.approvalRequest.findUnique>>
        >;
        executionLeaseToken: string;
      }
    | null = null;
  for (const candidate of queuedExecutions) {
    if (!candidate.approvalRequestId) continue;
    const candidateClaim = await prisma.$transaction(async (tx) => {
      const [currentExecution, candidateApproval] = await Promise.all([
        tx.toolExecution.findUnique({
          where: { id: candidate.id },
        }),
        tx.approvalRequest.findUnique({
          where: { id: candidate.approvalRequestId! },
        }),
      ]);
      if (
        !currentExecution
        || currentExecution.status !== "QUEUED"
        || currentExecution.approvalRequestId !== candidate.approvalRequestId
        || candidateApproval?.status !== "APPROVED"
        || candidateApproval.toolExecutionId !== currentExecution.id
      ) {
        return null;
      }

      const fencedDispatch = isV2Approval(candidateApproval);
      if (fencedDispatch && (currentExecution.transportOutcome || currentExecution.semanticOutcome)) return null;
      const executionLeaseToken = createExecutionLeaseToken();
      const startedAt = new Date();
      const claimed = await tx.toolExecution.updateMany({
        where: {
          id: currentExecution.id,
          status: "QUEUED",
          approvalRequestId: candidateApproval.id,
          ...(fencedDispatch ? { transportOutcome: null, semanticOutcome: null } : {}),
        },
        data: {
          status: "RUNNING",
          // A legacy worker could have sent with no transport marker. Only
          // this explicit claim marker proves the action has not left yet.
          ...(fencedDispatch ? { transportOutcome: "confirmed_not_sent" } : {}),
          startedAt,
          finishedAt: null,
          executionLeaseToken,
        },
      });
      if (claimed.count !== 1) return null;
      const claimedExecution = await tx.toolExecution.findUniqueOrThrow({
        where: { id: currentExecution.id },
      });
      return {
        kind: "claimed" as const,
        execution: claimedExecution,
        approval: candidateApproval,
        executionLeaseToken,
      };
    });
    if (candidateClaim) {
      claim = candidateClaim;
      break;
    }
  }
  if (!claim) return false;
  const { execution, approval, executionLeaseToken } = claim;
  const executionForRun = execution;

  try {
    if (
      approval.requestPayloadHash &&
      hashRequestPayload(normalizePersistedRequestPayload(executionForRun.requestPayload)) !==
        approval.requestPayloadHash
    ) {
      throw new SessionError(409, "approval_request_payload_changed");
    }
    if (isV2Approval(approval)) await assertV2Approval(approval, executionForRun, approval.resolvedBy ?? undefined);
    const reconstructed = reconstructExecutionInput(executionForRun);
    const rawRequest = toToolExecutionRequest(reconstructed);
    const evaluated = await evaluateExecutionRequest(
      requireExecutionSessionId(executionForRun),
      rawRequest,
      { approvedExecutionId: executionForRun.id },
    );
    const normalized = normalizeExecutionInput(
      evaluated.input,
      evaluated.mcpBinding,
      evaluated.serverVerifiedReadOnlyMcp,
      evaluated.inlineCodeIntegrityVerified,
    );
    const decision = resolveEffectiveDecision({
      context: evaluated.context,
      input: normalized,
      decision: evaluated.decision,
    });

    if (isV2Approval(approval) && (!normalized.v2Approval || !normalized.logicalAction
      || hashRequestPayload(buildExecutionRequestPayload(normalized)) !== approval.requestPayloadHash
      || (decision.decision === "ask" && (decision.matchedRuleId ?? null) !== approval.matchedPolicyRuleId))) {
      throw new SessionError(409, "approval_request_payload_changed");
    }
    if (decision.decision === "deny") {
      const now = new Date();
      const denied = await prisma.$transaction(async (tx) => {
        const canceled = await tx.toolExecution.updateMany({
          where: {
            id: executionForRun.id,
            status: "RUNNING",
            executionLeaseToken,
          },
          data: {
            status: "CANCELED",
            finishedAt: now,
            policyDecision: "DENY",
            executionLeaseToken: null,
          },
        });
        if (canceled.count !== 1) return false;
        await tx.computeSession.update({
          where: { id: requireExecutionSessionId(executionForRun) },
          data: {
            status: "IDLE",
            failureReason: decision.reason,
            lastHeartbeatAt: now,
          },
        });
        return true;
      });
      if (!denied) {
        throw new SessionError(409, "compute_execution_claim_lost");
      }
      await finalizeComputeApprovalConversation({
        approvalId: approval.id,
        outcome: "policy_denied",
        failureReason: decision.reason,
      });
      return true;
    }

    const result = await runAllowedExecution({
      context: evaluated.context,
      input: normalized,
      existingExecutionId: execution.id,
      expectedExecutionLeaseToken: executionLeaseToken,
    });
    await finalizeComputeApprovalConversation({
      approvalId: approval.id,
      outcome: result.outcome === "completed" ? "completed" : "failed",
      artifacts: result.artifacts.map((artifact) => ({
        ...artifact,
        ...(artifact.kind === "file" && (normalized.isolatedPython?.outputFileName || normalized.path)
          ? { fileName: normalized.isolatedPython?.outputFileName ?? (normalized.path?.split("/").pop() || "result.txt") }
          : {}),
      })),
      ...(result.session.failureReason ? { failureReason: result.session.failureReason } : {}),
    });
  } catch (error) {
    if (
      error instanceof SessionError
      && error.message === "compute_execution_claim_lost"
    ) {
      return true;
    }
    const reason = error instanceof Error ? error.message : "approved_compute_execution_failed";
    const now = new Date();
    const closure = await prisma.$transaction(async (tx) => {
      const terminalized = await tx.toolExecution.updateMany({
        where: {
          id: executionForRun.id,
          status: "RUNNING",
          executionLeaseToken,
        },
        data: {
          status: "FAILED",
          finishedAt: now,
          executionLeaseToken: null,
        },
      });
      if (terminalized.count !== 1) return false;
      await tx.computeSession.updateMany({
        where: { id: requireExecutionSessionId(executionForRun) },
        data: {
          status: "IDLE",
          failureReason: reason.slice(0, 240),
          lastHeartbeatAt: now,
        },
      });
      return true;
    });
    if (closure) {
      await finalizeComputeApprovalConversation({
        approvalId: approval.id,
        outcome: "failed",
        failureReason: reason,
      });
    }
  }

  return true;
}

export async function listSessionArtifacts(sessionId: string) {
  const session = await prisma.computeSession.findUnique({
    where: { id: sessionId },
  });

  if (!session) {
    throw new SessionError(404, "compute_session_not_found");
  }

  const artifacts = await prisma.artifact.findMany({
    where: { sessionId },
    orderBy: [{ createdAt: "desc" }],
  });

  return listArtifactsResponseSchema.parse({
    session: serializeSession(session),
    artifacts: artifacts.map((artifact) => serializeArtifact(artifact)),
  });
}

export async function listSessionApprovals(sessionId: string) {
  const session = await prisma.computeSession.findUnique({
    where: { id: sessionId },
  });

  if (!session) {
    throw new SessionError(404, "compute_session_not_found");
  }

  const approvals = await prisma.approvalRequest.findMany({
    where: { sessionId },
    orderBy: [{ requestedAt: "desc" }],
  });

  return listApprovalsResponseSchema.parse({
    session: serializeSession(session),
    approvals: approvals.map((approval) => serializeApprovalRequest(approval)),
  });
}

async function persistGenerationExecutionResponse(
  executionId: string,
  response: ExecuteToolResponse,
) {
  await prisma.toolExecution.updateMany({
    where: {
      id: executionId,
      OR: [{ generationOutboxId: { not: null } }, { id: { startsWith: "py_" } }, { actionIdentity: { not: Prisma.DbNull } }],
    },
    data: {
      responseSnapshot: response as Prisma.InputJsonValue,
    },
  });
}

async function runAllowedExecution(params: {
  context: PolicyExecutionContext;
  input: NormalizedExecutionInput;
  existingExecutionId?: string;
  expectedExecutionLeaseToken?: string;
}) {
  const startedAt = new Date();
  const executionContext = params.context;
  const sourceKind = params.input.isolatedPython ? "derived_python" as const
    : params.input.capability === "browser" && params.input.browserMode === "deterministic" && !params.input.allowMutations ? "anonymous_browser" as const
    : params.input.capability === "mcp" ? "public_mcp" as const : undefined;
  const sourceCapture = sourceKind && executionContext.session.requestedBy === "AUDIENCE" && executionContext.session.generationRunId
    ? await captureAgentExecutionSources({ runId: executionContext.session.generationRunId, kind: sourceKind,
        ...(params.input.bindingId ? { bindingId: params.input.bindingId } : {}), ...(params.input.toolName ? { toolName: params.input.toolName } : {}) }) : undefined;
  const executionDescriptor = describeExecution(executionContext, params.input);
  const requestPayload = buildExecutionRequestPayload(params.input);
  const existingExecutionId = params.existingExecutionId;
  const executionLeaseToken =
    existingExecutionId
      ? params.expectedExecutionLeaseToken
      : createExecutionLeaseToken();
  if (!executionLeaseToken) {
    throw new SessionError(409, "compute_execution_claim_missing");
  }
  const execution = existingExecutionId
    ? await (async () => {
        const claimed = await prisma.toolExecution.updateMany({
          where: {
            id: existingExecutionId,
            status: "RUNNING",
            executionLeaseToken,
          },
          data: {
            capability: mapCapabilityToDb(executionDescriptor.capability),
            subagentId: params.input.subagentId,
            requestedCommand: executionDescriptor.requestedCommand ?? null,
            requestedPath: executionDescriptor.requestedPath ?? null,
            ...(requestPayload ? { requestPayload } : {}),
            workingDirectory: executionDescriptor.workingDirectory ?? null,
            mcpBindingId: params.input.bindingId ?? null,
            policyDecision: mapPolicyDecisionToDb("allow"),
            startedAt,
            finishedAt: null,
            exitCode: null,
            cpuMs: null,
            wallMs: null,
            bytesRead: null,
            bytesWritten: null,
          },
        });
        if (claimed.count !== 1) {
          throw new SessionError(409, "compute_execution_claim_lost");
        }
        return prisma.toolExecution.findUniqueOrThrow({
          where: { id: existingExecutionId },
        });
      })()
      : await prisma.toolExecution.create({
        data: {
          ...(params.input.isolatedPython ? { id: pythonActionId(params.context.session.generationRunId!, params.input.isolatedPython.actionKey), requestPayloadHash: hashRequestPayload(requestPayload) } : {}),
          sessionId: params.context.session.id,
          capability: mapCapabilityToDb(executionDescriptor.capability),
          subagentId: params.input.subagentId,
          status: "RUNNING",
          requestedCommand: executionDescriptor.requestedCommand ?? null,
          requestedPath: executionDescriptor.requestedPath ?? null,
          ...(requestPayload ? { requestPayload } : {}),
          workingDirectory: executionDescriptor.workingDirectory ?? null,
          mcpBindingId: params.input.bindingId ?? null,
          policyDecision: mapPolicyDecisionToDb("allow"),
          startedAt,
          executionLeaseToken,
        },
      });
  let leasedSession: LeasedSessionRecord = executionContext.session;
  let preparationFailure: string | undefined;
  try {
    leasedSession = params.input.isolatedPython ? executionContext.session : await resolveExecutionSessionForCapability({
    capability: params.input.capability,
    session: executionContext.session,
    ensureLeasedSession: () => ensureComputeSessionLease({
      session: executionContext.session,
      networkMode: executionContext.profile.networkMode,
      networkAllowlist: executionContext.profile.networkAllowlist,
      filesystemMode: resolveExecutionFilesystemMode(executionContext),
      recoverMissingBrowserRuntime: sourceKind === "anonymous_browser" && executionContext.session.requestedBy === "AUDIENCE",
    }),
  });
  } catch (error) {
    // No URL/command was dispatched. Continue through the normal fenced
    // finalizer rather than leaving an execution RUNNING after startup fails.
    preparationFailure = `sandbox_preparation_failed:${auditErrorCode(error)}`;
  }

  if (!preparationFailure) {
  await assertLogicalActionDispatch(executionContext.session, actionEffect(params.input), execution.id);
  if (params.input.v2Approval && execution.approvalRequestId) {
    const liveApproval = await prisma.approvalRequest.findUniqueOrThrow({ where: { id: execution.approvalRequestId } });
    if (!isV2Approval(liveApproval) || liveApproval.status !== "APPROVED" || hashRequestPayload(requestPayload) !== liveApproval.requestPayloadHash)
      throw new SessionError(409, "v2_approval_scope_changed");
    await assertV2Approval(liveApproval, execution, liveApproval.resolvedBy ?? undefined);
  }

  await prisma.computeSession.update({
    where: { id: leasedSession.id },
    data: {
      status: "RUNNING",
      startedAt: leasedSession.startedAt ?? startedAt,
      leaseLastUsedAt: startedAt,
      lastHeartbeatAt: startedAt,
      failureReason: null,
    },
  });
  }

  let dispatched = false;
  let beforeV2Dispatch: V2DispatchFence | undefined;
  if (params.input.v2Approval && execution.approvalRequestId) {
    const fence = createV2DispatchFence({
      conversationId: executionContext.session.conversationId, runId: executionContext.session.generationRunId,
      representativeId: executionContext.session.representativeId, executionId: execution.id,
      approvalId: execution.approvalRequestId, executionLeaseToken, requestPayload,
      requestPayloadHash: hashRequestPayload(requestPayload),
      checkPolicy: approval => checkV2ActionPolicy(approval, execution.id, executionContext.session.id, params.input),
    });
    beforeV2Dispatch = async metadata => {
      await fence(metadata);
      dispatched = true;
    };
  }
  const runtimeStartedAt = Date.now();
  const runtimeResult: RuntimeExecutionResult =
    await (async () => {
      if (preparationFailure) return {
        exitCode: 1, wallMs: 0, bytesRead: 0, artifacts: [], failureSummary: preparationFailure,
        browserCapture: undefined, transport: "docker" as const,
        transportOutcome: "confirmed_not_sent" as const, semanticOutcome: "failed" as const,
        remoteUrl: undefined,
      } satisfies RuntimeExecutionResult;
      try {
        return params.input.isolatedPython
          ? await runBrokerPythonExecution({ context: executionContext, request: params.input.isolatedPython, executionId: execution.id, executionLeaseToken,
              beforeV2Dispatch,
              assertCurrentPermission: async () => {
                const current = await evaluateExecutionRequest(executionContext.session.id, toToolExecutionRequest(params.input),
                  execution.approvalRequestId ? { approvedExecutionId: execution.id } : undefined);
                const checked = normalizeExecutionInput(current.input, current.mcpBinding, current.serverVerifiedReadOnlyMcp, current.inlineCodeIntegrityVerified);
                const permission = resolveEffectiveDecision({ context: current.context, input: checked, decision: current.decision });
                if (permission.decision === "deny" || (permission.decision === "ask" && !execution.approvalRequestId)) throw new SessionError(403, "isolated_python_authorization_changed");
                if (permission.decision === "ask" && execution.approvalRequestId) {
                  const approved = await prisma.approvalRequest.findUnique({ where: { id: execution.approvalRequestId } });
                  if (approved && isV2Approval(approved)) await assertV2Approval(approved, execution, approved.resolvedBy ?? undefined);
                  if ((permission.matchedRuleId ?? null) !== approved?.matchedPolicyRuleId) throw new SessionError(403, "isolated_python_approval_scope_changed");
                }
              },
            })
          : params.input.capability === "mcp"
          ? await runMcpExecution({
              context: executionContext,
              leasedSession,
              executionId: execution.id,
              executionLeaseToken,
              input: params.input,
              beforeV2Dispatch,
            })
          : await runContainerExecution({
              context: executionContext,
              leasedSession,
              executionId: execution.id,
              input: params.input,
              beforeV2Dispatch,
            });
      } catch (error) {
        return {
          exitCode: 1,
          wallMs: Math.max(1, Date.now() - runtimeStartedAt),
          bytesRead: 0,
          artifacts: [],
          failureSummary:
            params.input.capability === "mcp"
              ? toMcpExecutionFailureSummary(error)
              : error instanceof Error
                ? error.message
                : "compute_execution_failed",
          browserCapture: undefined,
          transport: params.input.capability === "mcp" ? ("mcp" as const) : ("docker" as const),
          transportOutcome: beforeV2Dispatch
            ? (dispatched ? "outcome_unknown" as const : "confirmed_not_sent" as const)
            : params.input.capability === "mcp"
              ? classifyMcpTransportOutcome(error, "outcome_unknown")
              : ("response_received" as const),
          remoteUrl: undefined,
        } satisfies RuntimeExecutionResult;
      }
    })();

  const finishedAt = new Date();
  const totalArtifactBytes = runtimeResult.artifacts.reduce(
    (sum, artifact) => sum + artifact.sizeBytes,
    0,
  );
  if (executionDescriptor.capability === "browser") {
    await recordBrowserNavigation({
      representativeId: params.context.session.representativeId,
      representativeSlug: params.context.session.representative.slug,
      contactId: params.context.session.contactId ?? null,
      conversationId: params.context.session.conversationId ?? null,
      computeSessionId: leasedSession.id,
      sandboxIdentityId: await resolveSandboxIdentityId(leasedSession),
      sandboxLeaseId: leasedSession.sandboxLeaseId,
      toolExecutionId: execution.id,
      transportKind: runtimeResult.browserCapture?.transportKind ?? "playwright",
      requestedUrl: params.input.url ?? executionDescriptor.requestedCommand ?? "https://invalid.local/",
      finalUrl: runtimeResult.browserCapture?.finalUrl,
      pageTitle: runtimeResult.browserCapture?.title,
      textSnippet: runtimeResult.browserCapture?.textSnippet,
      screenshotArtifactId: runtimeResult.browserCapture?.screenshotArtifactId,
      jsonArtifactId: runtimeResult.browserCapture?.jsonArtifactId,
      errorMessage: runtimeResult.exitCode === 0 ? null : runtimeResult.failureSummary,
      profilePath: runtimeResult.browserCapture?.profilePath ?? null,
      status: runtimeResult.exitCode === 0 ? "succeeded" : "failed",
    });
  }

  const rejectedBeforeSend = beforeV2Dispatch && runtimeResult.transportOutcome === "confirmed_not_sent";
  const computeCostCents = preparationFailure || rejectedBeforeSend || (params.input.isolatedPython && runtimeResult.transportOutcome !== "response_received")
    ? 0 : Math.max(1, Math.ceil(runtimeResult.wallMs / 1000));
  const storageCostCents = totalArtifactBytes > 0 ? Math.max(1, Math.ceil(totalArtifactBytes / 65536)) : 0;
  const billing = await recordExecutionCosts({
    representativeId: params.context.session.representativeId,
    contactId: params.context.session.contactId ?? null,
    conversationId: params.context.session.conversationId ?? null,
    sessionId: leasedSession.id,
    toolExecutionId: execution.id,
    computeCostCents,
    browserCostCents: runtimeResult.browserCostCents ?? 0,
    providerCostCents: runtimeResult.providerCostCents ?? 0,
    mcpCostCents: runtimeResult.mcpCostCents ?? 0,
    storageCostCents,
    capability: executionDescriptor.capability,
    wallMs: rejectedBeforeSend ? 0 : runtimeResult.wallMs,
    artifactBytes: totalArtifactBytes,
    finishedAt,
    expectedExecutionLeaseToken: executionLeaseToken,
  });

  await computeLifecycleHooks.emit({
    kind: "tool_completed",
    scope: {
      representativeId: params.context.session.representativeId,
      representativeSlug: params.context.session.representative.slug,
      contactId: params.context.session.contactId ?? null,
      conversationId: params.context.session.conversationId ?? null,
    },
    sessionId: params.context.session.id,
    executionId: execution.id,
    subagentId: params.input.subagentId,
    capability: executionDescriptor.capability,
    exitCode: runtimeResult.exitCode,
    wallMs: runtimeResult.wallMs,
    artifactCount: runtimeResult.artifacts.length,
    ...(runtimeResult.transport
      ? {
          transport: runtimeResult.transport,
          ...(params.input.bindingId ? { bindingId: params.input.bindingId } : {}),
          ...(runtimeResult.remoteUrl ? { remoteUrl: runtimeResult.remoteUrl } : {}),
        }
      : {}),
  });

  await prisma.eventAudit.create({
      data: {
        representativeId: params.context.session.representativeId,
        contactId: params.context.session.contactId ?? null,
        conversationId: params.context.session.conversationId ?? null,
        type: "BILLING_LEDGER_RECORDED",
        payload: {
          sessionId: leasedSession.id,
          executionId: execution.id,
          subagentId: params.input.subagentId,
          kinds:
            [
              "COMPUTE_MINUTES",
              ...(executionDescriptor.capability === "browser" ? ["BROWSER_MINUTES"] : []),
              ...(runtimeResult.providerCostCents && runtimeResult.providerCostCents > 0
                ? ["MODEL_USAGE"]
                : []),
              ...(runtimeResult.mcpCostCents && runtimeResult.mcpCostCents > 0
                ? ["MCP_CALLS"]
                : []),
              "STORAGE_BYTES",
            ],
          totalCostCents:
            billing.computeCostCents
            + billing.browserCostCents
            + billing.providerCostCents
            + billing.mcpCostCents
            + billing.storageCostCents,
        },
      },
  });

  const [updatedExecution, updatedSession] = await prisma.$transaction(
    async (tx) => {
      const finalized = await tx.toolExecution.updateMany({
        where: {
          id: execution.id,
          status: "RUNNING",
          executionLeaseToken,
        },
        data: {
          status: runtimeResult.canceled ? "CANCELED" as const : runtimeResult.exitCode === 0 ? "SUCCEEDED" as const : "FAILED" as const,
          finishedAt,
          executionLeaseToken: null,
          exitCode: runtimeResult.exitCode,
          wallMs: runtimeResult.wallMs,
          cpuMs: null,
          bytesRead: runtimeResult.bytesRead,
          bytesWritten: totalArtifactBytes,
          ...(preparationFailure || params.input.isolatedPython || params.input.logicalAction || params.input.capability === "mcp" ? {
            transportOutcome: runtimeResult.transportOutcome ?? (params.input.isolatedPython ? "outcome_unknown" : "response_received"),
            semanticOutcome: runtimeResult.semanticOutcome ?? (runtimeResult.transportOutcome === "outcome_unknown"
              || (params.input.capability === "mcp" && actionEffect(params.input) === "write" && runtimeResult.exitCode !== 0 && runtimeResult.transportOutcome !== "confirmed_not_sent")
              ? "unknown" : runtimeResult.exitCode === 0 ? "succeeded" : "failed"),
          } : {}),
        },
      });
      if (finalized.count !== 1) {
        throw new SessionError(409, "compute_execution_claim_lost");
      }
      if (sourceCapture && runtimeResult.exitCode === 0 && !runtimeResult.canceled && runtimeResult.artifacts.length) {
        await persistAgentExecutionSourceReceipt(tx, execution.id, sourceCapture);
      }
      const updatedExecution = await tx.toolExecution.findUniqueOrThrow({
        where: { id: execution.id },
      });
      const updatedSession = await tx.computeSession.update({
      where: { id: leasedSession.id },
      data: {
        status: "IDLE",
        leaseLastUsedAt: finishedAt,
        lastHeartbeatAt: finishedAt,
        failureReason:
          runtimeResult.exitCode === 0
            ? null
            : truncate(runtimeResult.failureSummary ?? "", 240),
      },
      });
      return [updatedExecution, updatedSession] as const;
    },
  );

  const resultExecution = updatedExecution;

  if (runtimeResult.nativeComputerUse) {
    const responseOutcome = resolveExecutionResponseOutcome({
      runtimeExitCode: runtimeResult.exitCode,
      execution: resultExecution,
    });
    const response = nativeComputerUseExecutionResponseSchema.parse({
      outcome: responseOutcome,
      session: serializeSession(updatedSession),
      execution: serializeExecution(resultExecution),
      artifacts: runtimeResult.artifacts.map((artifact) => serializeArtifact(artifact)),
      billing,
      nativeComputerUse: runtimeResult.nativeComputerUse,
    });
    await persistGenerationExecutionResponse(execution.id, response);
    return response;
  }

  const responseOutcome = resolveExecutionResponseOutcome({
    runtimeExitCode: runtimeResult.exitCode,
    execution: resultExecution,
  });
  const response = executeToolResponseSchema.parse({
    outcome: responseOutcome,
    session: serializeSession(updatedSession),
    execution: serializeExecution(resultExecution),
    artifacts: runtimeResult.artifacts.map((artifact) => serializeArtifact(artifact)),
    billing,
  });
  await persistGenerationExecutionResponse(execution.id, response);
  return response;
}

export async function resolveExecutionSessionForCapability(input: {
  capability: CapabilityKind;
  session: LeasedSessionRecord;
  ensureLeasedSession: () => Promise<LeasedSessionRecord>;
}) {
  // MCP transport runs in the broker process and uses the logical Compute
  // session only for audit, artifacts, and billing. Requiring a code/browser
  // sandbox here makes an unrelated provider outage block an MCP call.
  return input.capability === "mcp"
    ? input.session
    : input.ensureLeasedSession();
}

export function resolveExecutionResponseOutcome(input: {
  runtimeExitCode: number;
  execution: {
    status: string;
    semanticOutcome: string | null;
  };
}) {
  return input.runtimeExitCode === 0 ? "completed" as const : "failed" as const;
}

function describeExecution(
  context: PolicyExecutionContext,
  input: NormalizedExecutionInput,
) {
  if (input.isolatedPython) return { capability: "exec" as const, subagentId: input.subagentId,
    requestedCommand: "isolated_python", requestedPath: input.isolatedPython.outputFileName, workingDirectory: "/workspace" };
  if (input.capability === "mcp") {
    return {
      capability: "mcp" as const,
      subagentId: input.subagentId,
      requestedCommand: input.toolName,
      requestedPath: input.bindingSlug ?? input.bindingId,
      workingDirectory: undefined,
    };
  }

  if (input.capability === "browser" && input.browserMode === "native") {
    return {
      capability: "browser" as const,
      subagentId: input.subagentId,
      requestedCommand: input.url ?? input.task,
      requestedPath: undefined,
      workingDirectory: undefined,
    };
  }

  const plan = buildExecutionPlan(context, input);
  return {
    capability: plan.capability,
    subagentId: input.subagentId,
    requestedCommand: plan.requestedCommand,
    requestedPath: plan.requestedPath,
    workingDirectory: plan.workingDirectory,
  };
}

async function runContainerExecution(params: {
  beforeV2Dispatch?: V2DispatchFence | undefined;
  context: PolicyExecutionContext;
  leasedSession: LeasedSessionRecord;
  executionId: string;
  input: NormalizedExecutionInput;
}): Promise<RuntimeExecutionResult> {
  if (params.context.audienceAuthorization && params.context.session.generationRunId) await assertAgentContextForExecution(params.context.session.generationRunId);
  if (params.input.capability === "browser" && params.input.browserMode === "native") {
    return runNativeBrowserExecution(params);
  }

  const executionPlan = buildExecutionPlan(params.context, params.input);
  const runnerResult = await runSandboxAwareExecution({
    leasedSession: params.leasedSession,
    beforeV2Dispatch: params.beforeV2Dispatch,
    command: executionPlan.command,
    maxCommandSeconds:
      executionPlan.capability === "browser"
        ? Math.max(params.context.profile.maxCommandSeconds, computeBrokerConfig.browserMaxCommandSeconds)
        : params.context.profile.maxCommandSeconds,
    filesystemMode: executionPlan.filesystemMode,
    workingDirectory: executionPlan.workingDirectory,
    sessionId: params.context.session.id,
    executionId: params.executionId,
  });

  const artifactResult =
    executionPlan.capability === "browser"
      ? await persistBrowserExecutionArtifacts({
          representativeId: params.context.session.representativeId,
          representativeSlug: params.context.session.representative.slug,
          contactId: params.context.session.contactId ?? null,
          conversationId: params.context.session.conversationId ?? null,
          sessionId: params.context.session.id,
          executionId: params.executionId,
          retentionDays: params.context.profile.artifactRetentionDays,
          stdout: runnerResult.stdout,
          stderr: runnerResult.stderr,
        })
      : {
          artifacts: await persistExecutionArtifacts({
            representativeId: params.context.session.representativeId,
            representativeSlug: params.context.session.representative.slug,
            contactId: params.context.session.contactId ?? null,
            conversationId: params.context.session.conversationId ?? null,
            sessionId: params.context.session.id,
            executionId: params.executionId,
            retentionDays: params.context.profile.artifactRetentionDays,
            stdout: runnerResult.stdout,
            stderr: runnerResult.stderr,
          }),
          browserCapture: undefined,
        };

  if (
    runnerResult.exitCode === 0 &&
    executionPlan.capability === "write" &&
    params.input.path &&
    typeof params.input.content === "string"
  ) {
    artifactResult.artifacts.unshift(
      await persistFileArtifact({
        representativeId: params.context.session.representativeId,
        representativeSlug: params.context.session.representative.slug,
        contactId: params.context.session.contactId ?? null,
        conversationId: params.context.session.conversationId ?? null,
        sessionId: params.context.session.id,
        executionId: params.executionId,
        retentionDays: params.context.profile.artifactRetentionDays,
        path: params.input.path,
        content: params.input.content,
      }),
    );
  }

  return {
    exitCode: runnerResult.exitCode ?? (runnerResult.termination === "command_timeout" ? 124 : 137),
    wallMs: runnerResult.wallMs,
    bytesRead: Buffer.byteLength(runnerResult.stdout, "utf8"),
    artifacts: artifactResult.artifacts,
    failureSummary: runnerResult.stderr || runnerResult.stdout,
    browserCapture: artifactResult.browserCapture,
    transport: "docker" as const,
    remoteUrl: undefined,
    providerCostCents: 0,
    browserCostCents:
      executionPlan.capability === "browser"
        ? Math.max(
            1,
            Math.ceil(
              (runnerResult.wallMs / 60000) * computeBrokerConfig.browserCostCentsPerMinute,
            ),
          )
        : 0,
    mcpCostCents: 0,
  };
}

async function runSandboxAwareExecution(params: {
  beforeV2Dispatch?: V2DispatchFence | undefined;
  leasedSession: LeasedSessionRecord;
  command: string;
  maxCommandSeconds: number;
  filesystemMode: ComputeFilesystemMode;
  workingDirectory?: string | null | undefined;
  sessionId: string;
  executionId: string;
}) {
  const sandboxLease = await loadSandboxLeaseForExecution(params.leasedSession);
  const runnerType = mapRunnerTypeFromDb(params.leasedSession.runnerType);
  if (!sandboxLease) {
    await params.beforeV2Dispatch?.();
    return runRunnerExecution({
      runnerType,
      lease: {
        runnerType,
        leaseId: params.leasedSession.runnerLeaseId ?? params.leasedSession.id,
        containerId: params.leasedSession.containerId,
        containerName: params.leasedSession.containerId,
        sessionRoot: "/delegate-session",
      },
      command: params.command,
      maxCommandSeconds: params.maxCommandSeconds,
      filesystemMode: params.filesystemMode,
      workingDirectory: params.workingDirectory,
      sessionId: params.sessionId,
      executionId: params.executionId,
      maxStdoutBytes: computeBrokerConfig.sandboxOutputLimits.maxStdoutBytes,
      maxStderrBytes: computeBrokerConfig.sandboxOutputLimits.maxStderrBytes,
    });
  }

  const providerKind = mapSandboxProviderFromDb(sandboxLease.provider);
  const provider = await createSandboxProviderForExecution(providerKind);
  await params.beforeV2Dispatch?.();
  return provider.execute({
    runnerType,
    lease: buildSandboxProviderLease({
      leasedSession: params.leasedSession,
      sandboxLease,
      providerKind,
    }),
    command: params.command,
    maxCommandSeconds: params.maxCommandSeconds,
    filesystemMode: params.filesystemMode,
    workingDirectory: params.workingDirectory,
    sessionId: params.sessionId,
    executionId: params.executionId,
    maxStdoutBytes: computeBrokerConfig.sandboxOutputLimits.maxStdoutBytes,
    maxStderrBytes: computeBrokerConfig.sandboxOutputLimits.maxStderrBytes,
  });
}

async function createSandboxProviderForExecution(providerKind: "docker" | "daytona" | "tencent") {
  return createConfiguredProviderRegistry().create(providerKind);
}

function buildSandboxProviderLease(params: {
  leasedSession: LeasedSessionRecord;
  sandboxLease: SandboxLeaseForExecution;
  providerKind: "docker" | "daytona" | "tencent";
}): SandboxProviderLease {
  const runnerType = mapRunnerTypeFromDb(params.leasedSession.runnerType);
  const providerSandboxId =
    params.sandboxLease.providerSandboxId ??
    params.sandboxLease.runnerLeaseId ??
    params.leasedSession.runnerLeaseId ??
    params.sandboxLease.id;

  return {
    id: params.sandboxLease.id,
    provider: params.providerKind,
    runnerType,
    leaseId: params.sandboxLease.runnerLeaseId ?? params.leasedSession.runnerLeaseId ?? providerSandboxId,
    providerSandboxId,
    containerId: params.sandboxLease.containerId ?? params.leasedSession.containerId,
    containerName: params.sandboxLease.containerId ?? params.leasedSession.containerId,
    sessionRoot: params.sandboxLease.sessionRoot ?? "/delegate-session",
  };
}

async function loadSandboxLeaseForExecution(
  leasedSession: LeasedSessionRecord,
): Promise<SandboxLeaseForExecution | null> {
  if (!leasedSession.sandboxLeaseId) {
    return null;
  }

  return prisma.sandboxLease.findUnique({
    where: { id: leasedSession.sandboxLeaseId },
    select: {
      id: true,
      provider: true,
      providerSandboxId: true,
      runnerLeaseId: true,
      containerId: true,
      sessionRoot: true,
      sandboxIdentityId: true,
    },
  });
}

async function resolveSandboxIdentityId(leasedSession: LeasedSessionRecord) {
  const sandboxLease = await loadSandboxLeaseForExecution(leasedSession);
  return sandboxLease?.sandboxIdentityId ?? null;
}

function mapSandboxProviderFromDb(value: string) {
  return value.toLowerCase() as "docker" | "daytona" | "tencent";
}

async function runNativeBrowserExecution(params: {
  context: PolicyExecutionContext;
  leasedSession: LeasedSessionRecord;
  executionId: string;
  input: NormalizedExecutionInput;
}): Promise<RuntimeExecutionResult> {
  const seed = await loadLatestNativeBrowserSeed({
    computeSessionId: params.context.session.id,
    sandboxIdentityId: await resolveSandboxIdentityId(params.leasedSession),
  });
  const nativeResult = await executeNativeComputerUseLoop({
    authorizeContext: async () => {
      await seed.revalidate();
      if (params.context.audienceAuthorization && params.context.session.generationRunId) await assertAgentContextForExecution(params.context.session.generationRunId);
    },
    task: params.input.task ?? "Inspect the retained browser session.",
    maxSteps: params.input.maxSteps,
    allowMutations: params.input.allowMutations,
    currentUrl: seed.currentUrl,
    currentTitle: seed.currentTitle,
    textSnippet: seed.textSnippet,
    screenshotBase64: seed.screenshotBase64,
    screenshotMimeType: seed.screenshotMimeType,
    ...(params.input.nativeProvider ? { provider: params.input.nativeProvider } : {}),
    executeActionBatch: async ({ transportKind, actions, currentUrl }) => {
      await seed.revalidate();
      if (params.context.audienceAuthorization && params.context.session.generationRunId) await assertAgentContextForExecution(params.context.session.generationRunId);
      const runnerResult = await runSandboxAwareExecution({
        leasedSession: params.leasedSession,
        command: buildPlaywrightNativeCommand({
          transportKind,
          playwrightVersion: computeBrokerConfig.browserPlaywrightVersion,
          actions,
          currentUrl,
        }),
        maxCommandSeconds: Math.max(
          params.context.profile.maxCommandSeconds,
          computeBrokerConfig.browserMaxCommandSeconds,
        ),
        filesystemMode: resolveExecutionFilesystemMode(params.context),
        workingDirectory: undefined,
        sessionId: params.context.session.id,
        executionId: params.executionId,
      });

      const payload = parsePlaywrightBrowseArtifactPayload(runnerResult.stdout);
      if (!payload) {
        throw new SessionError(500, "native_browser_capture_invalid");
      }

      return payload;
    },
    executeOpenCodeComputerUse: async (input) => {
      const preflight = evaluateCodeExecutionPreflight(params.context.profile);
      if (!preflight.available) throw new SessionError(409, preflight.reason);
      await seed.revalidate();
      const openCodeResult = await runSandboxAwareExecution({
        leasedSession: params.leasedSession,
        command: buildOpenCodeComputerUseCommand({
          opencodeCommand: input.providerConfig.command ?? "opencode",
          model: input.providerConfig.model,
          playwrightVersion: computeBrokerConfig.browserPlaywrightVersion,
          task: input.task,
          maxSteps: input.maxSteps,
          allowMutations: input.allowMutations,
          currentUrl: input.currentUrl,
          currentTitle: input.currentTitle,
          textSnippet: input.textSnippet,
          screenshotBase64: input.screenshotBase64,
          screenshotMimeType: input.screenshotMimeType,
        }),
        maxCommandSeconds: Math.max(
          params.context.profile.maxCommandSeconds,
          computeBrokerConfig.browserMaxCommandSeconds,
        ),
        filesystemMode: resolveExecutionFilesystemMode(params.context),
        workingDirectory: undefined,
        sessionId: params.context.session.id,
        executionId: params.executionId,
      });

      if (openCodeResult.exitCode !== 0) {
        throw new SessionError(500, "opencode_browser_run_failed");
      }

      const captureResult = await runSandboxAwareExecution({
        leasedSession: params.leasedSession,
        command: buildOpenCodeCaptureCommand(),
        maxCommandSeconds: Math.max(
          params.context.profile.maxCommandSeconds,
          computeBrokerConfig.browserMaxCommandSeconds,
        ),
        filesystemMode: resolveExecutionFilesystemMode(params.context),
        workingDirectory: undefined,
        sessionId: params.context.session.id,
        executionId: `${params.executionId}:capture`,
      });

      if (captureResult.exitCode !== 0) {
        throw new SessionError(500, "opencode_browser_capture_failed");
      }

      const payload = parsePlaywrightBrowseArtifactPayload(captureResult.stdout);
      if (!payload) {
        throw new SessionError(500, "opencode_browser_capture_invalid");
      }

      return {
        capture: payload,
        stdout: [openCodeResult.stdout, captureResult.stdout].filter(Boolean).join("\n"),
        stderr: [openCodeResult.stderr, captureResult.stderr].filter(Boolean).join("\n"),
      };
    },
  });

  const artifacts: Awaited<ReturnType<typeof persistExecutionArtifacts>> = [];
  let browserCapture: BrowserCaptureSummary | undefined;
  await seed.revalidate();
  if (params.context.audienceAuthorization && params.context.session.generationRunId) await assertAgentContextForExecution(params.context.session.generationRunId);
  if (nativeResult.capture) {
    const captureArtifacts = await persistBrowserExecutionArtifacts({
      representativeId: params.context.session.representativeId,
      representativeSlug: params.context.session.representative.slug,
      contactId: params.context.session.contactId ?? null,
      conversationId: params.context.session.conversationId ?? null,
      sessionId: params.context.session.id,
      executionId: params.executionId,
      retentionDays: params.context.profile.artifactRetentionDays,
      stdout: JSON.stringify(nativeResult.capture),
      stderr: "",
    });
    artifacts.push(...captureArtifacts.artifacts);
    browserCapture = {
      ...captureArtifacts.browserCapture,
      transportKind: nativeResult.transportKind,
      nativeFinalText: nativeResult.finalText ?? undefined,
    };
  }

  const traceArtifact = await persistJsonArtifact({
    representativeId: params.context.session.representativeId,
    representativeSlug: params.context.session.representative.slug,
    contactId: params.context.session.contactId ?? null,
    conversationId: params.context.session.conversationId ?? null,
    sessionId: params.context.session.id,
    executionId: params.executionId,
    kind: "TRACE",
    retentionDays: params.context.profile.artifactRetentionDays,
    value: nativeResult.trace,
    summary: `${nativeResult.provider} native browser trace`,
  });
  artifacts.push(traceArtifact);

  browserCapture = {
    ...(browserCapture ?? {
      transportKind: nativeResult.transportKind,
    }),
    traceArtifactId: traceArtifact.id,
    nativeFinalText: nativeResult.finalText ?? undefined,
  };

  const traceBytes = Buffer.byteLength(JSON.stringify(nativeResult.trace), "utf8");

  return {
    exitCode: nativeResult.finalText || nativeResult.capture ? 0 : 1,
    wallMs: nativeResult.wallMs,
    bytesRead: traceBytes,
    artifacts,
    failureSummary: nativeResult.finalText ? undefined : "native_browser_loop_completed_without_final_text",
    browserCapture,
    transport: "docker",
    providerCostCents: nativeResult.usage.providerCostCents,
    browserCostCents: Math.max(
      1,
      Math.ceil((nativeResult.wallMs / 60000) * computeBrokerConfig.browserCostCentsPerMinute),
    ),
    mcpCostCents: 0,
    nativeComputerUse: {
      provider: nativeResult.provider,
      executionMode: "native",
      maxSteps: params.input.maxSteps,
      allowMutations: params.input.allowMutations,
      traceArtifactId: traceArtifact.id,
      finalText: nativeResult.finalText,
    },
  };
}

async function persistBrowserExecutionArtifacts(params: {
  representativeId: string;
  representativeSlug: string;
  contactId?: string | null | undefined;
  conversationId?: string | null | undefined;
  sessionId: string;
  executionId: string;
  retentionDays: number;
  stdout: string;
  stderr: string;
}) {
  const parsed = parsePlaywrightBrowseArtifactPayload(params.stdout);
  if (!parsed) {
    return {
      artifacts: await persistExecutionArtifacts(params),
      browserCapture: undefined,
    };
  }

  const artifacts = [];
  const summary = [parsed.title, parsed.finalUrl].filter(Boolean).join(" · ").slice(0, 240);

  const jsonArtifact = await persistJsonArtifact({
      representativeId: params.representativeId,
      representativeSlug: params.representativeSlug,
      contactId: params.contactId,
      conversationId: params.conversationId,
      sessionId: params.sessionId,
      executionId: params.executionId,
      retentionDays: params.retentionDays,
      value: {
        title: parsed.title,
        finalUrl: parsed.finalUrl,
        textSnippet: parsed.textSnippet,
        contentSnippet: parsed.contentSnippet,
        ...(parsed.httpStatus !== undefined ? { httpStatus: parsed.httpStatus } : {}),
        ...(parsed.observedAt ? { observedAt: parsed.observedAt } : {}),
        links: parsed.links,
      },
      summary,
    });
  artifacts.push(jsonArtifact);

  const screenshotArtifact = await persistScreenshotArtifact({
      representativeId: params.representativeId,
      representativeSlug: params.representativeSlug,
      contactId: params.contactId,
      conversationId: params.conversationId,
      sessionId: params.sessionId,
      executionId: params.executionId,
      retentionDays: params.retentionDays,
      body: Buffer.from(parsed.screenshotBase64, "base64"),
      mimeType: parsed.screenshotMimeType,
      summary,
    });
  artifacts.push(screenshotArtifact);

  if (params.stderr.length > 0) {
    const stderrArtifacts = await persistExecutionArtifacts({
      ...params,
      stdout: "",
      stderr: params.stderr,
    });
    artifacts.push(...stderrArtifacts);
  }

  return {
    artifacts,
    browserCapture: {
      transportKind: parsed.transportKind,
      profilePath: parsed.profilePath,
      title: parsed.title,
      finalUrl: parsed.finalUrl,
      textSnippet: parsed.textSnippet,
      screenshotArtifactId: screenshotArtifact.id,
      jsonArtifactId: jsonArtifact.id,
    },
  };
}

async function runMcpExecution(params: {
  beforeV2Dispatch?: V2DispatchFence | undefined;
  context: PolicyExecutionContext;
  leasedSession: LeasedSessionRecord;
  executionId: string;
  executionLeaseToken: string;
  input: NormalizedExecutionInput;
}): Promise<RuntimeExecutionResult> {
  const binding = await loadRepresentativeMcpBinding({
    representativeId: params.context.session.representativeId,
    bindingId: params.input.bindingId,
    bindingSlug: params.input.bindingSlug,
    runtimeGrants: params.context.runtimeAuthority.mcpBindings,
  });
  const resolved = resolveMcpToolName({
    binding,
    requestedToolName: params.input.toolName,
  });
  const runtimeDefinition = params.context.runtimeAuthority.mcpBindings
    .find((grant) => grant.id === binding.id)
    ?.toolDefinitions?.find(
      (definition) =>
        definition.exactToolName === resolved.toolName
        && definition.bindingRevision === binding.configRevision,
    );
  const startedAt = new Date();
  let healthObservation: RepresentativeMcpBindingHealthObservation | null = null;
  let toolResult: Awaited<ReturnType<typeof callRemoteMcpTool>>;
  let externalCallStarted = false;
  let localDispatchDenied = false;
  try {
    if (params.context.audienceAuthorization && params.context.session.generationRunId) await assertAgentContextForExecution(params.context.session.generationRunId);
    const operation = await pinMcpProviderOperation({ executionId: params.executionId, sessionId: params.context.session.id,
      executionLeaseToken: params.executionLeaseToken, bindingId: binding.id, toolName: resolved.toolName,
      ...(runtimeDefinition ? { toolSchemaHash: runtimeDefinition.toolSchemaHash } : {}), toolArguments: params.input.toolArguments ?? {} });
    if (operation.contract.mode === "keyed" && operation.contract.query) {
      const query = operation.contract.query;
      const queryGrant = params.context.runtimeAuthority.mcpBindings.find(grant => grant.id === binding.id)?.toolDefinitions?.find(definition => definition.exactToolName === query.toolName);
      if ((Array.isArray(binding.allowedToolNames) && binding.allowedToolNames.length && !binding.allowedToolNames.includes(query.toolName)) || queryGrant?.toolSchemaHash.replace(/^sha256:/u, "") !== query.toolSchemaHash) throw new SessionError(409, "mcp_provider_scope_changed");
    }
    toolResult = await callRemoteMcpTool({
      binding: {
        ...binding,
        // An approved Web action has exactly one submission. A keyed
        // provider may still query the original receipt after a lost reply.
        ...(params.beforeV2Dispatch ? { maxRetries: 0 } : {}),
        transportKind: binding.transportKind.toLowerCase() as "streamable_http" | "sse",
      },
      requestedToolName: resolved.toolName,
      toolArguments: params.input.toolArguments,
      retrySafe: params.input.serverVerifiedReadOnlyMcp ?? false,
      providerOperation: operation,
      onBeforeConnect: async () => {
        healthObservation = await beginRepresentativeMcpBindingHealthObservation({
          bindingId: binding.id,
          configRevision: binding.configRevision,
          startedAt: new Date(),
        });
      },
      ...(runtimeDefinition
        ? {
            onToolsListed: async (tools: Array<{
              name: string;
              inputSchema: Record<string, unknown>;
              outputSchema?: Record<string, unknown>;
            }>) => {
              assertLiveMcpToolSchemaPin({
                toolName: resolved.toolName,
                expectedToolSchemaHash: runtimeDefinition.toolSchemaHash,
                tools,
              });
            },
          }
        : {}),
      authorize: async () => {
        try {
          await assertMcpProviderOperationCurrent(operation, params.executionLeaseToken);
          const stored = await prisma.toolExecution.findUniqueOrThrow({ where: { id: params.executionId } });
          const live = await evaluateExecutionRequest(params.context.session.id, toToolExecutionRequest(params.input), stored.approvalRequestId ? { approvedExecutionId: params.executionId } : undefined);
          const permission = resolveEffectiveDecision({ context: live.context, input: normalizeExecutionInput(live.input, live.mcpBinding, live.serverVerifiedReadOnlyMcp, live.inlineCodeIntegrityVerified), decision: live.decision });
          if (permission.decision === "deny" || (permission.decision === "ask" && !stored.approvalRequestId)) throw new SessionError(409, "mcp_provider_scope_changed");
          if (stored.approvalRequestId) {
            const approval = await prisma.approvalRequest.findUnique({ where: { id: stored.approvalRequestId } });
            if (approval && isV2Approval(approval)) await assertV2Approval(approval, stored, approval.resolvedBy ?? undefined);
            if (approval?.status !== "APPROVED" || (permission.decision === "ask" && (permission.matchedRuleId ?? null) !== approval.matchedPolicyRuleId)) throw new SessionError(409, "mcp_provider_scope_changed");
          }
          if (params.context.audienceAuthorization && params.context.session.generationRunId) await assertAgentContextForExecution(params.context.session.generationRunId);
        } catch (error) {
          if (isAgentContextAuthorizationError(error)) throw error;
          throw new SessionError(409, "mcp_provider_scope_changed");
        }
      },
      onBeforeToolCall: async () => {
        if (!externalCallStarted && params.beforeV2Dispatch) {
          try {
            await params.beforeV2Dispatch();
          } catch (error) {
            localDispatchDenied = true;
            throw error;
          }
        }
        externalCallStarted = true;
      },
    });
  } catch (error) {
    if (healthObservation && !localDispatchDenied && !isAgentContextAuthorizationError(error) && !(error instanceof SessionError && error.message.startsWith("mcp_provider_"))) {
      await recordRepresentativeMcpBindingFailure({
        observation: healthObservation,
        failureReason: toMcpHealthFailureCode(error),
      });
    }
    if (error && typeof error === "object") {
      Object.assign(error, {
        delegateMcpTransportOutcome: externalCallStarted
          ? "outcome_unknown"
          : "confirmed_not_sent",
      });
    }
    throw error;
  }
  if (healthObservation) {
    await recordRepresentativeMcpBindingSuccess({
      observation: healthObservation,
    });
  }

  const payload = {
    binding: {
      id: binding.id,
      slug: binding.slug,
      displayName: binding.displayName,
      serverUrl: binding.serverUrl,
      transportKind: binding.transportKind.toLowerCase(),
      toolName: toolResult.toolName,
      allowedToolNames: toolResult.allowedToolNames,
      availableToolNames: toolResult.availableToolNames,
      maxRetries: binding.maxRetries,
      retryBackoffMs: binding.retryBackoffMs,
      attempts: toolResult.attempts,
    },
    arguments: params.input.toolArguments ?? {},
    result: toolResult.result,
    ...(toolResult.providerState ? { recovery: { state: toolResult.providerState, recoveredByQuery: toolResult.recoveredByQuery, queryAttempts: toolResult.queryAttempts } } : {}),
  };
  const artifact = await persistJsonArtifact({
    representativeId: params.context.session.representativeId,
    representativeSlug: params.context.session.representative.slug,
    contactId: params.context.session.contactId ?? null,
    conversationId: params.context.session.conversationId ?? null,
    sessionId: params.leasedSession.id,
    executionId: params.executionId,
    retentionDays: params.context.profile.artifactRetentionDays,
    value: payload,
    summary: toolResult.summary,
  });
  const semanticError = isMcpToolErrorResult(toolResult.result);
  const providerState = toolResult.providerState;
  const semanticOutcome = providerState ? providerState === "succeeded" ? "succeeded" as const
    : providerState === "failed_no_effect" ? "failed" as const : "unknown" as const : undefined;

  return {
    exitCode: semanticError || (semanticOutcome && semanticOutcome !== "succeeded") ? 1 : 0,
    ...(semanticOutcome ? { semanticOutcome } : {}),
    wallMs: Date.now() - startedAt.getTime(),
    bytesRead: Buffer.byteLength(JSON.stringify(payload), "utf8"),
    artifacts: [artifact],
    failureSummary: semanticError ? "external_tool_error_result" : undefined,
    browserCapture: undefined,
    transport: "mcp" as const,
    transportOutcome: "response_received" as const,
    remoteUrl: binding.serverUrl,
    providerCostCents: 0,
    browserCostCents: 0,
    // Approval governance uses the binding's estimated Tokens. Financial
    // accounting remains an independent cent-denominated runtime setting.
    mcpCostCents: computeBrokerConfig.mcpDefaultCostCentsPerCall,
  };
}

export function classifyMcpTransportOutcome(
  error: unknown,
  untaggedOutcome: "confirmed_not_sent" | "outcome_unknown" = "outcome_unknown",
) {
  if (
    error
    && typeof error === "object"
    && "delegateMcpTransportOutcome" in error
  ) {
    return error.delegateMcpTransportOutcome === "confirmed_not_sent"
      ? "confirmed_not_sent" as const
      : "outcome_unknown" as const;
  }
  return untaggedOutcome;
}

async function touchSessionIdle(sessionId: string) {
  return prisma.computeSession.update({
    where: { id: sessionId },
    data: {
      status: "IDLE",
      lastHeartbeatAt: new Date(),
    },
  });
}

async function blockExecution(params: {
  session: {
    id: string;
    representativeId: string;
    contactId: string | null;
    conversationId: string | null;
    subagentId: string | null;
    requestedBy: string;
    status: string;
    leaseStatus: string;
    runnerType: string;
    runnerLeaseId: string | null;
    baseImage: string;
    containerId: string | null;
    createdAt: Date;
    updatedAt: Date;
    leaseAcquiredAt: Date | null;
    leaseLastUsedAt: Date | null;
    leaseReleasedAt: Date | null;
    startedAt: Date | null;
    lastHeartbeatAt: Date | null;
    expiresAt: Date | null;
    endedAt: Date | null;
    failureReason: string | null;
    policyProfileId: string | null;
  };
  capability: CapabilityKind;
  subagentId: ComputeSubagentId;
  requestedCommand: string | undefined;
  requestedPath: string | undefined;
  workingDirectory: string | undefined;
  policyDecision: "deny" | "ask";
  reason: string;
  requestPayload?: string | undefined;
  mcpBindingId?: string | undefined;
  billing?: ExecutionCostSummary;
  existingExecutionId?: string | undefined;
}) {
  const execution = params.existingExecutionId
    ? await prisma.toolExecution.update({
        where: { id: params.existingExecutionId },
        data: {
          status: "BLOCKED",
          requestedCommand: params.requestedCommand ?? null,
          requestedPath: params.requestedPath ?? null,
          ...(params.requestPayload ? { requestPayload: params.requestPayload } : {}),
          workingDirectory: params.workingDirectory ?? null,
          mcpBindingId: params.mcpBindingId ?? null,
          policyDecision: mapPolicyDecisionToDb(params.policyDecision),
        },
      })
    : await prisma.toolExecution.create({
        data: {
          sessionId: params.session.id,
          capability: mapCapabilityToDb(params.capability),
          subagentId: params.subagentId,
          status: "BLOCKED",
          requestedCommand: params.requestedCommand ?? null,
          requestedPath: params.requestedPath ?? null,
          ...(params.requestPayload ? { requestPayload: params.requestPayload } : {}),
          workingDirectory: params.workingDirectory ?? null,
          mcpBindingId: params.mcpBindingId ?? null,
          policyDecision: mapPolicyDecisionToDb(params.policyDecision),
        },
      });

  const session = await touchSessionIdle(params.session.id);

  await prisma.eventAudit.create({
    data: {
      representativeId: params.session.representativeId,
      contactId: params.session.contactId ?? null,
      conversationId: params.session.conversationId ?? null,
      type: "TOOL_EXECUTION_BLOCKED",
      payload: {
        sessionId: params.session.id,
        executionId: execution.id,
        subagentId: params.subagentId,
        decision: params.policyDecision,
        reasonRef: auditReference(params.reason),
      },
    },
  });

  const response = executeToolResponseSchema.parse({
    outcome: "blocked",
    blockReasonCode: /^[a-z0-9_:-]{1,160}$/u.test(params.reason)
      ? params.reason
      : "policy_denied",
    session: serializeSession(session),
    execution: serializeExecution(execution),
    artifacts: [],
    billing: params.billing,
  });
  await persistGenerationExecutionResponse(execution.id, response);
  return response;
}

export function resolveEffectiveDecision(params: Parameters<typeof resolveEffectiveDecisionBase>[0]) {
  const base = resolveEffectiveDecisionBase(params);
  const decision = base.decision === "allow" && params.input.v2Approval === "required"
    ? { decision: "ask" as const, reason: "v2_task_approval_required" } : base;
  return params.input.rejectApprovalWait && decision.decision === "ask"
    ? { decision: "deny" as const, reason: "caller_cannot_resume_approval" }
    : decision;
}

function resolveEffectiveDecisionBase(params: {
  context: PolicyExecutionContext;
  input: NormalizedExecutionInput;
  decision: {
    decision: "allow" | "ask" | "deny";
    reason: string;
    matchedRuleId?: string;
  };
}) {
  if (params.decision.decision === "deny") {
    return params.decision;
  }

  if (requiresGeneralCodeProfile(params.input)) {
    if (params.input.compiledTask && !params.input.inlineCodeIntegrityVerified) {
      return { decision: "deny" as const, reason: "inline_code_integrity_mismatch" };
    }
    const preflight = params.input.isolatedPython ? evaluatePythonExecutionPreflight(params.context.profile) : evaluateCodeExecutionPreflight(params.context.profile);
    if (!preflight.available) return { decision: "deny" as const, reason: preflight.reason };
  }

  if (params.input.capability === "browser" && params.context.profile.networkMode === "no_network") {
    return {
      decision: "deny" as const,
      reason: "browser_requires_network",
    };
  }

  if (params.input.capability === "browser" && params.context.profile.networkMode === "allowlist") {
    return {
      decision: "deny" as const,
      reason: "browser_allowlist_not_supported_yet",
    };
  }

  if (
    params.input.capability === "browser" &&
    params.input.browserMode === "native" &&
    params.input.allowMutations &&
    params.decision.decision === "allow"
  ) {
    return {
      decision: "ask" as const,
      reason: "native_browser_mutation_requires_approval",
    };
  }

  if (
    params.input.capability === "mcp"
    && !params.input.serverVerifiedReadOnlyMcp
    && params.context.profile.networkMode === "no_network"
  ) {
    return {
      decision: "deny" as const,
      reason: "mcp_requires_network",
    };
  }

  if (
    params.input.capability === "mcp"
    && !params.input.serverVerifiedReadOnlyMcp
    && params.context.profile.networkMode === "allowlist"
  ) {
    const allowlist = normalizeNetworkAllowlist(params.context.profile.networkAllowlist);
    if (!allowlist.length) {
      return {
        decision: "deny" as const,
        reason: "network_allowlist_empty",
      };
    }

    const hostname = params.input.url ? extractHostname(params.input.url) : null;
    if (!hostname || !isHostnameAllowed(hostname, allowlist)) {
      return {
        decision: "deny" as const,
        reason: "domain_not_in_network_allowlist",
      };
    }
  }

  if (
    params.input.capability === "write" &&
    params.context.profile.filesystemMode === "read_only_workspace"
  ) {
    return {
      decision: "deny" as const,
      reason: "filesystem_read_only",
    };
  }

  if (
    typeof params.input.estimatedTokens === "number" &&
    params.input.estimatedTokens >
      params.context.runtimeAuthority.compute.autoApproveTokenLimit &&
    params.decision.decision === "allow"
  ) {
    return {
      decision: "ask" as const,
      reason: "auto_approve_token_limit_exceeded",
    };
  }

  if (
    params.input.capability === "mcp" &&
    params.input.approvalRequired &&
    params.decision.decision === "allow"
  ) {
    return {
      decision: "ask" as const,
      reason: "mcp_binding_requires_approval",
    };
  }

  return params.decision;
}

export function normalizeExecutionInput(
  input: ToolExecutionRequest,
  mcpBinding?: {
    id: string;
    slug: string;
    serverUrl: string;
    approvalRequired: boolean;
  } | null,
  serverVerifiedReadOnlyMcp = false,
  inlineCodeIntegrityVerified = false,
): NormalizedExecutionInput {
  return { ...normalizeExecutionInputBase(input, mcpBinding, serverVerifiedReadOnlyMcp, inlineCodeIntegrityVerified),
    ...(input.rejectApprovalWait ? { rejectApprovalWait: true } : {}),
    ...(input.v2Approval ? { v2Approval: input.v2Approval } : {}),
    ...(input.logicalAction ? { logicalAction: input.logicalAction } : {}),
    ...(input.generationWorkLease ? { generationWorkLease: input.generationWorkLease } : {}) };
}

function normalizeExecutionInputBase(
  input: ToolExecutionRequest,
  mcpBinding?: {
    id: string;
    slug: string;
    serverUrl: string;
    approvalRequired: boolean;
  } | null,
  serverVerifiedReadOnlyMcp = false,
  inlineCodeIntegrityVerified = false,
): NormalizedExecutionInput {
  switch (input.capability) {
    case "read": {
      if (!input.path) {
        throw new SessionError(400, "path_required_for_read");
      }
      return {
        capability: "read",
        subagentId: input.subagentId,
        browserMode: input.browserMode,
        command: undefined,
        content: undefined,
        path: input.path,
        domain: undefined,
        url: undefined,
        task: undefined,
        nativeProvider: undefined,
        maxSteps: input.maxSteps,
        allowMutations: input.allowMutations,
        bindingId: undefined,
        bindingSlug: undefined,
        toolName: undefined,
        toolArguments: undefined,
        approvalRequired: false,
        workingDirectory: input.workingDirectory,
        estimatedTokens: input.estimatedTokens,
        hasPaidEntitlement: input.hasPaidEntitlement,
        inlineCodeIntegrityVerified: false,
      };
    }
    case "write": {
      const content = input.content ?? input.command;
      if (!input.path) {
        throw new SessionError(400, "path_required_for_write");
      }
      if (!content) {
        throw new SessionError(400, "content_required_for_write");
      }
      return {
        capability: "write",
        subagentId: input.subagentId,
        browserMode: input.browserMode,
        command: undefined,
        path: input.path,
        content,
        domain: undefined,
        url: undefined,
        task: undefined,
        nativeProvider: undefined,
        maxSteps: input.maxSteps,
        allowMutations: input.allowMutations,
        bindingId: undefined,
        bindingSlug: undefined,
        toolName: undefined,
        toolArguments: undefined,
        approvalRequired: false,
        workingDirectory: input.workingDirectory,
        estimatedTokens: input.estimatedTokens,
        hasPaidEntitlement: input.hasPaidEntitlement,
        inlineCodeIntegrityVerified: false,
      };
    }
    case "browser": {
      const browserMode = input.browserMode ?? "deterministic";
      const url = input.url ?? input.command;
      if (browserMode === "deterministic" && !url) {
        throw new SessionError(400, "url_required_for_browser");
      }
      if (browserMode === "native" && !input.task) {
        throw new SessionError(400, "task_required_for_native_browser");
      }
      const parsed = url ? new URL(url) : null;
      return {
        capability: "browser",
        subagentId: input.subagentId,
        browserMode,
        command: undefined,
        content: undefined,
        path: undefined,
        url: parsed?.toString(),
        domain: parsed?.hostname ?? input.domain,
        task: browserMode === "native" ? input.task : undefined,
        nativeProvider: browserMode === "native" ? input.nativeProvider : undefined,
        maxSteps: browserMode === "native" ? input.maxSteps : 1,
        allowMutations: browserMode === "native" ? input.allowMutations : false,
        bindingId: undefined,
        bindingSlug: undefined,
        toolName: undefined,
        toolArguments: undefined,
        approvalRequired: false,
        workingDirectory: undefined,
        estimatedTokens: input.estimatedTokens,
        hasPaidEntitlement: input.hasPaidEntitlement,
        inlineCodeIntegrityVerified: false,
      };
    }
    case "mcp": {
      if (!mcpBinding && !input.bindingId && !input.bindingSlug) {
        throw new SessionError(400, "mcp_binding_reference_required");
      }

      const bindingId = mcpBinding?.id ?? input.bindingId;
      const bindingSlug = mcpBinding?.slug ?? input.bindingSlug;
      const serverUrl = mcpBinding?.serverUrl;
      const toolName = input.toolName ?? input.command;

      if (!bindingId && !bindingSlug) {
        throw new SessionError(400, "mcp_binding_reference_required");
      }

      return {
        capability: "mcp",
        subagentId: input.subagentId,
        browserMode: input.browserMode,
        command: toolName,
        content: undefined,
        path: bindingSlug,
        domain: input.domain,
        url: serverUrl,
        task: undefined,
        nativeProvider: undefined,
        maxSteps: input.maxSteps,
        allowMutations: input.allowMutations,
        bindingId,
        bindingSlug,
        toolName,
        toolArguments: input.toolArguments,
        approvalRequired: mcpBinding?.approvalRequired ?? true,
        workingDirectory: undefined,
        estimatedTokens: input.estimatedTokens,
        hasPaidEntitlement: input.hasPaidEntitlement,
        inlineCodeIntegrityVerified: false,
        serverVerifiedReadOnlyMcp,
      };
    }
    case "process":
    case "exec":
    default: {
      if (!input.command && !input.isolatedPython) {
        throw new SessionError(400, "command_required_for_exec");
      }
      return {
        capability: input.capability,
        subagentId: input.subagentId,
        browserMode: input.browserMode,
        command: input.command,
        content: undefined,
        path: input.path,
        domain: input.domain,
        url: undefined,
        task: undefined,
        nativeProvider: undefined,
        maxSteps: input.maxSteps,
        allowMutations: input.allowMutations,
        bindingId: undefined,
        bindingSlug: undefined,
        toolName: undefined,
        toolArguments: undefined,
        approvalRequired: false,
        workingDirectory: input.workingDirectory,
        estimatedTokens: input.estimatedTokens,
        hasPaidEntitlement: input.hasPaidEntitlement,
        ...(input.compiledTask ? { compiledTask: input.compiledTask } : {}),
        ...(input.isolatedPython ? { isolatedPython: validatePythonRequest(input.isolatedPython) } : {}),
        ...(input.generationWorkLease ? { generationWorkLease: input.generationWorkLease } : {}),
        inlineCodeIntegrityVerified,
      };
    }
  }
}

async function cancelApprovalWorkflowsTx(
  tx: Prisma.TransactionClient,
  params: {
    approvalId: string;
    resolvedAt: Date;
    outcome: string;
  },
) {
  const workflows = await tx.workflowRun.findMany({
    where: {
      approvalRequestId: params.approvalId,
      status: {
        in: ["QUEUED", "RUNNING"],
      },
    },
    select: {
      id: true,
      engine: true,
      externalWorkflowId: true,
    },
  });

  for (const workflow of workflows) {
    const needsTemporalCancel =
      workflow.engine === "TEMPORAL" && Boolean(workflow.externalWorkflowId);

    await tx.workflowRun.update({
      where: { id: workflow.id },
      data: {
        status: "CANCELED",
        enginePhase: needsTemporalCancel ? "CANCEL_REQUESTED" : "CANCELED",
        nextWakeAt: null,
        completedAt: params.resolvedAt,
        cancelRequestedAt: params.resolvedAt,
        lastObservedAt: params.resolvedAt,
        lastEngineError: null,
        output: {
          outcome: params.outcome,
        },
      },
    });

    if (needsTemporalCancel) {
      await tx.workflowCommandOutbox.create({
        data: {
          workflowRunId: workflow.id,
          commandType: "CANCEL",
          payload: {
            source: params.outcome,
            requestedAt: params.resolvedAt.toISOString(),
          },
        },
      });
    }
  }
}

function reconstructExecutionInput(execution: {
  capability: string;
  subagentId: string | null;
  mcpBindingId: string | null;
  requestedCommand: string | null;
  requestedPath: string | null;
  requestPayload: unknown;
  workingDirectory: string | null;
}) {
  const payload = typeof execution.requestPayload === "string" ? safeParseExecutionPayload(execution.requestPayload) : execution.requestPayload as Record<string, unknown> | null;
  if (payload?.v2Approval) {
    const input = toolExecutionRequestSchema.parse(payload);
    if (input.capability !== mapCapabilityFromDb(execution.capability) || input.subagentId !== execution.subagentId
      || (input.capability === "browser" && input.url !== execution.requestedCommand)
      || (input.capability === "mcp" && input.bindingId !== execution.mcpBindingId)) throw new SessionError(409, "approval_request_payload_changed");
    return normalizeExecutionInput(input);
  }
  const restored = reconstructExecutionInputBase(execution);
  return normalizeExecutionInput(toolExecutionRequestSchema.parse({ ...toToolExecutionRequest(restored), ...(payload?.logicalAction ? { logicalAction: payload.logicalAction } : {}) }));
}

function reconstructExecutionInputBase(execution: {
  capability: string;
  subagentId: string | null;
  mcpBindingId: string | null;
  requestedCommand: string | null;
  requestedPath: string | null;
  requestPayload: unknown;
  workingDirectory: string | null;
}) {
  const capability = mapCapabilityFromDb(execution.capability);
  const subagentId = resolveStoredExecutionSubagentId(execution.subagentId, capability);
  const persistedPayload =
    typeof execution.requestPayload === "string"
      ? safeParseExecutionPayload(execution.requestPayload)
      : execution.requestPayload && typeof execution.requestPayload === "object"
        ? (execution.requestPayload as Record<string, unknown>)
        : null;
  const hasPaidEntitlement = persistedPayload?.hasPaidEntitlement === true;
  const estimatedTokens =
    typeof persistedPayload?.estimatedTokens === "number"
      ? persistedPayload.estimatedTokens
      : typeof persistedPayload?.estimatedCostCents === "number"
        ? persistedPayload.estimatedCostCents * 100
      : undefined;
  const compiledTaskResult = compiledSandboxTaskMetadataSchema.safeParse(
    persistedPayload?.compiledTask,
  );
  const compiledTask = compiledTaskResult.success
    ? compiledTaskResult.data
    : undefined;
  if (persistedPayload?.isolatedPython) {
    if (capability !== "exec") throw new SessionError(409, "isolated_python_route_invalid");
    return normalizeExecutionInput(toolExecutionRequestSchema.parse({ ...persistedPayload, capability, subagentId }));
  }

  if (capability === "read") {
    if (!execution.requestedPath) {
      throw new SessionError(409, "approved_read_missing_path");
    }
    return normalizeExecutionInput({
      capability,
      subagentId,
      path: execution.requestedPath,
      hasPaidEntitlement,
      ...(estimatedTokens !== undefined ? { estimatedTokens } : {}),
      browserMode: "deterministic",
      maxSteps: 1,
      allowMutations: false,
    });
  }

  if (capability === "write") {
    if (!execution.requestedPath || !execution.requestedCommand) {
      throw new SessionError(409, "approved_write_missing_payload");
    }
    return normalizeExecutionInput({
      capability,
      subagentId,
      path: execution.requestedPath,
      content: execution.requestedCommand,
      workingDirectory: execution.workingDirectory ?? undefined,
      hasPaidEntitlement,
      ...(estimatedTokens !== undefined ? { estimatedTokens } : {}),
      browserMode: "deterministic",
      maxSteps: 1,
      allowMutations: false,
    });
  }

  if (capability === "browser") {
    const payload = persistedPayload;
    const browserMode =
      payload?.browserMode === "native" ? "native" : "deterministic";
    const task = typeof payload?.task === "string" ? payload.task : undefined;
    const nativeProvider =
      payload?.nativeProvider === "openai" ||
      payload?.nativeProvider === "anthropic" ||
      payload?.nativeProvider === "opencode"
        ? payload.nativeProvider
        : undefined;
    const maxSteps =
      typeof payload?.maxSteps === "number" && payload.maxSteps > 0
        ? payload.maxSteps
        : undefined;
    const allowMutations = payload?.allowMutations === true;
    if (browserMode === "deterministic" && !execution.requestedCommand) {
      throw new SessionError(409, "approved_browser_missing_url");
    }
    return normalizeExecutionInput({
      capability,
      subagentId,
      command: undefined,
      content: undefined,
      path: undefined,
      url: execution.requestedCommand ?? undefined,
      domain: undefined,
      workingDirectory: undefined,
      ...(estimatedTokens !== undefined ? { estimatedTokens } : {}),
      hasPaidEntitlement,
      browserMode,
      ...(task ? { task } : {}),
      ...(nativeProvider ? { nativeProvider } : {}),
      maxSteps: typeof maxSteps === "number" ? maxSteps : 3,
      allowMutations,
    });
  }

  if (capability === "mcp") {
    const payload = persistedPayload;
    const bindingId =
      typeof payload?.bindingId === "string" ? payload.bindingId : execution.mcpBindingId ?? undefined;
    const bindingSlug = typeof payload?.bindingSlug === "string" ? payload.bindingSlug : undefined;
    const toolName =
      typeof payload?.toolName === "string" ? payload.toolName : execution.requestedCommand ?? undefined;
    const toolArguments =
      payload?.toolArguments && typeof payload.toolArguments === "object"
        ? (payload.toolArguments as Record<string, unknown>)
        : undefined;

    return normalizeExecutionInput({
      capability,
      subagentId,
      bindingId,
      bindingSlug,
      toolName,
      toolArguments,
      hasPaidEntitlement,
      ...(estimatedTokens !== undefined ? { estimatedTokens } : {}),
      browserMode: "deterministic",
      maxSteps: 1,
      allowMutations: false,
    });
  }

  if (!execution.requestedCommand) {
    throw new SessionError(409, "approved_execution_missing_command");
  }

  return normalizeExecutionInput({
    capability,
    subagentId,
    command: execution.requestedCommand,
    content: undefined,
    ...(execution.requestedPath ? { path: execution.requestedPath } : {}),
    domain: undefined,
    url: undefined,
    ...(execution.workingDirectory ? { workingDirectory: execution.workingDirectory } : {}),
    ...(compiledTask ? { compiledTask } : {}),
    ...(estimatedTokens !== undefined ? { estimatedTokens } : {}),
    hasPaidEntitlement,
    browserMode: "deterministic",
    maxSteps: 1,
    allowMutations: false,
  });
}

function toToolExecutionRequest(input: NormalizedExecutionInput): ToolExecutionRequest {
  return {
    ...(input.rejectApprovalWait ? { rejectApprovalWait: true } : {}),
    ...(input.v2Approval ? { v2Approval: input.v2Approval } : {}),
    capability: input.capability,
    subagentId: input.subagentId,
    ...(input.command ? { command: input.command } : {}),
    ...(input.content !== undefined ? { content: input.content } : {}),
    ...(input.path ? { path: input.path } : {}),
    ...(input.domain ? { domain: input.domain } : {}),
    ...(input.url ? { url: input.url } : {}),
    ...(input.bindingId ? { bindingId: input.bindingId } : {}),
    ...(input.bindingSlug ? { bindingSlug: input.bindingSlug } : {}),
    ...(input.toolName ? { toolName: input.toolName } : {}),
    ...(input.toolArguments ? { toolArguments: input.toolArguments } : {}),
    ...(input.workingDirectory ? { workingDirectory: input.workingDirectory } : {}),
    ...(input.compiledTask ? { compiledTask: input.compiledTask } : {}),
    ...(input.isolatedPython ? { isolatedPython: input.isolatedPython } : {}),
    ...(input.generationWorkLease ? { generationWorkLease: input.generationWorkLease } : {}),
    ...(input.logicalAction ? { logicalAction: input.logicalAction } : {}),
    ...(typeof input.estimatedTokens === "number"
      ? { estimatedTokens: input.estimatedTokens }
      : {}),
    hasPaidEntitlement: input.hasPaidEntitlement,
    browserMode: input.browserMode,
    ...(input.task ? { task: input.task } : {}),
    ...(input.nativeProvider ? { nativeProvider: input.nativeProvider } : {}),
    maxSteps: input.maxSteps,
    allowMutations: input.allowMutations,
  };
}

function resolveStoredExecutionSubagentId(
  rawSubagentId: string | null,
  capability: CapabilityKind,
): ComputeSubagentId {
  if (rawSubagentId === "compute-agent" || rawSubagentId === "browser-agent") {
    return rawSubagentId;
  }

  return resolveComputeSubagentIdForCapability(capability);
}

function safeParseExecutionPayload(value: string) {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function buildExecutionPlan(
  context: PolicyExecutionContext,
  input: NormalizedExecutionInput,
): ExecutionPlan {
  switch (input.capability) {
    case "read":
      return {
        capability: "read",
        requestedCommand: input.path,
        requestedPath: input.path,
        workingDirectory: input.workingDirectory,
        runnerImage: context.session.baseImage,
        command: buildReadCommand(input.path!),
        networkMode: context.profile.networkMode,
        filesystemMode: resolveExecutionFilesystemMode(context),
      };
    case "write":
      return {
        capability: "write",
        requestedCommand: input.content,
        requestedPath: input.path,
        workingDirectory: input.workingDirectory,
        runnerImage: context.session.baseImage,
        command: buildWriteCommand(input.path!, input.content!),
        networkMode: context.profile.networkMode,
        filesystemMode: resolveExecutionFilesystemMode(context),
      };
    case "browser":
      return {
        capability: "browser",
        requestedCommand: input.url,
        requestedPath: undefined,
        workingDirectory: undefined,
        runnerImage: computeBrokerConfig.browserImage,
        command: buildPlaywrightBrowseCommand({
          url: input.url!,
          playwrightVersion: computeBrokerConfig.browserPlaywrightVersion,
          anonymous: context.session.requestedBy === "AUDIENCE",
        }),
        networkMode: context.profile.networkMode,
        filesystemMode: resolveExecutionFilesystemMode(context),
      };
    case "mcp":
      throw new SessionError(500, "mcp_execution_plan_not_supported");
    case "process":
      return {
        capability: "process",
        requestedCommand: input.command,
        requestedPath: input.path,
        workingDirectory: input.workingDirectory,
        runnerImage: context.session.baseImage,
        command: input.command!,
        networkMode: context.profile.networkMode,
        filesystemMode: resolveExecutionFilesystemMode(context),
      };
    case "exec":
    default:
      return {
        capability: "exec",
        requestedCommand: input.command,
        requestedPath: input.path,
        workingDirectory: input.workingDirectory,
        runnerImage: context.session.baseImage,
        command: input.command!,
        networkMode: context.profile.networkMode,
        filesystemMode: resolveExecutionFilesystemMode(context),
      };
  }
}

export function resolveExecutionFilesystemMode(
  context: Pick<PolicyExecutionContext, "profile">,
): ComputeFilesystemMode {
  return context.profile.filesystemMode;
}

function getPersistedCommand(input: NormalizedExecutionInput) {
  switch (input.capability) {
    case "write":
      return input.content;
    case "browser":
      return input.browserMode === "native" ? input.url ?? input.task : input.url;
    case "mcp":
      return input.toolName;
    case "read":
      return input.path;
    case "process":
    case "exec":
    default:
      return input.command;
  }
}

function buildExecutionRequestPayload(input: NormalizedExecutionInput) {
  return JSON.stringify(toToolExecutionRequest(input));
}

function normalizePersistedRequestPayload(value: unknown) {
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

function hashRequestPayload(value: string) {
  const payload = safeParseExecutionPayload(value);
  if (payload?.logicalAction) {
    delete payload.generationWorkLease;
    return logicalPayloadHash(payload);
  }
  if (payload?.isolatedPython) {
    // Worker lease is execution ownership, not the approved business action.
    // Reclaiming delivery work must neither invalidate nor recreate that action.
    delete payload.generationWorkLease;
    value = JSON.stringify(payload);
  }
  return createHash("sha256").update(value).digest("hex");
}

function requireExecutionSessionId(execution: { sessionId: string | null }) {
  if (!execution.sessionId) {
    throw new SessionError(409, "compute_execution_session_missing");
  }
  return execution.sessionId;
}

function createExecutionLeaseToken() {
  return randomBytes(24).toString("hex");
}

function buildRiskSummary(reason: string): string {
  switch (reason) {
    case "human_approval_required":
      return "This request matched a rule that requires explicit owner approval.";
    case "mcp_binding_requires_approval":
      return "This MCP binding is configured to require owner approval before any remote tool call.";
    case "tokens_above_rule_limit":
    case "auto_approve_token_limit_exceeded":
    case "cost_above_rule_limit":
    case "auto_approve_budget_exceeded":
      return "The estimated token usage is above the current automatic-execution limit.";
    case "paid_plan_required":
      return "This request requires a paid entitlement before execution.";
    case "complex_shell_command":
      return "The command uses shell control operators and must be reviewed before execution.";
    case "browser_requires_network":
      return "Browser automation requires a network-enabled policy profile.";
    case "native_browser_mutation_requires_approval":
      return "Native browser runs that may click, type, or submit data must be explicitly approved before execution.";
    case "mcp_requires_network":
      return "Remote MCP tools require a network-enabled policy profile.";
    case "filesystem_read_only":
      return "This representative is currently running with a read-only filesystem policy.";
    default:
      return `Policy requested review before execution (${reason}).`;
  }
}

function summarizeAction(input: NormalizedExecutionInput) {
  if (input.isolatedPython) return `Run offline Python with ${input.isolatedPython.inputs.length} fixed input files${input.isolatedPython.outputFileName ? ` and deliver ${input.isolatedPython.outputFileName}` : ""}.`;
  switch (input.capability) {
    case "read":
      return `Read "${truncate(input.path ?? "", 120)}".`;
    case "write":
      return `Write to "${truncate(input.path ?? "", 120)}".`;
    case "browser":
      return input.browserMode === "native"
        ? `Run native browser task "${truncate(input.task ?? "", 120)}"${input.nativeProvider ? ` via ${input.nativeProvider}` : ""}.`
        : `Browse "${truncate(input.url ?? "", 120)}" in the isolated Playwright lane.`;
    case "mcp":
      return `Call MCP tool "${truncate(input.toolName ?? "", 120)}" via "${truncate(input.bindingSlug ?? input.bindingId ?? "", 120)}".`;
    case "process":
      return `Run process "${truncate(input.command ?? "", 120)}"${input.workingDirectory ? ` in ${input.workingDirectory}` : ""}.`;
    case "exec":
    default:
      if (input.inlineCodeIntegrityVerified) {
        return "Run agent-submitted code with verified integrity; integrity does not classify its effects.";
      }
      return `Run "${truncate(input.command ?? "", 120)}"${input.workingDirectory ? ` in ${input.workingDirectory}` : ""}.`;
  }
}

function buildReadCommand(rawPath: string) {
  const target = shellQuote(normalizeContainerPath(rawPath));
  return [
    `target=${target}`,
    'if [ -d "$target" ]; then',
    '  ls -la "$target";',
    'elif [ -f "$target" ]; then',
    '  sed -n "1,200p" "$target";',
    "else",
    '  echo "Path not found: $target" >&2;',
    "  exit 2;",
    "fi",
  ].join("\n");
}

function buildWriteCommand(rawPath: string, content: string) {
  const target = normalizeContainerPath(rawPath);
  const delimiter = resolveHeredocDelimiter(content);
  return [
    `mkdir -p ${shellQuote(pathPosix.dirname(target))}`,
    `cat <<'${delimiter}' > ${shellQuote(target)}`,
    content,
    delimiter,
  ].join("\n");
}

function resolveHeredocDelimiter(content: string) {
  let delimiter = "DELEGATE_CONTENT";
  while (content.includes(delimiter)) {
    delimiter = `${delimiter}_${Math.random().toString(16).slice(2, 8)}`;
  }
  return delimiter;
}

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

function truncate(value: string, maxLength: number) {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}...` : value;
}
