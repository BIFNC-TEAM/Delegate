import { ownerEventFilter } from "./workbench-inbox-visibility";
import { readClosedV2TaskResult } from "./v2-task-results";
import { closeV2Episode, currentV2Delivery, stopV2Run, v2Binding, v2UnsentResult } from "./v2-approval-control";
import { containsToolProtocol, containsToolProtocolPrefix, TOOL_PROTOCOL_FAILURE_TEXT } from "@delegate/model-runtime/tool-protocol";
import { applyReleasedAccess, readAccessDraft } from "./representative-setup";
import { commitKnowledgeAnswer } from "./knowledge-completion";
import { verificationFailed } from "./skill-publication-bindings";
import { generationEvent, generationRequests, matchesEnqueueRecord, matchesReplacementSource, pinForGeneration, versionMapping } from "./workspace/generation";
import type { FrozenPatch } from "./workspace/patch-content";
import { InvalidWorkspacePin, readExecution } from "./workspace/history";
import { stripPublicSkillSelectionPrefix } from "./public-skill-selection";
export { withSkillSelectionRefresh } from "./skill-publication";
import { withSkillSelectionRefresh, authorizedSkillSelection, refreshSkillPublication, refreshPinnedSkillPublication, validateSkillPublication, checkPublicationCapacity } from "./skill-publication";
import { PublicationReviewError, checkPublicationTarget, reviewRequest, commitRequest, knowledgeContentIds, lockPublication, publicationTransaction, priorPublication, publicationPlan, writeReview, verifyReview, recordPublication, supportsPublicationPolicy } from "./workspace/publication";
import { createPublishedInstructions } from "./workspace/activation";
import { lockEditor, WorkspaceEditorError } from "./workspace/editor";
import { indexClawHubPins } from "./clawhub-runtime-release";
import { clawHubSkillMatchingRules, parseClawHubSkillSelection } from "./clawhub-skill-adapter";
import { lockKnowledgeBindings, refreshKnowledgeBindings } from "./knowledge-library";
import { originalChecksum, switchOriginalGrants } from "./workbench-original-pins";
import { countFreeRepliesInFlight } from "./free-replies-in-flight";
import type { listWorkbenchOriginals } from "./workbench-originals";
import { hasOwnerOrganizationPermission, ownerPermissionSelect } from "./owner-access";
import { currentWorkbenchRetrieval, ownerVersionTrigger, publishedVersionSyncAllowed } from "./workbench-retrieval";
import { serviceRequestBusinessText } from "@delegate/domain/service-request-content";
import { boundaryPresets } from "@delegate/domain/representative-knowledge-settings";
import { readRequestOptions, type RequestOption } from "./conversation-service-request-contract";
import { InboxActionError, requireDeliveredInboxReply, recordCommercialLead, feedbackFields, feedbackRecord, visibilityFields, readableMessage } from "./workbench-inbox-actions";
import { defaultKnowledgeSettings, knowledgeSettingsSchema, type KnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import { readRequestInteraction, requestInteractionDisplayText } from "./conversation-service-request-contract";
import { lockNotificationRequest, notificationKind } from "./service-request-notification-guard";
import { clarificationRetryRunKey, readClarificationRetryBinding, type ClarificationRetryBinding } from "./clarification-retry-run";
import { readPublicSuggestedActions, type PublicSuggestedAction, readPublicAgentProgress, readPublicAnswerSources, readPublicExecution, type PublicExecutionCall, type PublicAnswerSource, type PublicAgentStage } from "./public-agent-presentation";
import { createHash, randomUUID } from "node:crypto";
import { acquireRepresentativeKnowledgePackLock } from "./knowledge-pack-lock";
import { getOwnerRepresentativeBillingCatalog } from "./owner-billing-products";
import { publicationPricingIssue, readPublicationPricing, workbenchGroupActivation, prepareWorkbenchPublication, syncWorkbenchPublishedLinks, workbenchPublicationRestriction, WorkbenchPublicationConflict } from "./workbench-publication";

import {
  normalizeRepresentativeHandoffPrompt,
  readAgentBehavior,
} from "@delegate/domain";

import { revalidateAgentContextDeliveryInTransaction } from "./agent-context-authorization";
import { citationBodyHash, persistCitationRangesInTransaction, type PersistedCitationRangeInput } from "./citation-persistence";
import { publicCitationRangeProjection, projectPublicCitationRanges } from "./public-citation-sources";
import { publishedAssetVisibilities } from "./workspace/public-knowledge";
import { privateChannelSourceVerificationUnavailableStatement, renderNumberedPrivateChannelCitationsInTransaction } from "./private-channel-answer-source";
import {
  ChannelDesiredState,
  ChannelHealthStatus,
  ChannelSourceProvider,
  ChannelTransport,
  ConversationAssignmentStatus,
  ConversationEpisodeStatus,
  ConversationParticipantKind,
  EventType,
  GenerationRunStatus,
  HandoffStatus,
  KnowledgeAssetReviewStatus,
  KnowledgeAssetStatus,
  LeadStatus,
  MessageContentType,
  MessageDeliveryAttemptPhase,
  MessageDeliveryAttemptStatus,
  MessageDeliveryStatus,
  MessageSenderType,
  Prisma,
  ReliableEventStatus,
  RepresentativeAccessMode,
  RepresentativeChannelKind,
  RepresentativeLifecycleState,
  WorkspaceSkillInstallStatus,
  WorkspaceSkillReleaseStatus,
  WorkspaceSkillReviewStatus,
  type Message,
} from "@prisma/client";
import {
  AgentContextAuthorizationError,
  AgentContextTemporaryError,
  assertConversationEpisodeTransition,
  buildMessageRetentionExpiry,
  buildRedactionPurgeAt,
  publicKnowledgeIncompleteMessage,
  readStructuredCollectorState,
  resolveInboundEpisodeAction,
  resolveMessageEditAction,
  type ConversationEpisodeState,
  type ConversationTurnTrace,
  type GenerationRunState,
} from "@delegate/runtime";

import {
  InsufficientAgentUsageCreditsError,
  releaseConversationWalletUsage,
  reserveConversationWalletUsage,
  settleConversationWalletUsage,
  transferAgentUsageEntitlementReservation,
  type AgentUsageChargeSnapshot,
  type UsageChargeClient,
} from "./agent-wallet-usage-charge";
import { markPiApprovalContinuationPending } from "./pi-approval-continuation";
import { prisma } from "./prisma";
import { isPrismaWriteConflict, POSTGRES_LOCK_NOT_AVAILABLE, runWithPrismaWriteConflictRetry } from "./prisma-write-conflict-retry";
import { isWorkspaceSkillReleaseRuntimeTrusted } from "./workspace-skills";
import {
  ChannelUnavailableError,
  resolveChannelAvailability,
  resolveMatrixDeliveryEndpointAvailability,
  resolveTelegramDeliveryEndpointAvailability,
} from "./channel-availability";
import {
  consumeIdentityBindingChallenge,
  hasActiveMatrixAudienceConnectionProof,
  privateChannelIdentityProviders,
} from "./audience-identity-binding";
import { resolveDeterministicContactMemorySharingCommand } from "./contact-memory-sharing";
import { resolveAndLockIngressIdentityProvenance } from "./contact-memory-source-evidence";
import {
  provisionMatrixDirectConversation,
  resolveMatrixApplicationServiceConnectionId,
} from "./matrix-provisioning";
import {
  matrixServerNameFromUserId,
} from "./matrix-identifiers";
import {
  enqueueInboundMessageMemoryExtraction,
  invalidateMemoryExtractionForSourceMessage,
  isDeterministicContactMemoryDeleteCommand,
} from "./memory-extraction";
import {
  requestAutomaticContactChannelMemoryDeletionInTransaction,
} from "./memory-governance";
import {
  activateCurrentMemoryChannelDisclosureAfterMessage,
  matrixProviderArrivalFenceMatches,
  matrixProviderArrivalFencePayloadKey,
  readMatrixProviderArrivalFence,
  type MatrixProviderArrivalFence,
} from "./memory-disclosure";
import {
  cancelMemoryUseRunInTransaction,
  failMemoryUseRunInTransaction,
  finalizeMemoryUseGenerationInTransaction,
  MemoryUseExecutionError,
  revalidateMemoryUseDeliverySourcesInTransaction,
  webPublicKnowledgeDeliveryProofSchema,
} from "./memory-use-execution";
import {
  lockMatrixRoomSecurityState,
  withActiveMatrixRepresentativeChannelFence,
} from "./matrix-room-security";
import {
  consumeConversationEntitlementByGenerationRunId,
  consumeConversationEntitlement,
  releaseConversationEntitlement,
  releaseConversationEntitlementByGenerationRunId,
  resolveServiceEntitlementAudienceIdentityId,
  transferConversationEntitlementByGenerationRunId,
  type ConversationEntitlementReservation,
  type ServiceEntitlementClient,
} from "./service-entitlements";
import {
  acceptConversationHandoffInTransaction,
  createOrReuseHandoffRequestInTransaction,
  resolveHandoffRequestInTransaction,
} from "./handoff-entitlements";
import { readArtifactObject } from "./artifact-store";
import { buildWebConversationThreadId } from "./web-audience";
import { enforcePublicChatPrincipalAdmission } from "./public-chat-rate-limit";

export {
  processNextMemoryExtractionWork,
  processMemoryExtractionRun,
  type MemoryCandidateClassification,
  type MemoryExtractionWorkResult,
} from "./memory-extraction";

export type GenerationWalletReservation = {
  usageChargeId: string;
  tokenAmount: number;
};

export type GenerationModelRuntimeState =
  | "ready"
  | "disabled"
  | "missing_credentials"
  | "unsupported_provider"
  | "invalid_subagent_route";

export type GenerationRuntimeOutcome =
  | {
      mode: "model";
      verifiedToolEvidence?: boolean;
    }
  | {
      mode: "fallback";
      fallbackStrategy: "grounded_knowledge" | "deterministic_preview";
      modelRuntimeState: GenerationModelRuntimeState;
      fallbackReason:
        | "model_unavailable"
        | "provider_failed"
        | "policy_fallback";
    };

export type GenerationAgentTrace = {
  citationStatus?: "valid" | "not_cited" | "invalid";
  citationDiagnostics?: Record<string, unknown>;
  calls?: Array<Record<string, unknown>>;
  sources?: Array<{ id: string; channel: string }>;
  v2Task?: import("./agent-v2-session").V2TaskRecord;
  runtime: string;
  traceId: string;
  status: string;
  firstModelEventMs?: number;
  firstTextMs?: number;
  totalDurationMs: number;
  modelCalls: number;
  toolCalls: number;
  events: Array<Record<string, unknown>>;
  spans: Array<Record<string, unknown>>;
};

export type PublicWebAnswerSourceDisclosure =
  | "general_model"
  | "authorized_knowledge_or_memory"
  | "unverified_tool_fallback"
  | "same_conversation";

/**
 * Classify the visitor-facing source disclosure from authoritative generation
 * facts. Search hits and prompt injection are not proof that the answer relied
 * on a source; only an authoritative output citation suppresses the general
 * model disclosure.
 */
export function resolvePublicWebAnswerSourceDisclosure(input: {
  modelGenerated: boolean;
  hasAuthorizedCitation: boolean;
  hasVerifiedToolEvidence?: boolean;
  sameConversationRecall?: boolean;
  unverifiedToolFallback?: boolean;
}): PublicWebAnswerSourceDisclosure | null {
  if (input.sameConversationRecall) return "same_conversation";
  if (input.unverifiedToolFallback) return "unverified_tool_fallback";
  if (input.hasAuthorizedCitation) return "authorized_knowledge_or_memory";
  if (
    !input.modelGenerated
    || input.hasVerifiedToolEvidence
  ) {
    return null;
  }
  return "general_model";
}

function mergeGenerationRuntimeOutcome(
  snapshot: Prisma.JsonValue | null,
  outcome: GenerationRuntimeOutcome,
): Prisma.InputJsonObject {
  const current =
    snapshot
    && typeof snapshot === "object"
    && !Array.isArray(snapshot)
      ? snapshot as Prisma.JsonObject
      : {};
  const runtimeOutcome: Prisma.InputJsonObject =
    outcome.mode === "model"
      ? {
          version: 1,
          mode: "model",
          ...(outcome.verifiedToolEvidence
            ? { verifiedToolEvidence: true }
            : {}),
        }
      : {
          version: 1,
          mode: "fallback",
          fallbackStrategy: outcome.fallbackStrategy,
          modelRuntimeState: outcome.modelRuntimeState,
          fallbackReason: outcome.fallbackReason,
        };
  return {
    ...current,
    runtimeOutcome,
  };
}

export function mergeGenerationCompletionContext(
  snapshot: Prisma.JsonValue | null,
  input: {
    runtimeOutcome?: GenerationRuntimeOutcome;
    agentTrace?: GenerationAgentTrace;
    platformSystemRevisions?: string[];
    turnTrace?: ConversationTurnTrace;
    deliveryBillingPending?: boolean;
  },
): Prisma.InputJsonObject {
  const revisions = input.platformSystemRevisions;
  if (revisions !== undefined && (!Array.isArray(revisions)
    || revisions.some(value => typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)))) {
    throw new Error("invalid_platform_system_revision");
  }
  const withRuntime = input.runtimeOutcome
    ? mergeGenerationRuntimeOutcome(snapshot, input.runtimeOutcome)
    : snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)
      ? { ...(snapshot as Prisma.JsonObject) }
      : {};
  return {
    ...withRuntime,
    ...(revisions ? { platformSystemRevisions: revisions } : {}),
    ...(input.agentTrace
      ? { agentTrace: input.agentTrace as unknown as Prisma.InputJsonObject }
      : {}),
    ...(input.turnTrace
      ? { turnTrace: input.turnTrace as unknown as Prisma.InputJsonObject }
      : {}),
    ...(input.deliveryBillingPending
      ? {
          deliveryBilling: {
            version: 1,
            status: "pending",
          },
        }
      : {}),
  };
}

export type GenerationTurnExecutionStage =
  | "planning"
  | "authorizing"
  | "generating"
  | "validating"
  | "saving"
  | "delivering";

function mergeGenerationTurnExecutionProgress(
  snapshot: Prisma.JsonValue | null,
  input: {
    stage: GenerationTurnExecutionStage;
    part?: number;
    maxParts?: number;
    updatedAt: Date;
  },
): Prisma.InputJsonObject {
  const current =
    snapshot
    && typeof snapshot === "object"
    && !Array.isArray(snapshot)
      ? snapshot as Prisma.JsonObject
      : {};
  return {
    ...current,
    turnExecutionProgress: {
      version: 1,
      stage: input.stage,
      updatedAt: input.updatedAt.toISOString(),
      ...(typeof input.part === "number" ? { part: input.part } : {}),
      ...(typeof input.maxParts === "number"
        ? { maxParts: input.maxParts }
        : {}),
    },
  };
}

function hasPendingGenerationDeliveryBilling(
  snapshot: Prisma.JsonValue | null,
) {
  if (!isJsonRecord(snapshot)) return false;
  const value = snapshot["deliveryBilling"];
  return isJsonRecord(value)
    && value["version"] === 1
    && value["status"] === "pending";
}

function markGenerationDeliveryBillingFinalized(
  snapshot: Prisma.JsonValue | null,
  now: Date,
): Prisma.InputJsonObject {
  const current = isJsonRecord(snapshot) ? snapshot : {};
  return {
    ...current,
    deliveryBilling: {
      version: 1,
      status: "settled",
      finalizedAt: now.toISOString(),
    },
  } as Prisma.InputJsonObject;
}

function markGenerationDeliveryBillingReleased(
  snapshot: Prisma.JsonValue | null,
  now: Date,
  reason: string,
): Prisma.InputJsonObject {
  const current = isJsonRecord(snapshot) ? snapshot : {};
  return {
    ...current,
    deliveryBilling: {
      version: 1,
      status: "released",
      finalizedAt: now.toISOString(),
      reason,
    },
  } as Prisma.InputJsonObject;
}

export async function releasePendingGenerationDeliveryBillingInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    generationRunId: string;
    reason: string;
    releasedAt: Date;
    canceled?: boolean;
  },
) {
  const run = await tx.generationRun.findUnique({
    where: { id: input.generationRunId },
    select: {
      id: true,
      contextSnapshot: true,
      runtimePolicySnapshot: true,
    },
  });
  if (
    !run
    || !hasPendingGenerationDeliveryBilling(run.contextSnapshot)
  ) {
    return false;
  }
  await releaseConversationEntitlementByGenerationRunId(
    {
      generationRunId: run.id,
      reason: input.reason,
    },
    tx as unknown as ServiceEntitlementClient,
  );
  const walletReservation = readGenerationWalletReservation(
    run.runtimePolicySnapshot,
  );
  let releasedWalletSnapshot: Prisma.InputJsonObject | null = null;
  if (walletReservation) {
    await releaseConversationWalletUsage(
      {
        usageChargeId: walletReservation.usageChargeId,
        expectedGenerationRunId: run.id,
        failed: !input.canceled,
        reason: input.reason,
        idempotencyKey: `generation:${run.id}:release`,
      },
      tx as unknown as UsageChargeClient,
    );
    releasedWalletSnapshot = markGenerationWalletReleased(
      run.runtimePolicySnapshot,
      input.releasedAt,
    );
  }
  await tx.generationRun.update({
    where: { id: run.id },
    data: {
      contextSnapshot: markGenerationDeliveryBillingReleased(
        run.contextSnapshot,
        input.releasedAt,
        input.reason,
      ),
      ...(releasedWalletSnapshot
        ? { runtimePolicySnapshot: releasedWalletSnapshot }
        : {}),
    },
  });
  return true;
}

async function settlePendingGenerationDeliveryBillingInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    generationRunId: string;
    deliveredAt: Date;
  },
) {
  const run = await tx.generationRun.findUnique({
    where: { id: input.generationRunId },
    select: {
      id: true,
      conversationId: true,
      contextSnapshot: true,
      runtimePolicySnapshot: true,
      provider: true,
      costCents: true,
    },
  });
  if (
    !run
    || !hasPendingGenerationDeliveryBilling(run.contextSnapshot)
  ) {
    return false;
  }
  const consumedEntitlement =
    await consumeConversationEntitlementByGenerationRunId(
      { generationRunId: run.id },
      tx as unknown as ServiceEntitlementClient,
    );
  const walletReservation = readGenerationWalletReservation(
    run.runtimePolicySnapshot,
  );
  let settledWalletSnapshot: Prisma.InputJsonObject | null = null;
  if (walletReservation) {
    await settleConversationWalletUsage(
      {
        usageChargeId: walletReservation.usageChargeId,
        expectedGenerationRunId: run.id,
        settledTokenAmount: walletReservation.tokenAmount,
        ...(run.costCents !== null
          ? { providerCostCents: run.costCents }
          : {}),
        ...(run.provider ? { provider: run.provider } : {}),
        idempotencyKey: `generation:${run.id}:settle`,
      },
      tx as unknown as UsageChargeClient,
    );
    settledWalletSnapshot = markGenerationWalletSettled(
      run.runtimePolicySnapshot,
      input.deliveredAt,
    );
  } else if (!consumedEntitlement) {
    await tx.conversation.update({
      where: { id: run.conversationId },
      data: { freeRepliesUsed: { increment: 1 } },
    });
  }
  await tx.generationRun.update({
    where: { id: run.id },
    data: {
      contextSnapshot: markGenerationDeliveryBillingFinalized(
        run.contextSnapshot,
        input.deliveredAt,
      ),
      ...(settledWalletSnapshot
        ? { runtimePolicySnapshot: settledWalletSnapshot }
        : {}),
    },
  });
  return true;
}

async function finalizeGenerationDeliveryBillingInTransaction(
  tx: Prisma.TransactionClient,
  input: { generationRunId: string; outputMessageId: string; deliveredAt: Date },
) {
  const message = await tx.message.findUnique({
    where: { id: input.outputMessageId },
    select: { content: true },
  });
  const proof = isJsonRecord(message?.content) ? message.content.generationDeliveryResult : undefined;
  if (isJsonRecord(proof) && proof.kind === "context_limit_notice") {
    return releasePendingGenerationDeliveryBillingInTransaction(tx, {
      generationRunId: input.generationRunId,
      reason: "context_limit_notice",
      releasedAt: input.deliveredAt,
    });
  }
  return settlePendingGenerationDeliveryBillingInTransaction(tx, input);
}

export function readGenerationWalletReservation(
  snapshot: Prisma.JsonValue | null,
): GenerationWalletReservation | null {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return null;
  }
  const reservation = (snapshot as Prisma.JsonObject)["walletReservation"];
  if (!reservation || typeof reservation !== "object" || Array.isArray(reservation)) {
    return null;
  }
  const usageChargeId = (reservation as Prisma.JsonObject)["usageChargeId"];
  const tokenAmount = (reservation as Prisma.JsonObject)["tokenAmount"];
  if (
    typeof usageChargeId !== "string" ||
    !usageChargeId.trim() ||
    typeof tokenAmount !== "number" ||
    !Number.isSafeInteger(tokenAmount) ||
    tokenAmount <= 0
  ) {
    return null;
  }
  return { usageChargeId, tokenAmount };
}

export function hasGenerationServiceCreditEntitlement(
  snapshot: Prisma.JsonValue | null,
): boolean {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return false;
  }
  return (
    (snapshot as Prisma.JsonObject)["billingMode"] === "service_credit"
    && readGenerationWalletReservation(snapshot) !== null
  );
}

export function runConversationWriteTransaction<T>(
  operation: (tx: Prisma.TransactionClient) => Promise<T>,
  additionalRetryableDatabaseCodes: readonly string[] = [],
): Promise<T> {
  return runWithPrismaWriteConflictRetry(
    () => prisma.$transaction(
      operation,
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ),
    { additionalRetryableCodes: ["P2002"], additionalRetryableDatabaseCodes },
  );
}

export type ConversationInboxItem = {
  id: string;
  contactName: string;
  contactHandle?: string;
  channel: "web" | "matrix" | "telegram";
  state: string;
  episodeState: ConversationEpisodeState;
  assignedOperatorName?: string;
  isPaid: boolean;
  unreadCount: number;
  lastMessage: string;
  lastMessageAt: string;
  readCursor?: string;
  detailRevision?: string;
  lastSenderType: "audience" | "representative" | "operator" | "system" | "tool";
  needsHuman: boolean;
};

export type ConversationInboxSnapshot = {
  representative: {
    id: string;
    slug: string;
    displayName: string;
    timeZone: string;
  };
  metrics: {
    unread: number;
    needsHuman: number;
    humanActive: number;
    failed: number;
    pending: number;
    activeLeads: number;
  };
  conversations: ConversationInboxItem[];
  pending: ConversationPendingItem[];
  handled?: ConversationPendingItem[];
  leads: ConversationLeadItem[];
};

export type ConversationPendingItem = {
  directHandoff?: boolean;
  id: string;
  conversationId?: string;
  kind?: "handoff" | "approval" | "lead";
  serviceRequest?: { id: string; options: RequestOption[] };
  boundary?: string;
  title?: string;
  reply?: string;
  decidedAt?: string;
  sourceMessageId?: string;
  files?: string[];
  contactName: string;
  reason: string;
  summary: string;
  priority: number;
  status: string;
  createdAt: string;
};

export type ConversationLeadItem = {
  id: string;
  ignored?: boolean;
  source?: string;
  evidence?: { id:string; text:string; createdAt:string };
  handoffRequestId?: string;
  conversationId?: string;
  contactName: string;
  title: string;
  summary?: string;
  kind: string;
  status: string;
  priority: number;
  assignedOperatorName?: string;
  nextFollowUpAt?: string;
  updatedAt: string;
};

export type ConversationGenerationRuntimeOutcome = {
  mode: "model" | "fallback";
  verifiedToolEvidence?: boolean;
  fallbackReason?: "model_unavailable" | "provider_failed" | "policy_fallback";
};

export type ConversationDetailSnapshot = {
  activeHandoffId?: string;
  id: string;
  legacyTurns?: boolean;
  contact: {
    id: string;
    displayName: string;
    username?: string;
    stage: string;
    role: string;
    isPaid: boolean;
  };
  representative: {
    slug: string;
    displayName: string;
  };
  channel: string;
  state: string;
  episode?: {
    id: string;
    sequence: number;
    status: ConversationEpisodeState;
    representativeVersion?: number;
  };
  assignment?: {
    operatorId: string;
    operatorName: string;
  };
  messages: Array<{
    id: string;
    senderType: "audience" | "representative" | "operator" | "system" | "tool";
    senderDisplayName?: string;
    text: string;
    status: string;
    feedback?: Array<ReturnType<typeof feedbackRecord> & {authorName?: string}>;
    publicText?: string;
    canGiveFeedback?: boolean;
    notice?: ReturnType<typeof feedbackRecord>;
    serviceRequest?: ReturnType<typeof readRequestInteraction>;
    editedAt?: string;
    redactedAt?: string;
    createdAt: string;
    citations: Array<{ title: string; excerpt?: string }>;
    attachments: Array<{
      id: string;
      fileName: string;
      mimeType?: string;
      sizeBytes?: number;
      downloadUrl?: string;
    }>;
  }>;
  runs: Array<{
    id: string;
    status: string;
    model?: string;
    runtimeOutcome?: ConversationGenerationRuntimeOutcome;
    createdAt: string;
  }>;
  tasks: Array<{
    id: string;
    title: string;
    kind: string;
    status: string;
    nextActionBy: string;
    blockingReason?: string;
    stepStatus?: string;
    outputCount: number;
    approvalCount: number;
    updatedAt: string;
  }>;
  notes: Array<{
    id: string;
    authorName: string;
    text: string;
    createdAt: string;
  }>;
};

export type RepresentativeOperationsSnapshot = {
  publicationPricing?: Awaited<ReturnType<typeof readPublicationPricing>>;
  publicationRestriction?: string | null;
  canAuthorizeKnowledgeSync?: boolean;
  publishedDraftRevision?: number;
  creatorChanged?: boolean;
  publicWebAvailable?: boolean;
  publishedPreview?: {
    ownerName?: string;
    downloadableIds?: string[];
    originals?: Awaited<ReturnType<typeof listWorkbenchOriginals>>;
    name: string;
    tagline: string;
    tone: string;
    publicMode: boolean;
    avatarUrl: string | null;
    handoffPrompt: string;
    handoffWindowHours?: number;
    fileIds?: string[];
    knowledgePack: {
      identitySummary: string;
      faq: Array<{id:string;title:string;summary:string}>;
      materials?: Array<{title:string;summary:string;url?:string}>;
      policies?: Array<{title:string;summary:string;url?:string}>;
    };
    knowledgeSettings?: KnowledgeSettings;
    languages?: string[];
    groupActivation?: string;
    compute?: {enabled:boolean; rows: [string,string][]};
  };
  knowledgeBlockers?: Array<{ title: string; version: number | null; reason: KnowledgeBlockReason }>;
  publicIndex?: {
    status: "preparing" | "ready" | "empty" | "failed" | "unknown";
    expected: number; projected: number; missing: string[];
  };
  representative: {
    id: string;
    slug: string;
    displayName: string;
    roleSummary: string;
    lifecycleState: "draft" | "configuring" | "ready" | "published" | "paused" | "archived";
    publicMode: boolean;
    activeVersion?: number;
    timeZone: string;
    updatedAt: string;
  };
  readiness: Array<{
    id: string;
    label: string;
    complete: boolean;
    detail: string;
  }>;
  channels: Array<{
    kind: "web" | "matrix" | "telegram";
    status: string;
    externalUserId?: string;
    lastError?: string;
  }>;
  versions: Array<{
    id: string;
    versionNumber: number;
    changeSummary?: string;
    publishedBy?: string;
    publishedAt: string;
    currentSnapshotId?: string;
    publishedSnapshotId?: string;
    syncStatus?: string;
    configuration?: { name: string; description: string; publicMode: boolean; groupActivation: string };
    active: boolean;
  }>;
  metrics: {
    conversations: number;
    knowledgeAssets: number;
    enabledSkills: number;
    openHandoffs: number;
  };
};

export type AcceptInboundMessageInput = {
  /** A stale skill selection can recover a lost Web receipt but must never create a new message. */
  replayOnly?: boolean;
  representativeSlug: string;
  conversationId: string;
  text: string;
  senderId?: string;
  /** Exact verified LOGTO link from the server-resolved Web principal. */
  sourceIdentityLinkId?: string;
  v2ApprovalAuth?: { expiresAt: number; appSessionId?: string };
  senderDisplayName?: string;
  clientMessageId: string;
  channel?: "web" | "matrix" | "telegram";
  externalMessageId?: string;
  attachments?: Array<{
    fileName: string;
    mimeType: string;
    sizeBytes: number;
    objectKey?: string;
    externalUrl?: string;
    checksum?: string;
  }>;
  /** Trusted provider event time. Web callers must not set this value. */
  occurredAt?: Date;
  queueGeneration?: boolean;
  /** Server-only events excluded from lead and memory extraction. */
  controlAction?: "request_handoff" | "clarification_answer";
  walletBilling?: {
    externalUserId: string;
    representativeId: string;
    /**
     * Server-resolved commerce policy. The transaction also reads the current
     * representative value so callers cannot weaken billing authorization.
     */
    accessMode?: RepresentativeAccessMode;
    freeReplyLimit: number;
    tokenAmount: number;
    currency?: string;
    idempotencyKey: string;
  };
};

type GenerationAccessPolicySnapshot = {
  accessMode: RepresentativeAccessMode;
  /** `null` is the persisted representation of unlimited free access. */
  effectiveFreeReplyLimit: number | null;
};

type GenerationUsageExemptReason = "mcp";

function readGenerationUsageExemptReason(
  snapshot: Prisma.JsonValue | null,
): GenerationUsageExemptReason | null {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return null;
  }
  return (snapshot as Prisma.JsonObject)["usageExemptReason"] === "mcp"
    ? "mcp"
    : null;
}

function readGenerationAccessPolicy(
  snapshot: Prisma.JsonValue | null,
): GenerationAccessPolicySnapshot | null {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    return null;
  }
  const object = snapshot as Prisma.JsonObject;
  const accessMode = object["accessMode"];
  const effectiveFreeReplyLimit = object["effectiveFreeReplyLimit"];
  if (
    accessMode !== RepresentativeAccessMode.FREE
    && accessMode !== RepresentativeAccessMode.TRIAL_THEN_CREDITS
    && accessMode !== RepresentativeAccessMode.CREDITS_ONLY
  ) {
    return null;
  }
  if (accessMode === RepresentativeAccessMode.FREE) {
    return effectiveFreeReplyLimit === null
      ? { accessMode, effectiveFreeReplyLimit: null }
      : null;
  }
  if (
    typeof effectiveFreeReplyLimit !== "number"
    || !Number.isSafeInteger(effectiveFreeReplyLimit)
    || effectiveFreeReplyLimit < 0
  ) {
    return null;
  }
  if (
    accessMode === RepresentativeAccessMode.CREDITS_ONLY
    && effectiveFreeReplyLimit !== 0
  ) {
    return null;
  }
  return { accessMode, effectiveFreeReplyLimit };
}

function resolveEffectiveFreeReplyLimit(
  accessMode: RepresentativeAccessMode,
  configuredFreeReplyLimit: number,
): number | null {
  if (accessMode === RepresentativeAccessMode.FREE) return null;
  if (accessMode === RepresentativeAccessMode.CREDITS_ONLY) return 0;
  return configuredFreeReplyLimit;
}

export class ServiceCreditRequiredError extends Error {
  readonly code = "SERVICE_CREDIT_REQUIRED";
  readonly effectiveFreeRepliesUsed: number;

  constructor(effectiveFreeRepliesUsed = 0) {
    super("No service credits remain for paid continuation.");
    this.name = "ServiceCreditRequiredError";
    this.effectiveFreeRepliesUsed = effectiveFreeRepliesUsed;
  }
}

export class ConversationAiDeliveryControlError extends Error {
  readonly code = "CONVERSATION_HUMAN_ACTIVE";
  readonly statusCode = 409;

  constructor() {
    super(
      "AI delivery was canceled because the conversation is waiting for, or controlled by, a human operator.",
    );
    this.name = "ConversationAiDeliveryControlError";
  }
}

export class ConversationIngressValidationError extends Error {
  readonly code = "CONVERSATION_INGRESS_INVALID";
  readonly statusCode: number;

  constructor(message: string, statusCode = 422) {
    super(message);
    this.name = "ConversationIngressValidationError";
    this.statusCode = statusCode;
  }
}

export class PublicAudienceHandoffControlError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 409) {
    super(message);
    this.name = "PublicAudienceHandoffControlError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class ConversationWorkInFlightControlError extends Error {
  readonly code = "CONVERSATION_WORK_IN_FLIGHT";
  readonly statusCode = 409;

  constructor() {
    super(
      "Conversation work is crossing its delivery boundary. Retry operator takeover after it finishes.",
    );
    this.name = "ConversationWorkInFlightControlError";
  }
}

export type MatrixApplicationServiceEvent = {
  event_id?: string;
  type?: string;
  room_id?: string;
  sender?: string;
  state_key?: string;
  origin_server_ts?: number;
  redacts?: string;
  content?: Record<string, unknown>;
  "com.delegate.arrival_fence"?: unknown;
};

export type MatrixApplicationServiceIngestResult = {
  eventId: string;
  status: "processed" | "duplicate" | "ignored" | "failed";
  reason?: string;
};

type MatrixConversationMessageGuard = {
  channelBindingId: string;
  roomId: string;
  audienceMatrixUserId: string;
  representativeMatrixUserId: string;
};

type PersistedMatrixApplicationServiceEvent = {
  eventId: string;
  eventType: string;
  event: MatrixApplicationServiceEvent;
  inboxId: string;
  inboxStatus: string;
  attemptCount: number;
  lastError: string | null;
  privateCredentialHash: string | null;
  arrivalFence: MatrixProviderArrivalFence | null;
};

export type MatrixProviderArrivalAdmissionResult = {
  events: MatrixApplicationServiceEvent[];
  ignored: Array<{
    eventId: string;
    reason:
      | "matrix_provider_arrival_fence_missing"
      | "matrix_provider_arrival_lifecycle_stale";
  }>;
};

const matrixEventProcessingLeaseMs = 30_000;
const matrixEventRetryDelayMs = 2_000;
const matrixEventMaximumAttempts = 5;
const matrixBindingTokenHashContentKey =
  "com.delegate.private_channel_binding_token_hash";
// Public compute sessions are capped at 240 minutes. Keep the default claim
// lease above that hard limit so a healthy long-running worker cannot be
// reclaimed concurrently; deployments may override it, but never below 30s.
// The public compute contract permits runs up to 240 minutes. Until lease
// heartbeats exist, never reclaim a live run inside that window.
const conversationOutboxProcessingLeaseMs = 5 * 60 * 60_000;
const telegramWorkerOwnershipRetryMs = 30_000;
const cancellableGenerationStatuses: GenerationRunStatus[] = [
  GenerationRunStatus.QUEUED,
  GenerationRunStatus.PROCESSING,
  GenerationRunStatus.WAITING_APPROVAL,
  GenerationRunStatus.WAITING_HUMAN,
];

const episodeStateMap: Record<ConversationEpisodeStatus, ConversationEpisodeState> = {
  ACTIVE: "active",
  WAITING_USER: "waiting_user",
  WAITING_APPROVAL: "waiting_approval",
  NEEDS_HUMAN: "needs_human",
  HUMAN_ACTIVE: "human_active",
  RESOLVED: "resolved",
  ARCHIVED: "archived",
  FAILED: "failed",
};

function planInboundEpisodeVersion(latestEpisode: {
  status: ConversationEpisodeStatus;
  representativeVersionId: string | null;
} | undefined, activeVersionId: string | null) {
  const latestState = latestEpisode ? episodeStateMap[latestEpisode.status] : "active";
  const action = resolveInboundEpisodeAction(latestState);
  const shouldAdvancePublishedVersion = Boolean(latestEpisode && latestState === "waiting_user"
    && activeVersionId && latestEpisode.representativeVersionId !== activeVersionId);
  return { latestState, action, shouldAdvancePublishedVersion };
}

/** Read only. Receipt recovery must not create a contact or move a thread to the top of the inbox.
 * The locked ingress transaction still checks identity provenance, sender, text and every file. */
export async function findWebAttachmentReplay(input: {
  representativeId: string; audienceIdentityId: string; audienceId: string; clientMessageId: string;
}) {
  return prisma.conversation.findFirst({
    where: {
      representativeId: input.representativeId,
      audienceIdentityId: input.audienceIdentityId,
      channelThreadId: buildWebConversationThreadId(input.audienceId),
      sourceChannel: "web",
      contact: { audienceIdentityId: input.audienceIdentityId, representativeId: input.representativeId },
      messages: { some: { clientMessageId: input.clientMessageId, senderId: input.audienceId,
        senderType: "AUDIENCE", redactedAt: null, attachments: { some: {} } } },
    },
    select: {
      id: true, audienceIdentityId: true, freeRepliesUsed: true,
      contact: { select: { id: true, audienceIdentityId: true, displayName: true, username: true } },
    },
  });
}

export async function resolveWebConversationSkillVersion(input: {
  representativeSlug: string;
  audienceIdentityId: string;
  audienceId: string;
}) {
  const representative = await prisma.representative.findUnique({
    where: { slug: input.representativeSlug },
    select: { activeVersionId: true },
  });
  if (!representative?.activeVersionId) return null;
  const conversation = await prisma.conversation.findFirst({
    where: {
      representative: { slug: input.representativeSlug },
      audienceIdentityId: input.audienceIdentityId,
      sourceChannel: "web",
      channelThreadId: buildWebConversationThreadId(input.audienceId),
    },
    select: { episodes: {
      orderBy: { sequence: "desc" }, take: 1,
      select: { status: true, representativeVersionId: true },
    } },
    orderBy: { lastMessageAt: "desc" },
  });
  const episode = conversation?.episodes[0];
  const { action, shouldAdvancePublishedVersion } = planInboundEpisodeVersion(episode, representative.activeVersionId);
  if (action === "hold_for_operator") return null;
  return !episode || shouldAdvancePublishedVersion || action === "start_new_episode"
    ? representative.activeVersionId
    : episode.representativeVersionId;
}

const generationStateMap: Record<GenerationRunStatus, GenerationRunState> = {
  QUEUED: "queued",
  PROCESSING: "processing",
  WAITING_APPROVAL: "waiting_approval",
  WAITING_HUMAN: "waiting_human",
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELED: "canceled",
};

const activeGenerationOutboxStatuses = [
  "PENDING",
  "PROCESSING",
  "FAILED",
] as const;

function markGenerationWalletTransferred(
  snapshot: Prisma.JsonValue | null,
  replacementRunId: string,
): Prisma.InputJsonObject | null {
  if (!isJsonRecord(snapshot) || !readGenerationWalletReservation(snapshot)) {
    return null;
  }
  const {
    walletReservation: _walletReservation,
    ...rest
  } = snapshot;
  return {
    ...rest,
    billingMode: `${String(snapshot["billingMode"] ?? "service_credit")}_transferred`,
    billingTransferredToGenerationRunId: replacementRunId,
    walletReservationTransferredTo: replacementRunId,
  } as Prisma.InputJsonObject;
}

export function markGenerationWalletReleased(
  snapshot: Prisma.JsonValue | null,
  now: Date,
): Prisma.InputJsonObject | null {
  if (!isJsonRecord(snapshot) || !readGenerationWalletReservation(snapshot)) {
    return null;
  }
  const {
    walletReservation: _walletReservation,
    ...rest
  } = snapshot;
  return {
    ...rest,
    billingMode: "service_credit_released",
    billingFinalizedAt: now.toISOString(),
  } as Prisma.InputJsonObject;
}

function markGenerationWalletSettled(
  snapshot: Prisma.JsonValue | null,
  now: Date,
): Prisma.InputJsonObject | null {
  if (!isJsonRecord(snapshot) || !readGenerationWalletReservation(snapshot)) {
    return null;
  }
  const {
    walletReservation: _walletReservation,
    ...rest
  } = snapshot;
  return {
    ...rest,
    billingMode: "service_credit_settled",
    billingFinalizedAt: now.toISOString(),
  } as Prisma.InputJsonObject;
}

function ownerMessageFilter(): Prisma.MessageWhereInput {
  return {
    ...ownerEventFilter(),
    OR: [{ retentionExpiresAt: null }, { retentionExpiresAt: { gt: new Date() } }],
  };
}

// Modern conversations can retain a mirror of a hidden message in the legacy table.
const legacyConversation = { messages: { none: {} } } satisfies Prisma.ConversationWhereInput;

export async function listConversationInboxSnapshot(
  representativeSlug: string,
  operatorId = "local-owner",
  ownerId?: string | null,
): Promise<ConversationInboxSnapshot | null> {
  const scopedOwnerId = ownerId?.trim();
  if (!process.env.DATABASE_URL?.trim()) {
    if (scopedOwnerId) {
      throw new Error("Conversation inbox is temporarily unavailable.");
    }
    return buildDemoInboxSnapshot(representativeSlug);
  }

  try {
    const representative = await prisma.representative.findFirst({
      where: {
        slug: representativeSlug,
        ...(scopedOwnerId ? { ownerId: scopedOwnerId } : {}),
      },
      select: {
        id: true,
        slug: true,
        displayName: true,
        owner: { select: { timezone: true } },
      },
    });
    if (!representative) return null;

    const workbench = representative.id.startsWith("onboarding-");
    const [conversations, handoffs, leads, requests, tasks] = await Promise.all([
      prisma.conversation.findMany({
      where: { representativeId: representative.id },
      select: {
        id:true, state:true, sourceChannel:true, unreadCount:true, lastMessageAt:true, updatedAt:true,
        contact: {select:{id:true,displayName:true,username:true,isPaid:true}},
        episodes: {
          select: {status:true},
          orderBy: { sequence: "desc" },
          take: 1,
        },
        assignments: {
          select: {operatorName:true},
          where: { status: ConversationAssignmentStatus.ACTIVE },
          orderBy: { assignedAt: "desc" },
          take: 1,
        },
        messages: {
          where: ownerMessageFilter(),
          select: {text:true,redactedAt:true,senderType:true,createdAt:true},
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 1,
        },
        turns: {
          where: { conversation: legacyConversation },
          select: {messageText:true,direction:true,createdAt:true},
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 1,
        },
        generationRuns: {
          select: {id:true},
          where: { status: GenerationRunStatus.FAILED },
          take: 1,
        },
        readStates: {
          select: {lastReadAt:true},
          where: { operatorId },
          take: 1,
        },
      },
      orderBy: [{ lastMessageAt: "desc" }, { id: "desc" }],
      ...(workbench ? {} : { take: 100 }),
      }),
      prisma.handoffRequest.findMany({
        where: {
          representativeId: representative.id,
          ...(workbench ? {} : { status: { in: [HandoffStatus.OPEN, HandoffStatus.REVIEWING] } }),
        },
        include: { contact: true },
        orderBy: [{ recommendedPriority: "desc" }, { createdAt: "asc" }],
        ...(workbench ? {} : { take: 100 }),
      }),
      prisma.lead.findMany({
        where: {
          representativeId: representative.id,
          OR: [{ evidenceMessageId: null }, { evidenceMessage: ownerEventFilter() }],
          ...(workbench ? {} : { status: { notIn: [LeadStatus.WON, LeadStatus.LOST, LeadStatus.ARCHIVED] } }),
        },
        include: { contact: true, inboxTask:{select:{id:true}}, evidenceMessage:{select:{id:true,text:true,createdAt:true,...visibilityFields}} },
        orderBy: [{ priority: "desc" }, { updatedAt: "desc" }],
        ...(workbench ? {} : { take: 100 }),
      }),
      workbench && scopedOwnerId ? prisma.serviceRequest.findMany({
        where: { ownerId: scopedOwnerId, representativeId: representative.id, direction: "visitor_to_owner" },
        select: { id: true, conversationId: true, representativeVersionId: true, status: true, disabledReason: true, content: true, summary: true,
          ruleIds: true, options: true, reply: true, createdAt: true, resolvedAt: true },
        orderBy: { createdAt: "desc" },
      }) : [],
      workbench ? prisma.inboxTask.findMany({
        where: {
          conversation: { representativeId: representative.id },
          OR: [{ messageId: null }, { message: ownerEventFilter() }],
        },
        include: { message: { select: { ...visibilityFields, id: true, text: true, attachments: { select: { fileName: true } } } } },
        orderBy: { createdAt: "desc" },
      }) : [],
    ]);

    const items = conversations.map<ConversationInboxItem>((conversation) => {
      const episode = conversation.episodes[0];
      const lastMessage = conversation.messages[0];
      const lastTurn = conversation.turns[0];
      const episodeState = episode ? episodeStateMap[episode.status] : legacyStateToEpisodeState(conversation.state);
      const assignment = conversation.assignments[0];

      return {
        id: conversation.id,
        contactName:
          conversation.contact.displayName ||
          conversation.contact.username ||
          `Visitor ${conversation.contact.id.slice(-5)}`,
        ...(conversation.contact.username ? { contactHandle: conversation.contact.username } : {}),
        channel: normalizeChannel(conversation.sourceChannel),
        state: conversation.state.toLowerCase(),
        episodeState,
        ...(assignment ? { assignedOperatorName: assignment.operatorName } : {}),
        isPaid: conversation.contact.isPaid,
        unreadCount:
          conversation.readStates[0]?.lastReadAt &&
          conversation.readStates[0].lastReadAt >= conversation.lastMessageAt
            ? 0
            : conversation.unreadCount,
        lastMessage: lastMessage?.redactedAt ? "Message redacted" : lastMessage?.text || lastTurn?.messageText || "No messages yet",
        lastMessageAt: (lastMessage?.createdAt || lastTurn?.createdAt || conversation.lastMessageAt).toISOString(),
        ...(workbench ? { readCursor: conversation.lastMessageAt.toISOString(), detailRevision:conversation.updatedAt?.toISOString() ?? conversation.lastMessageAt.toISOString() } : {}),
        lastSenderType: lastMessage
          ? normalizeSenderType(lastMessage.senderType)
          : lastTurn?.direction === "outbound"
            ? "representative"
            : "audience",
        needsHuman: episodeState === "needs_human" || episodeState === "human_active",
      };
    });
    const pending: ConversationPendingItem[] = [];
    const handled: ConversationPendingItem[] = [];
    const names = new Map(items.map(c=>[c.id,c.contactName]));
    // Preparations are private drafts. Only a submitted visitor request is actionable.
    const customVersions = requests.filter(row => Array.isArray(row.ruleIds)
      && row.ruleIds.some(id => !boundaryPresets.some(p => p.id === id))).map(r => r.representativeVersionId);
    const customLabels = new Map<string, string>();
    if (customVersions.length) {
      const versions = await prisma.$queryRaw<Array<{ id: string; rules: unknown }>>`
        SELECT id, snapshot->'knowledge'->'serviceBoundaries'->'boundaries' AS rules
        FROM "RepresentativeVersion" WHERE "representativeId" = ${representative.id}
          AND id IN (${Prisma.join([...new Set(customVersions)])})`;
      for (const { id, rules } of versions) {
        if (!Array.isArray(rules)) continue;
        for (const rule of rules) {
          if (isJsonRecord(rule) && typeof rule.id === "string" && typeof rule.request === "string")
            customLabels.set(id + ":" + rule.id, rule.request);
        }
      }
    }
    for (const row of requests) {
      if (!names.has(row.conversationId)) continue;
      const open = row.status === "pending";
      const reply = isJsonRecord(row.reply) ? row.reply : {};
      const boundary = (Array.isArray(row.ruleIds) ? row.ruleIds : [])
        .map(id => boundaryPresets.find(p => p.id === id)?.name
          ?? customLabels.get(row.representativeVersionId + ":" + id) ?? "自定义服务边界").join("、");
      const status = row.status === "rejected" ? "decline"
        : row.status === "accepted" || (row.status === "completed" && reply.selectedOptionLabel === "同意") ? "accept"
        : row.disabledReason ?? row.status;
      (open ? pending : handled).push({
        id: "service:" + row.id, conversationId: row.conversationId, kind: "approval",
        title: serviceRequestBusinessText(row.summary), summary: serviceRequestBusinessText(row.content), reason: boundary || "业务申请", boundary,
        contactName: names.get(row.conversationId)!, priority: 0, status, createdAt: row.createdAt.toISOString(),
        ...(open ? { serviceRequest: { id: row.id, options: readRequestOptions(row.options, "visitor_to_owner") } } : {}),
        ...(row.resolvedAt && status !== "withdrawn" && status !== "superseded" ? { decidedAt: row.resolvedAt.toISOString() } : {}),
        ...(typeof reply.text === "string" && reply.text ? { reply: reply.text }
          : typeof reply.selectedOptionLabel === "string" ? { reply: reply.selectedOptionLabel } : {}),
      });
    }
    for (const task of tasks) {
      const evidence = task.message && readableMessage(task.message) ? task.message : null;
      (task.outcome ? handled : pending).push({
        id: task.id, conversationId: task.conversationId,
        kind: task.kind === "approval" ? "approval" : "lead", title: task.title,
        reason: task.boundary ?? "商业线索", summary: evidence?.text?.slice(0,600) ?? (task.kind === "approval" || task.message ? "来源消息已不可用" : task.summary),
        contactName: names.get(task.conversationId) ?? "访客", priority: 0,
        status: task.outcome ?? "open", createdAt: task.createdAt.toISOString(),
        ...(evidence ? {sourceMessageId: evidence.id, files: evidence.attachments.map(f=>f.fileName)} : {}),
        ...(task.boundary ? {boundary: task.boundary} : {}),
        ...(task.outcome ? {decidedAt: task.updatedAt.toISOString()} : {}),
        ...(task.reply ? {reply: task.reply} : {}),
      });
    }
    for (const item of handoffs) {
      const completed = item.inboxCompleted ?? (item.status === HandoffStatus.CLOSED || item.status === HandoffStatus.DECLINED);
      (completed ? handled : pending).push({
        id: item.id,
        ...(item.conversationId ? { conversationId: item.conversationId } : {}),
        kind: "handoff" as const,
        ...(item.inboxCompletedAt ? {decidedAt:item.inboxCompletedAt.toISOString()} : {}),
        contactName: item.contact.displayName || item.contact.username || `Visitor ${item.contact.id.slice(-5)}`,
        ...(item.reason === "web_direct" && { directHandoff: true }),
        reason: item.reason === "web_direct"
          ? (item.serviceLevelSnapshot === "PRIORITY" ? "优先人工接待" : "人工接待")
          : workbench ? item.reason.split(",").map(key =>
          boundaryPresets.find(p => p.id === key)?.name ?? key).join("、") : item.reason,
        summary: item.summary,
        priority: item.recommendedPriority,
        status: item.status.toLowerCase(),
        createdAt: item.createdAt.toISOString(),
      });
    }

    const handledIds = new Set(handled.map(item => item.id));
    const activeLeads = workbench ? leads.filter(lead => {
      if (lead.ignoredAt || lead.status === LeadStatus.WON || lead.status === LeadStatus.LOST ||
          lead.status === LeadStatus.ARCHIVED) return false;
      const taskId = lead.inboxTask?.id ?? lead.handoffRequestId;
      return !taskId || !handledIds.has(taskId);
    }).length : leads.length;
    return {
      representative: {
        id: representative.id,
        slug: representative.slug,
        displayName: representative.displayName,
        timeZone: normalizeIanaTimeZone(representative.owner.timezone),
      },
      metrics: {
        unread: items.reduce((total, item) => total + item.unreadCount, 0),
        needsHuman: items.filter((item) => item.episodeState === "needs_human").length,
        humanActive: items.filter((item) => item.episodeState === "human_active").length,
        failed: conversations.filter((conversation) => conversation.generationRuns.length > 0).length,
        pending: pending.length,
        activeLeads,
      },
      conversations: items,
      pending,
      ...(workbench ? { handled } : {}),
      leads: leads.map((item) => ({
        id: item.id,
        ...(item.inboxTask || item.handoffRequestId ? { handoffRequestId: item.inboxTask?.id ?? item.handoffRequestId! } : {}),
        ignored: !!item.ignoredAt,
        ...(item.source?{source:item.source}:{}),
        ...(item.evidenceMessage && readableMessage(item.evidenceMessage)?{evidence:{id:item.evidenceMessage.id,text:item.evidenceMessage.text??"",createdAt:item.evidenceMessage.createdAt.toISOString()}}:{}),
        ...(item.conversationId ? { conversationId: item.conversationId } : {}),
        contactName: item.contact.displayName || item.contact.username || `Visitor ${item.contact.id.slice(-5)}`,
        title: item.title,
        ...(item.evidenceMessage && readableMessage(item.evidenceMessage) ? {summary:item.evidenceMessage.text?.slice(0,600) ?? item.title} : item.summary && !item.evidenceMessageId && item.source!=="访客消息" ? {summary:item.summary} : {}),
        kind: item.kind,
        status: item.status.toLowerCase(),
        priority: item.priority,
        ...(item.assignedOperatorName ? { assignedOperatorName: item.assignedOperatorName } : {}),
        ...(item.nextFollowUpAt ? { nextFollowUpAt: item.nextFollowUpAt.toISOString() } : {}),
        updatedAt: item.updatedAt.toISOString(),
      })),
    };
  } catch (error) {
    if (isConversationPlatformUnavailable(error)) {
      if (scopedOwnerId) {
        throw new Error("Conversation inbox is temporarily unavailable.");
      }
      return buildDemoInboxSnapshot(representativeSlug);
    }
    throw error;
  }
}

const currentDirectHandoff = {
  where: {
    reason: "web_direct",
    status: { in: [HandoffStatus.OPEN, HandoffStatus.REVIEWING, HandoffStatus.ACCEPTED] },
  },
  select: { id: true, episodeId: true, status: true },
  take: 1,
} satisfies Prisma.HandoffRequestFindManyArgs;

function checkOperatorHandoffTarget(expected: string | null | undefined, current?: { id: string }) {
  if ((expected ?? null) !== (current?.id ?? null)) {
    throw new InboxActionError("人工申请已变化，请刷新会话后重新确认。");
  }
}

export async function getConversationDetailSnapshot(
  representativeSlug: string,
  conversationId: string,
  ownerId?: string | null,
  before?: { id: string; at: Date; legacyTurns: boolean },
  messageId?: string,
): Promise<ConversationDetailSnapshot | null> {
  const scopedOwnerId = ownerId?.trim();
  if (!process.env.DATABASE_URL?.trim()) {
    if (scopedOwnerId) {
      throw new Error("Conversation detail is temporarily unavailable.");
    }
    return buildDemoConversationDetail(representativeSlug, conversationId);
  }

  try {
    const conversation = await prisma.conversation.findFirst({
      where: {
        id: conversationId,
        representative: {
          slug: representativeSlug,
          ...(scopedOwnerId ? { ownerId: scopedOwnerId } : {}),
        },
      },
      include: {
        representative: { select: { slug: true, displayName: true, owner:{select:{id:true,displayName:true}} } },
        contact: true,
        handoffRequests: currentDirectHandoff,
        episodes: {
          include: { representativeVersion: { select: { versionNumber: true } } },
          orderBy: { sequence: "desc" },
          take: 1,
        },
        assignments: {
          where: { status: ConversationAssignmentStatus.ACTIVE },
          orderBy: { assignedAt: "desc" },
          take: 1,
        },
        messages: {
          where: {
            AND: [ownerMessageFilter()],
            ...(messageId ? { id: messageId } : {}),
            ...(before ? { OR: [{ createdAt: { lt: before.at } }, { createdAt: before.at, id: { lt: before.id } }] } : {}),
          },
          include: {
            inboxFeedback:{select:{...feedbackFields,author:true},orderBy:{createdAt:"desc"}},
            feedbackNotice:{select:{...feedbackFields,message:{select:visibilityFields}}},
            citations: true,
            attachments: {
              select: {
                id: true,
                fileName: true,
                mimeType: true,
                sizeBytes: true,
                objectKey: true,
                externalUrl: true,
              },
            },
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 200,
        },
        turns: {
          where: {
            conversation: legacyConversation,
            ...(before ? { OR: [{ createdAt: { lt: before.at } }, { createdAt: before.at, id: { lt: before.id } }] } : {}),
          },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 200,
        },
        generationRuns: {
          orderBy: { createdAt: "desc" },
          take: 20,
        },
        internalNotes: {
          orderBy: { createdAt: "desc" },
          take: 50,
        },
      },
    });
    if (!conversation) return null;

    const episode = conversation.episodes[0];
    const assignment = conversation.assignments[0];
    const legacyTurns = !messageId && !conversation.messages.length && conversation.turns.length > 0 && (!before || !!before.legacyTurns);
    const messages = !legacyTurns
      ? conversation.messages.reverse().map((message) => ({
          id: message.id,
          senderType: normalizeSenderType(message.senderType),
          ...(message.senderDisplayName ? { senderDisplayName: message.senderDisplayName } : {}),
          text: message.redactedAt ? "Message redacted" : (readableMessage(message) && ["SENT","EDITED"].includes(message.deliveryStatus) ? message.inboxFeedback?.find(r=>r.kind==="correction")?.after : undefined) ?? message.text ?? "",
          ...(readableMessage(message) && (message.senderType !== "REPRESENTATIVE" || ["SENT","EDITED"].includes(message.deliveryStatus)) ? {publicText:message.inboxFeedback?.find(r=>r.kind==="correction")?.after ?? renderPublicConversationMessageText(message)}:{}),
          ...(message.senderType==="REPRESENTATIVE" && readableMessage(message) && ["SENT","EDITED"].includes(message.deliveryStatus)?{canGiveFeedback:true,feedback:(message.inboxFeedback??[]).map(r=>({...feedbackRecord(r),authorName:r.author===conversation.representative.owner?.id?conversation.representative.owner.displayName??"委托人":"委托人"}))}:{}),
          ...(message.feedbackNotice && readableMessage(message.feedbackNotice.message) && readableMessage(message)?{notice:feedbackRecord(message.feedbackNotice)}:{}),
          status: message.deliveryStatus.toLowerCase(),
          ...(message.editedAt ? { editedAt: message.editedAt.toISOString() } : {}),
          ...(message.redactedAt ? { redactedAt: message.redactedAt.toISOString() } : {}),
          createdAt: message.createdAt.toISOString(),
          ...(message.redactedAt ? {} : { serviceRequest: readRequestInteraction(message.content) }),
          suggestedActions: readPublicSuggestedActions(message.content),
        sources: readPublicAnswerSources(message.content),
        execution: message.redactedAt ? [] : readPublicExecution(message.content),
        citations: message.citations.map((citation) => ({
            title: citation.title,
            ...(citation.excerpt ? { excerpt: citation.excerpt } : {}),
          })),
          attachments: message.redactedAt
            ? []
            : message.attachments.map((attachment) => ({
                id: attachment.id,
                fileName: attachment.fileName,
                ...(attachment.mimeType
                  ? { mimeType: attachment.mimeType }
                  : {}),
                ...(typeof attachment.sizeBytes === "number"
                  ? { sizeBytes: attachment.sizeBytes }
                  : {}),
                ...(attachment.objectKey
                  ? {
                      downloadUrl:
                        `/api/dashboard/representatives/${encodeURIComponent(representativeSlug)}`
                        + `/conversations/${encodeURIComponent(conversation.id)}`
                        + `/attachments/${encodeURIComponent(attachment.id)}`,
                    }
                  : attachment.externalUrl?.startsWith("/")
                    ? { downloadUrl: attachment.externalUrl }
                    : {}),
              })),
        }))
      : conversation.turns.reverse().map((turn) => ({
          id: turn.id,
          senderType: turn.direction === "outbound" ? ("representative" as const) : ("audience" as const),
          text: turn.messageText,
          status: "sent",
          createdAt: turn.createdAt.toISOString(),
          citations: [],
          attachments: [],
        }));

    return {
      id: conversation.id,
      legacyTurns,
      contact: {
        id: conversation.contact.id,
        displayName:
          conversation.contact.displayName ||
          conversation.contact.username ||
          `Visitor ${conversation.contact.id.slice(-5)}`,
        ...(conversation.contact.username ? { username: conversation.contact.username } : {}),
        stage: conversation.contact.stage.toLowerCase(),
        role: conversation.contact.role.toLowerCase(),
        isPaid: conversation.contact.isPaid,
      },
      representative: {slug:conversation.representative.slug,displayName:conversation.representative.displayName},
      channel: normalizeChannel(conversation.sourceChannel),
      state: conversation.state.toLowerCase(),
      ...(episode
        ? {
            episode: {
              id: episode.id,
              sequence: episode.sequence,
              status: episodeStateMap[episode.status],
              ...(episode.representativeVersion
                ? { representativeVersion: episode.representativeVersion.versionNumber }
                : {}),
            },
          }
        : {}),
      ...(conversation.handoffRequests?.[0] && { activeHandoffId: conversation.handoffRequests[0].id }),
      ...(assignment
        ? { assignment: { operatorId: assignment.operatorId, operatorName: assignment.operatorName } }
        : {}),
      messages,
      runs: conversation.generationRuns.map((run) => {
        const runtimeOutcome = readConversationGenerationRuntimeOutcome(
          run.contextSnapshot,
        );
        return {
          id: run.id,
          status: run.status.toLowerCase(),
          ...(run.model ? { model: run.model } : {}),
          ...(runtimeOutcome ? { runtimeOutcome } : {}),
          createdAt: run.createdAt.toISOString(),
        };
      }),
      tasks: [],
      notes: conversation.internalNotes.map((note) => ({
        id: note.id,
        authorName: note.authorName,
        text: note.text,
        createdAt: note.createdAt.toISOString(),
      })),
    };
  } catch (error) {
    if (isConversationPlatformUnavailable(error)) {
      if (scopedOwnerId) {
        throw new Error("Conversation detail is temporarily unavailable.");
      }
      return buildDemoConversationDetail(representativeSlug, conversationId);
    }
    throw error;
  }
}

export async function getOwnerConversationAttachmentDownload(input: {
  representativeSlug: string;
  conversationId: string;
  attachmentId: string;
  ownerId?: string | null;
}) {
  const ownerId = input.ownerId?.trim();
  const attachment = await prisma.messageAttachment.findFirst({
    where: {
      id: input.attachmentId,
      objectKey: { not: null },
      message: {
        conversationId: input.conversationId,
        redactedAt: null,
        conversation: {
          representative: {
            slug: input.representativeSlug,
            ...(ownerId ? { ownerId } : {}),
          },
        },
      },
    },
    select: {
      fileName: true,
      mimeType: true,
      sizeBytes: true,
      objectKey: true,
      checksum: true,
    },
  });
  if (!attachment?.objectKey) return null;
  const stored = await readArtifactObject(attachment.objectKey);
  if (
    typeof attachment.sizeBytes === "number"
    && stored.buffer.byteLength !== attachment.sizeBytes
  ) {
    throw new Error("Conversation attachment size verification failed.");
  }
  if (attachment.checksum) {
    const checksum = createHash("sha256").update(stored.buffer).digest("hex");
    if (checksum !== attachment.checksum) {
      throw new Error("Conversation attachment checksum verification failed.");
    }
  }
  return {
    buffer: stored.buffer,
    fileName: sanitizeDownloadFileName(attachment.fileName),
    mimeType:
      attachment.mimeType
      || stored.contentType
      || "application/octet-stream",
  };
}

export async function loadGenerationInputAttachments(input: {
  generationRunId: string;
  attachmentIds?: string[];
  exactAttachmentId?: string;
}) {
  const requested = new Set((input.attachmentIds ?? []).map((value) => value.trim()).filter(Boolean));
  const run = await prisma.generationRun.findUnique({
    where: { id: input.generationRunId },
    select: {
      inputMessage: {
        select: {
          attachments: {
            orderBy: { createdAt: "asc" },
            select: {
              id: true,
              fileName: true,
              mimeType: true,
              sizeBytes: true,
              objectKey: true,
              checksum: true,
            },
          },
        },
      },
    },
  });
  if (!run) throw new Error("GenerationRun input attachments are unavailable.");
  const selected = run.inputMessage.attachments.filter((attachment) => {
    if (input.exactAttachmentId !== undefined) {
      return attachment.id === input.exactAttachmentId && !!attachment.checksum;
    }
    return requested.size === 0
      || requested.has(attachment.id)
      || requested.has(attachment.fileName)
      || requested.has(`/workspace/inputs/${sanitizeDownloadFileName(attachment.fileName)}`)
      || requested.has(buildSandboxAttachmentPath(attachment.id, attachment.fileName));
  });
  const loaded = await Promise.all(selected.map(async (attachment) => {
    if (!attachment.objectKey) {
      throw new Error(`Attachment ${attachment.id} has no trusted stored object.`);
    }
    const stored = await readArtifactObject(attachment.objectKey);
    if (typeof attachment.sizeBytes === "number" && stored.buffer.byteLength !== attachment.sizeBytes) {
      throw new Error(`Attachment ${attachment.id} size verification failed.`);
    }
    const checksum = createHash("sha256").update(stored.buffer).digest("hex");
    if (attachment.checksum && checksum !== attachment.checksum) {
      throw new Error(`Attachment ${attachment.id} checksum verification failed.`);
    }
    return {
      id: attachment.id,
      fileName: sanitizeDownloadFileName(attachment.fileName),
      sandboxFileName: buildSandboxAttachmentFileName(
        attachment.id,
        attachment.fileName,
      ),
      sandboxPath: buildSandboxAttachmentPath(
        attachment.id,
        attachment.fileName,
      ),
      mimeType: attachment.mimeType || stored.contentType || "application/octet-stream",
      sizeBytes: stored.buffer.byteLength,
      checksum,
      base64: stored.buffer.toString("base64"),
    };
  }));
  if (loaded.reduce((sum, attachment) => sum + attachment.sizeBytes, 0) > 20 * 1024 * 1024) {
    throw new Error("GenerationRun input attachments exceed the 20 MB sandbox transfer limit.");
  }
  return loaded;
}

export function buildSandboxAttachmentFileName(
  attachmentId: string,
  displayFileName: string,
) {
  const safeId = attachmentId
    .normalize("NFKC")
    .replace(/[^A-Za-z0-9_-]/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "")
    .slice(-64) || "file";
  const displayBaseName = displayFileName.trim().split(/[\\/]/u).pop() || "attachment";
  const extension = displayBaseName.match(/\.([A-Za-z0-9]{1,16})$/u)?.[1]
    ?.toLocaleLowerCase();
  return `attachment-${safeId}${extension ? `.${extension}` : ".bin"}`;
}

export function buildSandboxAttachmentPath(
  attachmentId: string,
  displayFileName: string,
) {
  return `/workspace/inputs/${buildSandboxAttachmentFileName(attachmentId, displayFileName)}`;
}

function sanitizeDownloadFileName(value: string) {
  const normalized = value.trim().split(/[\\/]/u).pop() || "attachment";
  return normalized
    .replace(/[\r\n"\\]/gu, "_")
    .slice(0, 180)
    || "attachment";
}

function publishedConfigurationSummary(snapshot: unknown) {
  if (!isJsonRecord(snapshot) || !isJsonRecord(snapshot.identity)) return {};
  const { displayName, roleSummary } = snapshot.identity;
  if (typeof displayName !== "string" || typeof roleSummary !== "string" ||
      typeof snapshot.publicMode !== "boolean" || typeof snapshot.groupActivation !== "string") return {};
  return { configuration: { name: displayName, description: roleSummary, publicMode: snapshot.publicMode, groupActivation: snapshot.groupActivation } };
}

export function publishedCreatorMatches(snapshot: unknown, owner: {displayName: string; accountDisplayName: string | null}) {
  if (!isJsonRecord(snapshot)) return false;
  const name = isJsonRecord(snapshot.identity) && typeof snapshot.identity.ownerName === "string"
    ? snapshot.identity.ownerName : owner.displayName;
  return name === (owner.accountDisplayName ?? owner.displayName);
}

export function publishedPreview(snapshot: unknown): RepresentativeOperationsSnapshot["publishedPreview"] {
  if (!isJsonRecord(snapshot) || !isJsonRecord(snapshot.identity)) return undefined;
  const {displayName, roleSummary, tone, avatarUrl} = snapshot.identity;
  if (typeof displayName !== "string" || typeof roleSummary !== "string" || typeof snapshot.publicMode !== "boolean") return undefined;
  const knowledge = isJsonRecord(snapshot.knowledge) ? snapshot.knowledge : {};
  const conversation = isJsonRecord(snapshot.conversation) ? snapshot.conversation : {};
  const settings = knowledgeSettingsSchema.safeParse(snapshot.knowledgeSettings);
  const documents = (items: unknown) => Array.isArray(items) ? items.flatMap(item =>
    isJsonRecord(item) && typeof item.title === "string" && typeof item.summary === "string"
      ? [{title:item.title, summary:item.summary, ...(typeof item.url === "string" ? {url:item.url} : {})}] : []) : [];
  return {
    ...(typeof snapshot.identity.ownerName === "string" ? {ownerName:snapshot.identity.ownerName} : {}),
    name: displayName, tagline: roleSummary, publicMode: snapshot.publicMode,
    tone: typeof tone === "string" ? tone : "", avatarUrl: typeof avatarUrl === "string" ? avatarUrl : null,
    handoffPrompt: typeof conversation.handoffPrompt === "string" ? conversation.handoffPrompt : "",
    knowledgePack: {
      identitySummary: typeof knowledge.identitySummary === "string" ? knowledge.identitySummary : "",
      materials: documents(knowledge.materials),
      policies: documents(knowledge.policies),
      faq: Array.isArray(knowledge.faq) ? knowledge.faq.flatMap(f =>
        isJsonRecord(f) && typeof f.id === "string" && typeof f.title === "string" && typeof f.summary === "string"
          ? [{id:f.id,title:f.title,summary:f.summary}] : []) : [],
    },
    ...(typeof conversation.handoffWindowHours === "number" ? {handoffWindowHours:conversation.handoffWindowHours} : {}),
    ...(Array.isArray(snapshot.knowledgeAssets) ? {fileIds:snapshot.knowledgeAssets.flatMap(item=>isJsonRecord(item)&&typeof item.assetId==="string"?[item.assetId]:[])} : {}),
    ...(settings.success ? {knowledgeSettings: settings.data} : {}),
    ...(Array.isArray(snapshot.identity.languages) ? {languages:snapshot.identity.languages.filter((v): v is string=>typeof v==="string")} : {}),
    ...(typeof snapshot.groupActivation==="string"?{groupActivation:snapshot.groupActivation}:{}),
    ...(isJsonRecord(snapshot.compute) && typeof snapshot.compute.enabled==="boolean"?{compute:{
      enabled:snapshot.compute.enabled,
      rows:Object.entries({...snapshot.compute,...(isJsonRecord(snapshot.compute.capabilityModes)?snapshot.compute.capabilityModes:{})})
        .filter(([k])=>["defaultPolicyMode","exec","read","write","process","browser","mcp","networkMode","networkAllowlist","filesystemMode","maxSessionMinutes","artifactRetentionDays"].includes(k))
        .map(([k,v]):[string,string]=>[k,Array.isArray(v)?v.filter(x=>typeof x==="string").join("、"):String(v??"")])
    }}:{}),
  };
}

const releaseAssetFields = {
  title: true, checksum: true, status: true, visibility: true,
  ownerId: true, archivedAt: true, processingVersion: true,
} as const;

type ReleaseAssetLink = { assetId: string; reviewStatus: KnowledgeAssetReviewStatus;
  asset: Prisma.KnowledgeAssetGetPayload<{ select: typeof releaseAssetFields }> };

function knowledgeBlockReason({ assetId, asset, reviewStatus }: ReleaseAssetLink, ownerId: string, valid: Set<string>): KnowledgeBlockReason | null {
  if (asset.ownerId !== ownerId || !publishedAssetVisibilities.includes(asset.visibility)) return "restricted";
  if (asset.archivedAt || asset.status === "ARCHIVED") return "archived";
  if (asset.status !== KnowledgeAssetStatus.READY) return asset.status === "PROCESSING" ? "processing" : "failed";
  if (reviewStatus !== KnowledgeAssetReviewStatus.APPROVED) return reviewStatus === "PENDING" ? "pending" : "rejected";
  return !asset.checksum || !valid.has(assetId) ? "invalid" : null;
}
type KnowledgeBlockReason = "restricted" | "archived" | "processing" | "failed" | "pending" | "rejected" | "invalid";

async function unavailableKnowledge(db: Prisma.TransactionClient, ownerId: string, links: ReleaseAssetLink[]) {
  const valid = await knowledgeContentIds(db, ownerId, links.map(l => l.assetId));
  return links.flatMap(link => {
    const reason = knowledgeBlockReason(link, ownerId, valid);
    return reason ? [{ asset: link.asset, reason }] : [];
  });
}

export async function getRepresentativeOperationsSnapshot(
  input: {
    representativeSlug: string;
    ownerId?: string | null;
    includePublicationPreview?: boolean;
  },
): Promise<RepresentativeOperationsSnapshot | null> {
  const representativeSlug = input.representativeSlug.trim();
  const ownerId = input.ownerId?.trim();
  if (!representativeSlug) return null;

  if (!process.env.DATABASE_URL?.trim()) {
    if (ownerId) {
      throw new Error("Representative operations are temporarily unavailable.");
    }
    return buildDemoRepresentativeOperations(representativeSlug);
  }

  try {
    const representative = await prisma.representative.findFirst({
      where: {
        slug: representativeSlug,
        ...(ownerId ? { ownerId } : {}),
      },
      include: {
        // Owner dialog needs the published revision even outside the preview page.
        // Only return the preview profile when explicitly requested below.
        activeVersion: { select: { id: true, versionNumber: true, snapshot: true } },
        runtimePolicyOverlays: { where: { enabled: true }, select: { enabled: true, priority: true, startsAt: true, expiresAt: true, payload: true } },
        owner: { select: { timezone: true, displayName: true, accountDisplayName: true, ...ownerPermissionSelect } },
        versions: { orderBy: { versionNumber: "desc" }, select: {
          id: true, versionNumber: true, changeSummary: true, publishedBy: true, publishedAt: true,
          workspaceVersion: { select: { currentId: true, publishedId: true } },
        } },
        channelBindings: { orderBy: { kind: "asc" } },
        knowledgeAssetLinks: { where: { enabled: true }, select: { assetId: true, reviewStatus: true, asset: { select: releaseAssetFields } } },
        skillPackLinks: {
          where: { enabled: true },
          include: {
            skillPack: true,
            workspaceInstall: {
              include: {
                releases: {
                  where: { status: WorkspaceSkillReleaseStatus.INSTALLED },
                  orderBy: { adoptedAt: "desc" },
                  take: 1,
                },
              },
            },
            mcpBindings: { select: { enabled: true } },
          },
        },
        knowledgePack: true,
        _count: { select: { conversations: true, handoffRequests: true } },
      },
    });
    if (!representative) return null;

    const blocked = await unavailableKnowledge(prisma, representative.ownerId, representative.knowledgeAssetLinks);
    const blockers = blocked.map(({ asset, reason }) => asset.ownerId === ownerId
      ? { title: asset.title, version: asset.processingVersion, reason }
      : { title: "—", version: null, reason: "restricted" as const });
    const version = representative.activeVersion;
    // WorkbenchRetrieval already reports consent and pending sync. Only
    // report projection counts after this exact release has been authorized.
    const index = ownerId && version && (!representative.id.startsWith("onboarding-") ||
      (representative.openvikingEnabled && representative.openvikingAutoRecall &&
        await currentWorkbenchRetrieval(prisma, representative.id, version.id)))
      ? await (await import("./openviking")).getPublishedKnowledgeReadiness({
      representative, publishedVersionId: version.id, snapshot: version.snapshot,
    }) : null;
    const titles = new Map(representative.knowledgeAssetLinks.filter(l => l.asset.ownerId === ownerId)
      .map(l => ["knowledge/" + l.assetId + ".md", l.asset.title]));
    const readiness = buildRepresentativeReadiness({
      agentBehavior: representative.agentBehavior,
      displayName: representative.displayName,
      roleSummary: representative.roleSummary,
      tone: representative.tone,
      publicMode: readAccessDraft(representative.workspaceAccessDraft)?.publicMode ?? representative.publicMode,
      humanInLoop: representative.humanInLoop,
      handoffPrompt: normalizeRepresentativeHandoffPrompt(representative.handoffPrompt),
      knowledgeCount: representative.knowledgeAssetLinks.length,
      knowledgeBlocked: !!blocked.length,
      knowledgePackItemCount: countKnowledgePackItems(representative.knowledgePack),
      channelCount: representative.channelBindings.length,
      enabledSkillCount: representative.skillPackLinks.length,
      skillIssueCount: countRepresentativeSkillIssues(representative.skillPackLinks),
    });

    const web = representative.channelBindings.find(binding => binding.kind === "WEB");
    const publicWebAvailable = resolveChannelAvailability({
      channel: "web",
      lifecycleState: representative.lifecycleState,
      activeVersionId: representative.activeVersionId,
      publicMode: representative.publicMode,
      binding: web ? {...web, legacyStatus: web.status} : null,
      overlays: representative.runtimePolicyOverlays.map(overlay => ({
        ...overlay, payload: isJsonRecord(overlay.payload) ? overlay.payload : {},
      })),
    }).available;
    // Keep all revision IDs for restore, but never bring historical documents
    // or skill bodies into the dashboard just to display a version label.
    const summaries = ownerId && representative.id.startsWith("onboarding-") && representative.versions.length
      ? await prisma.$queryRaw<Array<{ id: string; summary: unknown }>>`
          SELECT v.id, jsonb_build_object(
            'identity', jsonb_build_object('displayName', v.snapshot #> '{identity,displayName}',
              'roleSummary', v.snapshot #> '{identity,roleSummary}'),
            'publicMode', v.snapshot -> 'publicMode', 'groupActivation', v.snapshot -> 'groupActivation'
          ) AS summary
          FROM "RepresentativeVersion" v JOIN "Representative" r ON r.id = v."representativeId"
          WHERE r.id = ${representative.id} AND r."ownerId" = ${ownerId}
          ORDER BY v."versionNumber" DESC LIMIT 20
        ` : [];
    const configurations = new Map(summaries.map(v => [v.id, publishedConfigurationSummary(v.summary)]));
    const preview = input.includePublicationPreview && publishedPreview(representative.activeVersion?.snapshot);
    return {
      ...(representative.id.startsWith("onboarding-") ? {
        publicationRestriction: workbenchPublicationRestriction(), publicWebAvailable,
        ...(input.includePublicationPreview && ownerId ? {
          publicationPricing: await readPublicationPricing({ ownerId, representativeSlug }, representative.owner),
        } : {}),
        canAuthorizeKnowledgeSync: !!ownerId && representative.openvikingEnabled && publishedVersionSyncAllowed()
          && hasOwnerOrganizationPermission(representative.owner, "canManagePolicies"),
      } : {}),
      ...(isJsonRecord(representative.activeVersion?.snapshot) && typeof representative.activeVersion.snapshot.workbenchDraftRevision === "number" ? {publishedDraftRevision: representative.activeVersion.snapshot.workbenchDraftRevision} : {}),
      ...(representative.activeVersion && representative.id.startsWith("onboarding-") ? {
        creatorChanged: !publishedCreatorMatches(representative.activeVersion.snapshot, representative.owner),
      } : {}),
      ...(preview ? {publishedPreview: {ownerName: representative.owner.displayName, ...preview}} : {}),
      representative: {
        id: representative.id,
        slug: representative.slug,
        displayName: representative.displayName,
        roleSummary: representative.roleSummary,
        lifecycleState: representative.lifecycleState.toLowerCase() as RepresentativeOperationsSnapshot["representative"]["lifecycleState"],
        publicMode: readAccessDraft(representative.workspaceAccessDraft)?.publicMode ?? representative.publicMode,
        ...(representative.activeVersion
          ? { activeVersion: representative.activeVersion.versionNumber }
          : {}),
        timeZone: normalizeIanaTimeZone(representative.owner.timezone),
        updatedAt: representative.updatedAt.toISOString(),
      },
      readiness,
      ...(blockers.length ? { knowledgeBlockers: blockers } : {}),
      ...(index ? { publicIndex: { status: index.status, expected: index.expected, projected: index.projected,
        missing: index.missingKeys.map(key => titles.get(key) ?? key.split("/")[0]!) } } : {}),
      channels: representative.channelBindings.map((binding) => ({
        kind: binding.kind.toLowerCase() as "web" | "matrix" | "telegram",
        status: binding.status.toLowerCase(),
        ...(binding.externalUserId ? { externalUserId: binding.externalUserId } : {}),
        ...(binding.lastError ? { lastError: binding.lastError } : {}),
      })),
      versions: representative.versions.map((version) => ({
        ...configurations.get(version.id),
        id: version.id,
        versionNumber: version.versionNumber,
        ...(version.changeSummary ? { changeSummary: version.changeSummary } : {}),
        ...(version.publishedBy ? { publishedBy: version.publishedBy } : {}),
        publishedAt: version.publishedAt.toISOString(),
        ...(ownerId && version.workspaceVersion ? {
          currentSnapshotId: version.workspaceVersion.currentId, publishedSnapshotId: version.workspaceVersion.publishedId,
        } : {}),
        ...(version.id === representative.activeVersion?.id && representative.openvikingLastSyncStatus
          ? { syncStatus: representative.openvikingLastSyncStatus } : {}),
        active: version.id === representative.activeVersion?.id,
      })),
      metrics: {
        conversations: representative._count.conversations,
        knowledgeAssets: representative.knowledgeAssetLinks.length,
        enabledSkills: representative.skillPackLinks.length,
        openHandoffs: representative._count.handoffRequests,
      },
    };
  } catch (error) {
    if (isConversationPlatformUnavailable(error)) {
      if (ownerId) {
        throw new Error("Representative operations are temporarily unavailable.");
      }
      return buildDemoRepresentativeOperations(representativeSlug);
    }
    throw error;
  }
}

/** Called by the clarification transaction after it authorizes and locks the preparation. */
export async function queueClarificationRetryInTransaction(
  tx: Prisma.TransactionClient,
  input: { representativeSlug: string; sourceIdentityLinkId?: string },
  message: Message,
  retry: ClarificationRetryBinding,
) {
  if (!message.text || message.redactedAt || message.id !== retry.answerMessageId) {
    throw new Error("Clarification retry requires a visible answer.");
  }
  return acceptConversationInput({
    ...input,
    conversationId: message.conversationId,
    text: message.text,
    clientMessageId: message.clientMessageId ?? message.id,
    channel: "web",
  }, tx, { message, retry });
}

// Web conversations created before the binding foreign key was populated
// must still obey this representative's live Web channel, even on retry.
const webAdmissionSelect = { where: { kind: RepresentativeChannelKind.WEB },
  select: { id: true, status: true, desiredState: true, healthStatus: true } } as const;
function webAdmission(row: { id: string; status: string; desiredState: string; healthStatus: string } | undefined,
  boundId: string | null | undefined) {
  if (!row || (boundId && row.id !== boundId)) return null;
  return { legacyStatus: row.status, desiredState: row.desiredState, healthStatus: row.healthStatus };
}

async function validQueuedSelection(tx: Prisma.TransactionClient, text: string, representativeId: string,
  versionId: string | null | undefined, snapshotId: string | null, allowRefresh: boolean) {
  if (!text.startsWith("$@")) return true;
  if (!versionId) return false;
  const version = await tx.representativeVersion.findFirst({
    where: { id: versionId, representativeId, status: "PUBLISHED" },
    select: { snapshot: true, representative: { select: { ownerId: true } } },
  });
  if (!version) return false;
  const pins = [...indexClawHubPins(version.snapshot).pins.values()];
  const choice = parseClawHubSkillSelection(text, pins, versionId, snapshotId ?? undefined);
  if (choice.kind !== "explicit") return false;
  const selected = choice.selectedSkill;
  const matches = pins.filter(pin => pin.slug === selected.id && pin.version === selected.version
    && pin.contentDigest === selected.contentDigest);
  return matches.length === 1 && authorizedSkillSelection(tx, {
    ownerId: version.representative.ownerId, representativeId,
  }, matches[0]!, allowRefresh);
}

export async function acceptInboundConversationMessage(
  input: AcceptInboundMessageInput,
  existingTransaction?: Prisma.TransactionClient,
) {
  if (existingTransaction || input.channel === "web" || !input.text.trimStart().startsWith("$@")) {
    return acceptConversationInput(input, existingTransaction);
  }
  return withSkillSelectionRefresh(refresh => acceptConversationInput(input, undefined, undefined, refresh));
}

async function acceptConversationInput(
  input: AcceptInboundMessageInput,
  existingTransaction?: Prisma.TransactionClient,
  reusedAnswer?: { message: Message; retry: ClarificationRetryBinding },
  allowRefresh = false,
) {
  const text = input.text.trim();
  const attachments = validateInboundConversationPayload({ ...input, text });
  const inboundOccurredAt = resolveInboundMessageOccurredAt(input);

  const accept = async (tx: Prisma.TransactionClient) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))`;
    const conversation = await tx.conversation.findFirst({
      where: { id: input.conversationId, representative: { slug: input.representativeSlug } },
      include: {
        representative: {
          select: {
            id: true,
            accessMode: true,
            freeReplyLimit: true,
            activeVersion: versionMapping,
            activeVersionId: true,
            lifecycleState: true,
            publicMode: true,
            channelBindings: webAdmissionSelect,
            runtimePolicyOverlays: {
              where: { enabled: true },
              select: {
                enabled: true,
                priority: true,
                startsAt: true,
                expiresAt: true,
                payload: true,
              },
            },
          },
        },
        episodes: { orderBy: { sequence: "desc" }, take: 1,
          include: { representativeVersion: versionMapping } },
        messages: { where: { clientMessageId: input.clientMessageId }, take: 1,
          include: { attachments: { orderBy: { objectKey: "asc" } } } },
        channelBindings: {
          include: {
            representativeBinding: {
              select: {
                status: true,
                desiredState: true,
                healthStatus: true,
                connectionId: true,
                externalUserId: true,
                telegramBotConnectionId: true,
                endpointAssignmentRevision: true,
                endpointLifecycleRevision: true,
                telegramBotConnection: {
                  select: {
                    id: true,
                    botId: true,
                    status: true,
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!conversation) throw new Error("Conversation not found.");

    const normalizedChannel = normalizeChannel(input.channel ?? null);
    const channelKind = mapChannelKind(input.channel);
    const binding = conversation.channelBindings.find((item) => item.kind === channelKind);
    const availability = resolveChannelAvailability({
      channel: normalizedChannel,
      lifecycleState: conversation.representative.lifecycleState,
      activeVersionId: conversation.representative.activeVersionId,
      publicMode: conversation.representative.publicMode,
      binding: normalizedChannel === "web"
        ? binding && webAdmission(conversation.representative.channelBindings?.[0], binding.representativeBindingId) || null
        : binding?.representativeBinding ? {
            legacyStatus: binding.representativeBinding.status,
            desiredState: binding.representativeBinding.desiredState,
            healthStatus: binding.representativeBinding.healthStatus,
          } : null,
      ...(normalizedChannel === "telegram" && binding
        ? {
            telegramEndpoint: {
              conversationConnectionId: binding.connectionId,
              representativeConnectionId:
                binding.representativeBinding?.connectionId,
              conversationRepresentativeAssignmentRevision:
                binding.representativeAssignmentRevision,
              representativeAssignmentRevision:
                binding.representativeBinding
                  ?.endpointAssignmentRevision,
              representativeTelegramBotConnectionId:
                binding.representativeBinding?.telegramBotConnectionId,
              representativeTelegramBot:
                binding.representativeBinding?.telegramBotConnection,
            },
          }
        : {}),
      ...(normalizedChannel === "matrix" && binding
        ? {
            matrixEndpoint: {
              conversationRepresentativeMatrixUserId:
                readMatrixRepresentativeUserId(binding.metadata),
              representativeMatrixUserId:
                binding.representativeBinding?.externalUserId,
              conversationRepresentativeAssignmentRevision:
                binding.representativeAssignmentRevision,
              representativeAssignmentRevision:
                binding.representativeBinding
                  ?.endpointAssignmentRevision,
            },
          }
        : {}),
      overlays: (conversation.representative.runtimePolicyOverlays ?? []).map((overlay) => ({
        ...overlay,
        payload: isJsonRecord(overlay.payload) ? overlay.payload : {},
      })),
    });
    if (!availability.available) {
      throw new ChannelUnavailableError(availability.code);
    }
    if (input.channel === "matrix") {
      const matrixBindingSafe = binding
        ? await lockAndVerifyMatrixDirectBinding(tx, {
            id: binding.id,
            externalConversationId: binding.externalConversationId,
          })
        : false;
      if (!matrixBindingSafe) {
        throw new ChannelUnavailableError(
          "matrix_private_room_not_verified",
        );
      }
    }

    const ingressIdentityProvenance =
      await resolveAndLockIngressIdentityProvenance(tx, {
        sourceChannel: channelKind,
        audienceIdentityId: conversation.audienceIdentityId,
        senderId: input.senderId ?? null,
        connectionId: binding?.connectionId ?? null,
        webIdentityLinkId: input.sourceIdentityLinkId ?? null,
      });
    if (
      (normalizedChannel === "matrix" || normalizedChannel === "telegram")
      && !ingressIdentityProvenance
    ) {
      throw new ChannelUnavailableError(
        "identity_provenance_invalid",
      );
    }
    if (
      normalizedChannel === "web"
      && input.sourceIdentityLinkId
      && !ingressIdentityProvenance
    ) {
      throw new ChannelUnavailableError(
        "identity_provenance_invalid",
      );
    }

    const runKey = reusedAnswer
      ? clarificationRetryRunKey(conversation.id, reusedAnswer.retry.preparationId, reusedAnswer.retry.revision - 1)
      : `reply:${conversation.id}:${input.clientMessageId}`;
    if (reusedAnswer && !readClarificationRetryBinding({
      conversationId: conversation.id, inputMessageId: reusedAnswer.message.id,
      idempotencyKey: runKey, contextSnapshot: { clarificationRetry: reusedAnswer.retry },
    }, reusedAnswer.message)) throw new Error("Invalid clarification retry binding.");
    const existingRun = await tx.generationRun.findUnique({
      where: { idempotencyKey: runKey },
      include: { inputMessage: true },
    });
    // During takeover there is a durable inbound message but no generation.
    // A provider retry after handback must not turn that old message into a
    // new command. The conversation lock covers both the lookup and insert.
    const received = !reusedAnswer ? conversation.messages?.[0] : undefined;
    if (input.replayOnly && !received) {
      throw new ConversationIngressValidationError("skill_selection_unavailable", 409);
    }
    const originalMessage = reusedAnswer?.message ?? existingRun?.inputMessage ?? received;
    if (originalMessage && (
      originalMessage.sourceIdentityLinkId !== (ingressIdentityProvenance?.sourceIdentityLinkId ?? null)
      || originalMessage.sourceIdentityConnectionProofId !== (ingressIdentityProvenance?.sourceIdentityConnectionProofId ?? null)
    )) {
      throw new ChannelUnavailableError("identity_provenance_invalid");
    }
    if (received) {
      const fileIdentity = (file: {
        fileName: string; sizeBytes?: number | null; checksum?: string | null; mimeType?: string | null;
        objectKey?: string | null; externalUrl?: string | null;
      }) => JSON.stringify([file.fileName, file.mimeType, file.sizeBytes, file.checksum || file.objectKey, file.externalUrl]);
      // Web retries upload into a fresh temporary namespace. Match file
      // contents and labels, not the temporary storage key. Provider edits
      // have their own watermark; replaying the original must not undo one.
      const webConflict = normalizedChannel === "web" && (received.text !== text
        || JSON.stringify(received.attachments.map(fileIdentity)) !== JSON.stringify(attachments.map(fileIdentity)));
      if (webConflict || received.senderType !== MessageSenderType.AUDIENCE || received.redactedAt
        || received.senderId !== (input.senderId ?? null)
        || received.externalMessageId !== (input.externalMessageId ?? null)
        || received.channelBindingId !== (binding?.id ?? null)
        || (existingRun && received.id !== existingRun.inputMessageId)) {
        throw new ConversationIngressValidationError("消息编号已使用，请先刷新并确认原消息，再重新发送。", 409);
      }
      if (!existingRun) {
        return { message: received, run: null, heldForOperator: true, walletReservation: null, replayed: true };
      }
    }
    if (existingRun) {
      return {
        message: existingRun.inputMessage,
        run: existingRun,
        heldForOperator: false,
        walletReservation: null,
        replayed: true,
      };
    }

    const latestEpisode = conversation.episodes[0];
    const { latestState, action, shouldAdvancePublishedVersion } = planInboundEpisodeVersion(
      latestEpisode, conversation.representative.activeVersionId,
    );
    const shouldQueueAi =
      action !== "hold_for_operator" && input.queueGeneration !== false;
    if (reusedAnswer && !shouldQueueAi) {
      return { message: reusedAnswer.message, run: null, heldForOperator: true, walletReservation: null, replayed: false };
    }
    const startEpisode = !latestEpisode || shouldAdvancePublishedVersion || action === "start_new_episode";
    const chosenVersion = startEpisode ? conversation.representative.activeVersionId : latestEpisode.representativeVersionId;
    const workspaceSnapshotId = startEpisode || shouldQueueAi ? await pinForGeneration(tx, {
      representativeId: conversation.representative.id,
      versionId: chosenVersion,
      mapping: startEpisode ? conversation.representative.activeVersion : latestEpisode.representativeVersion,
      ...(reusedAnswer ? { retry: { conversationId: conversation.id, messageId: reusedAnswer.message.id } } : {}),
    }) : null;
    if (shouldQueueAi && !startEpisode && latestEpisode.workspaceSnapshotId && !workspaceSnapshotId) {
      throw new InvalidWorkspacePin();
    }
    // The public catalog may have changed after the web preflight. Recheck
    // the exact menu choice before persisting the message or reserving credit.
    if (shouldQueueAi && !await validQueuedSelection(tx, text, conversation.representative.id,
      chosenVersion, workspaceSnapshotId, allowRefresh)) {
      throw new ConversationIngressValidationError("skill_selection_unavailable", 409);
    }
    let episode: Omit<NonNullable<typeof latestEpisode>, "representativeVersion"> | undefined = latestEpisode;
    if (episode && startEpisode) await closeV2Episode(tx, conversation.id, episode.id);
    if (episode && shouldAdvancePublishedVersion) {
      assertConversationEpisodeTransition(latestState, "resolved");
      await tx.conversationEpisode.update({
        where: { id: episode.id },
        data: {
          status: ConversationEpisodeStatus.RESOLVED,
          endedAt: inboundOccurredAt,
          resolutionReason: "representative_version_updated",
        },
      });
      episode = await tx.conversationEpisode.create({
        data: {
          conversationId: conversation.id,
          representativeVersionId: conversation.representative.activeVersionId,
          ...(workspaceSnapshotId ? { workspaceSnapshotId } : {}),
          sequence: episode.sequence + 1,
          status: ConversationEpisodeStatus.ACTIVE,
        },
      });
    } else if (!episode || action === "start_new_episode") {
      episode = await tx.conversationEpisode.create({
        data: {
          conversationId: conversation.id,
          representativeVersionId: conversation.representative.activeVersionId,
          ...(workspaceSnapshotId ? { workspaceSnapshotId } : {}),
          sequence: (latestEpisode?.sequence ?? 0) + 1,
          status: ConversationEpisodeStatus.ACTIVE,
        },
      });
    } else if (action === "reopen") {
      episode = await tx.conversationEpisode.update({
        where: { id: episode.id },
        data: { status: ConversationEpisodeStatus.ACTIVE, endedAt: null },
      });
    } else if (shouldQueueAi && latestState === "waiting_user") {
      assertConversationEpisodeTransition(latestState, "active");
      episode = await tx.conversationEpisode.update({
        where: { id: episode.id },
        data: { status: ConversationEpisodeStatus.ACTIVE },
      });
    }

    let billingMode:
      | "free"
      | "service_credit"
      | "service_credit_pending"
      | null = null;
    let accessPolicySnapshot: GenerationAccessPolicySnapshot | null = null;
    let effectiveFreeRepliesUsed = conversation.freeRepliesUsed;
    if (shouldQueueAi) {
      const accessMode = conversation.representative.accessMode
        ?? input.walletBilling?.accessMode
        ?? RepresentativeAccessMode.TRIAL_THEN_CREDITS;
      const configuredFreeReplyLimit = Number.isSafeInteger(
        conversation.representative.freeReplyLimit,
      )
        ? conversation.representative.freeReplyLimit
        : input.walletBilling?.freeReplyLimit ?? 0;
      const effectiveFreeReplyLimit = resolveEffectiveFreeReplyLimit(
        accessMode,
        configuredFreeReplyLimit,
      );
      accessPolicySnapshot = { accessMode, effectiveFreeReplyLimit };

      // Telegram and Matrix do not carry web-wallet coordinates. Their worker
      // still authorizes this pinned policy against canonical service
      // entitlements, even though ingress cannot make a wallet reservation.
      if (input.walletBilling) {
        if (
          input.walletBilling.representativeId
          !== conversation.representative.id
        ) {
          throw new Error(
            "Wallet billing representative does not match the conversation.",
          );
        }

        if (accessMode === RepresentativeAccessMode.FREE) {
          billingMode = "free";
        } else if (accessMode === RepresentativeAccessMode.CREDITS_ONLY) {
          billingMode = "service_credit";
        } else {
          const freeInFlight = await countFreeRepliesInFlight(tx, conversation.id);
          effectiveFreeRepliesUsed = conversation.freeRepliesUsed + freeInFlight;
          billingMode =
            effectiveFreeRepliesUsed >= effectiveFreeReplyLimit!
              ? "service_credit"
              : "free";
        }
      }
    }
    const createdAt = inboundOccurredAt;
    const message = reusedAnswer?.message ?? await tx.message.upsert({
      where: {
        conversationId_clientMessageId: {
          conversationId: conversation.id,
          clientMessageId: input.clientMessageId,
        },
      },
      create: {
        conversationId: conversation.id,
        episodeId: episode.id,
        ...(binding ? { channelBindingId: binding.id } : {}),
        ...(ingressIdentityProvenance
          ? {
              sourceIdentityLinkId:
                ingressIdentityProvenance.sourceIdentityLinkId,
              sourceIdentityConnectionProofId:
                ingressIdentityProvenance.sourceIdentityConnectionProofId,
            }
          : {}),
        senderType: MessageSenderType.AUDIENCE,
        ...(input.senderId ? { senderId: input.senderId } : {}),
        ...(input.senderDisplayName ? { senderDisplayName: input.senderDisplayName } : {}),
        contentType: MessageContentType.TEXT,
        text,
        clientMessageId: input.clientMessageId,
        ...(input.externalMessageId ? { externalMessageId: input.externalMessageId } : {}),
        ...(
          (normalizedChannel === "matrix" || normalizedChannel === "telegram")
          && binding?.representativeBinding
          && binding.representativeBinding.endpointLifecycleRevision > 0
            ? {
                channelLifecycleRevision:
                  binding.representativeBinding.endpointLifecycleRevision,
              }
            : {}
        ),
        // QUEUED describes work that a generation worker still needs to
        // claim. When a human already owns the episode there is no generation
        // run to claim: the inbound message is durably saved for the operator
        // and is therefore already SENT.
        deliveryStatus: shouldQueueAi
          ? MessageDeliveryStatus.QUEUED
          : MessageDeliveryStatus.SENT,
        retentionExpiresAt: buildMessageRetentionExpiry(createdAt),
        createdAt,
        ...(attachments.length
          ? {
              attachments: {
                create: attachments,
              },
            }
          : {}),
      },
      update: {},
    });

    const handoffReceipt = normalizedChannel === "web" && input.queueGeneration === false
      && input.controlAction === "request_handoff";
    const privateClarification = normalizedChannel === "web" && input.controlAction === "clarification_answer";
    if (!reusedAnswer && !handoffReceipt && !privateClarification) {
      if (conversation.representative.id.startsWith("onboarding-") && message.text && !message.redactedAt) {
        await recordCommercialLead(tx, {
          representativeId: conversation.representative.id,
          contactId: conversation.contactId,
          conversationId: conversation.id,
          episodeId: message.episodeId,
          messageId: message.id,
          text: message.text,
        });
      }
      if (normalizedChannel === "matrix" || normalizedChannel === "telegram") {
        await activateCurrentMemoryChannelDisclosureAfterMessage(tx, {
          representativeId: conversation.representative.id,
          contactId: conversation.contactId,
          conversationId: conversation.id,
          messageId: message.id,
          channel: normalizedChannel,
        });
      }
      if (isDeterministicContactMemoryDeleteCommand(text)) {
        await requestAutomaticContactChannelMemoryDeletionInTransaction(tx, {
          representativeId: conversation.representative.id,
          contactId: conversation.contactId,
          sourceChannel: channelKind,
          sourceMessageId: message.id,
          sourceHash: createHash("sha256").update(text).digest("hex"),
          occurredAt: new Date(),
        });
      } else if (!resolveDeterministicContactMemorySharingCommand(text)) {
        await enqueueInboundMessageMemoryExtraction(tx, {
          representativeId: conversation.representative.id,
          contactId: conversation.contactId,
          conversationId: conversation.id,
          messageId: message.id,
          channel: normalizedChannel,
        });
      }
    }

    let run = shouldQueueAi
      ? await tx.generationRun.upsert({
          where: { idempotencyKey: runKey },
          create: {
            conversationId: conversation.id,
            episodeId: episode.id,
            inputMessageId: message.id,
            representativeVersionId: episode.representativeVersionId,
            ...(workspaceSnapshotId ? { workspaceSnapshotId } : {}),
            status: GenerationRunStatus.QUEUED,
            idempotencyKey: runKey,
            // Select the agent under the worker lease. A PI protocol here would
            // incorrectly make a never-executed request look like pinned PI work.
            contextSnapshot: reusedAnswer ? { clarificationRetry: reusedAnswer.retry } :
              normalizedChannel === "web" && ingressIdentityProvenance && input.v2ApprovalAuth
                ? { v2ApprovalAuth: input.v2ApprovalAuth } : {},
            ...(accessPolicySnapshot
              ? {
                  runtimePolicySnapshot: {
                    ...(billingMode ? { billingMode } : {}),
                    ...accessPolicySnapshot,
                  },
                }
              : {}),
          },
          update: {},
        })
      : null;

    if (run) {
      let reservedUsage: AgentUsageChargeSnapshot | null = null;
      if (billingMode === "service_credit") {
        if (!input.walletBilling) {
          throw new Error(
            "Service-credit billing requires server-owned wallet coordinates.",
          );
        }
        if (!conversation.audienceIdentityId) {
          throw new Error(
            "Paid conversation does not have a canonical audience identity.",
          );
        }
        try {
          const reservation = await reserveConversationWalletUsage(
            {
              externalUserId: input.walletBilling.externalUserId,
              audienceIdentityId: conversation.audienceIdentityId,
              representativeId: conversation.representative.id,
              conversationId: conversation.id,
              generationRunId: run.id,
              tokenAmount: input.walletBilling.tokenAmount,
              ...(input.walletBilling.currency
                ? { currency: input.walletBilling.currency }
                : {}),
              idempotencyKey: input.walletBilling.idempotencyKey,
            },
            tx as unknown as UsageChargeClient,
          );
          reservedUsage = reservation.usageCharge;
        } catch (error) {
          if (error instanceof InsufficientAgentUsageCreditsError) {
            // V2 requires service admission before any model/tool selection.
            // Throw inside the transaction so neither the run nor its outbox
            // survives an exhausted-credit request.
            throw new ServiceCreditRequiredError(effectiveFreeRepliesUsed);
          } else {
            throw error;
          }
        }
        if (reservedUsage) {
          billingMode = "service_credit";
        }
        run = await tx.generationRun.update({
          where: { id: run.id },
          data: {
            runtimePolicySnapshot: {
              billingMode,
              ...accessPolicySnapshot,
              ...(reservedUsage
                ? {
                    walletReservation: {
                      usageChargeId: reservedUsage.id,
                      tokenAmount: reservedUsage.reservedTokenAmount,
                    },
                  }
                : {}),
            },
          },
        });
      }
      // No returned row is needed. Avoid a read-before-insert in this serializable transaction.
      await tx.outboxEvent.createMany({
        skipDuplicates: true,
        data: {
          conversationId: conversation.id,
          aggregateType: "generation_run",
          aggregateId: run.id,
          eventType: generationEvent(run.workspaceSnapshotId),
          ...(binding?.transport ? { transport: binding.transport } : {}),
          ...(binding?.sourceProvider
            ? { sourceProvider: binding.sourceProvider }
            : {}),
          ...(binding?.connectionId
            ? { connectionId: binding.connectionId }
            : {}),
          payload: { runId: run.id, conversationId: conversation.id, messageId: message.id,
            ...(run.workspaceSnapshotId ? { workspaceSnapshotId: run.workspaceSnapshotId } : {}) },
          idempotencyKey: `generation.requested:${run.id}`,
        },
      });

      await tx.conversation.update({
        where: { id: conversation.id },
        data: {
          activeEpisodeId: episode.id,
          state: "AI_QUEUED",
          ...(!reusedAnswer && !privateClarification ? { unreadCount: { increment: 1 }, lastMessageAt: createdAt } : {}),
        },
      });

      return {
        message,
        run,
        heldForOperator: false,
        walletReservation: reservedUsage,
        replayed: false,
      };
    }

    await tx.conversation.update({
      where: { id: conversation.id },
      data: {
        activeEpisodeId: episode.id,
        state:
          action === "hold_for_operator"
            ? latestState === "human_active"
              ? "HUMAN_ACTIVE"
              : "NEEDS_HUMAN"
            : run
              ? "AI_QUEUED"
              : conversation.state,
        ...(!privateClarification ? { unreadCount: { increment: 1 }, lastMessageAt: createdAt } : {}),
      },
    });

    return {
      message,
      run: null,
      heldForOperator: !shouldQueueAi,
      walletReservation: null,
      replayed: false,
    };
  };
  return existingTransaction
    ? accept(existingTransaction)
    : runConversationWriteTransaction(accept);
}

export async function assertConversationChannelDeliveryAvailable(input: {
  conversationId: string;
  channel: "web" | "matrix" | "telegram";
  senderMode?: "ai" | "operator" | "system";
  allowNeedsHumanDelivery?: boolean;
}) {
  const kind = mapChannelKind(input.channel);
  const conversation = await prisma.conversation.findUnique({
    where: { id: input.conversationId },
    select: {
      state: true,
      representative: {
        select: {
          lifecycleState: true,
          activeVersionId: true,
          publicMode: true,
          runtimePolicyOverlays: {
            where: { enabled: true },
            select: {
              enabled: true,
              priority: true,
              startsAt: true,
              expiresAt: true,
              payload: true,
            },
          },
        },
      },
      channelBindings: {
        where: { kind },
        take: 1,
        select: {
          metadata: true,
          connectionId: true,
          representativeAssignmentRevision: true,
          representativeBinding: {
            select: {
              status: true,
              desiredState: true,
              healthStatus: true,
              connectionId: true,
              externalUserId: true,
              telegramBotConnectionId: true,
              endpointAssignmentRevision: true,
              telegramBotConnection: {
                select: {
                  id: true,
                  botId: true,
                  status: true,
                },
              },
            },
          },
        },
      },
    },
  });
  if (!conversation) throw new Error("Conversation not found.");
  if (
    input.senderMode === "ai"
    && (
      conversation.state === "HUMAN_ACTIVE"
      || (
        conversation.state === "NEEDS_HUMAN"
        && !input.allowNeedsHumanDelivery
      )
    )
  ) {
    throw new ConversationAiDeliveryControlError();
  }
  const channelBinding = conversation.channelBindings[0];
  if (
    input.channel === "matrix"
    && (!channelBinding || !isMatrixDirectBindingSafe(channelBinding.metadata))
  ) {
    throw new ChannelUnavailableError("matrix_private_room_not_verified");
  }
  const binding = channelBinding?.representativeBinding;
  const availability = resolveChannelAvailability({
    channel: input.channel,
    lifecycleState: conversation.representative.lifecycleState,
    activeVersionId: conversation.representative.activeVersionId,
    publicMode: conversation.representative.publicMode,
    binding: binding
      ? {
          legacyStatus: binding.status,
          desiredState: binding.desiredState,
          healthStatus: binding.healthStatus,
        }
      : null,
    ...(input.channel === "telegram" && channelBinding
      ? {
          telegramEndpoint: {
            conversationConnectionId: channelBinding.connectionId,
            representativeConnectionId: binding?.connectionId,
            conversationRepresentativeAssignmentRevision:
              channelBinding.representativeAssignmentRevision,
            representativeAssignmentRevision:
              binding?.endpointAssignmentRevision,
            representativeTelegramBotConnectionId:
              binding?.telegramBotConnectionId,
            representativeTelegramBot: binding?.telegramBotConnection,
          },
        }
      : {}),
    ...(input.channel === "matrix" && channelBinding
      ? {
          matrixEndpoint: {
            conversationRepresentativeMatrixUserId:
              readMatrixRepresentativeUserId(channelBinding.metadata),
            representativeMatrixUserId: binding?.externalUserId,
            conversationRepresentativeAssignmentRevision:
              channelBinding.representativeAssignmentRevision,
            representativeAssignmentRevision:
              binding?.endpointAssignmentRevision,
          },
        }
      : {}),
    overlays: conversation.representative.runtimePolicyOverlays.map((overlay) => ({
      ...overlay,
      payload: isJsonRecord(overlay.payload) ? overlay.payload : {},
    })),
  });
  if (!availability.available) throw new ChannelUnavailableError(availability.code);
}

/**
 * Persists the worker's free-quota decision on the leased generation run so
 * Compute Broker can authorize the exact server-owned run without consulting
 * legacy contact unlock flags or trusting a client payload.
 */
export async function authorizeGenerationRunFreeUsage(input: {
  runId: string;
  outboxId: string;
  leaseAttempt: number;
  freeReplyLimit: number;
}) {
  if (
    !Number.isSafeInteger(input.freeReplyLimit)
    || input.freeReplyLimit < 0
  ) {
    throw new Error("freeReplyLimit must be a non-negative integer.");
  }
  return runConversationWriteTransaction(async (tx) => {
    const runScope = await tx.generationRun.findUnique({
      where: { id: input.runId },
      select: { conversationId: true },
    });
    if (!runScope) throw new Error("Generation run not found.");
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${runScope.conversationId}))
    `;
    await fenceGenerationWorkLease(tx, input);
    const run = await tx.generationRun.findUnique({
      where: { id: input.runId },
      select: {
        id: true,
        conversationId: true,
        runtimePolicySnapshot: true,
        conversation: { select: { freeRepliesUsed: true } },
      },
    });
    if (!run) throw new Error("Generation run not found.");
    if (run.conversationId !== runScope.conversationId) {
      throw new Error("Generation run conversation changed during free authorization.");
    }
    const snapshot =
      run.runtimePolicySnapshot
      && typeof run.runtimePolicySnapshot === "object"
      && !Array.isArray(run.runtimePolicySnapshot)
        ? run.runtimePolicySnapshot as Prisma.JsonObject
        : {};
    if (readGenerationWalletReservation(snapshot)) {
      throw new Error(
        "Wallet-authorized generation cannot be downgraded to free usage.",
      );
    }
    const billingMode = snapshot["billingMode"];
    // Older ingress persisted these unreserved runs. They may acquire paid
    // credits below the worker's admission gate, but can never become free.
    if (billingMode === "service_credit_pending") return false;
    if (
      typeof billingMode === "string"
      && billingMode !== "free"
    ) {
      throw new Error(
        `Generation billing mode ${billingMode} cannot be changed to free.`,
      );
    }
    const accessPolicy = readGenerationAccessPolicy(snapshot);
    if (accessPolicy?.accessMode === RepresentativeAccessMode.CREDITS_ONLY) {
      return false;
    }
    if (billingMode === "free") return true;

    if (accessPolicy?.accessMode === RepresentativeAccessMode.FREE) {
      await tx.generationRun.update({
        where: { id: run.id },
        data: {
          runtimePolicySnapshot: {
            ...snapshot,
            billingMode: "free",
          },
        },
      });
      return true;
    }

    const effectiveFreeReplyLimit =
      accessPolicy?.effectiveFreeReplyLimit ?? input.freeReplyLimit;

    const freeInFlight = await countFreeRepliesInFlight(tx, run.conversationId, run.id);
    if (
      run.conversation.freeRepliesUsed + freeInFlight
      >= effectiveFreeReplyLimit
    ) {
      return false;
    }
    await tx.generationRun.update({
      where: { id: run.id },
      data: {
        runtimePolicySnapshot: {
          ...snapshot,
          billingMode: "free",
        },
      },
    });
    return true;
  });
}

/**
 * Converts the currently leased generation into an MCP-only no-charge run.
 * Any ingress or worker reservation is released before the authoritative
 * snapshot is replaced. The `free` billing mode keeps Broker authorization
 * compatible; `usageExemptReason=mcp` prevents free-reply accounting when the
 * delegated task reaches a terminal state.
 */
export async function authorizeGenerationRunMcpNoCharge(input: {
  runId: string;
  outboxId: string;
  leaseAttempt: number;
}) {
  return runConversationWriteTransaction(async (tx) => {
    const runScope = await tx.generationRun.findUnique({
      where: { id: input.runId },
      select: { conversationId: true },
    });
    if (!runScope) throw new Error("Generation run not found.");
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${runScope.conversationId}))
    `;
    await fenceGenerationWorkLease(tx, input);
    const run = await tx.generationRun.findUnique({
      where: { id: input.runId },
      select: {
        id: true,
        runtimePolicySnapshot: true,
      },
    });
    if (!run) throw new Error("Generation run not found.");
    const snapshot =
      run.runtimePolicySnapshot
      && typeof run.runtimePolicySnapshot === "object"
      && !Array.isArray(run.runtimePolicySnapshot)
        ? run.runtimePolicySnapshot as Prisma.JsonObject
        : {};
    if (
      snapshot["billingMode"] === "free"
      && snapshot["usageExemptReason"] === "mcp"
      && !readGenerationWalletReservation(snapshot)
    ) {
      return { releasedWalletReservation: false };
    }

    await releaseConversationEntitlementByGenerationRunId(
      {
        generationRunId: run.id,
        reason: "mcp_generation_no_charge",
      },
      tx as unknown as ServiceEntitlementClient,
    );
    const walletReservation = readGenerationWalletReservation(snapshot);
    if (walletReservation) {
      await releaseConversationWalletUsage(
        {
          usageChargeId: walletReservation.usageChargeId,
          expectedGenerationRunId: run.id,
          reason: "mcp_generation_no_charge",
          idempotencyKey: `generation:${run.id}:mcp-no-charge`,
        },
        tx as unknown as UsageChargeClient,
      );
    }
    const {
      walletReservation: _walletReservation,
      billingFinalizedAt: _billingFinalizedAt,
      billingTransferredToGenerationRunId: _billingTransferredToGenerationRunId,
      walletReservationTransferredTo: _walletReservationTransferredTo,
      ...rest
    } = snapshot;
    await tx.generationRun.update({
      where: { id: run.id },
      data: {
        runtimePolicySnapshot: {
          ...rest,
          billingMode: "free",
          usageExemptReason: "mcp",
        },
      },
    });
    return { releasedWalletReservation: Boolean(walletReservation) };
  });
}

export async function completeInlineGenerationRun(input: {
  conversationId: string;
  runId: string;
  outboxId: string;
  leaseAttempt: number;
  replyText: string;
  senderDisplayName: string;
  intent?: string;
  deliveryKind?: GenerationDeliveryKind;
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  costCents?: number;
  runtimeOutcome?: GenerationRuntimeOutcome;
  /** Operational Pi lifecycle/timing evidence. It contains no hidden reasoning or raw tool payloads. */
  agentTrace?: GenerationAgentTrace;
  /** Ordered release digests, also retained for source-independent failure notices. */
  platformSystemRevisions?: string[];
  publicKnowledgeIncomplete?: true;
  publicSources?: PublicAnswerSource[];
  /** Final LF Markdown ranges; persisted atomically with the output message. */
  citationRanges?: PersistedCitationRangeInput[];
  showCitationNumbers?: true;
  publicExecution?: PublicExecutionCall[];
  suggestedActions?: PublicSuggestedAction[];
  turnTrace?: ConversationTurnTrace;
  completeOutbox?: boolean;
  countUsage: boolean;
  keepConversationQueued?: boolean;
  humanHandoff?: {
    reason: string;
    summary: string;
    kind?: string;
    priority?: number;
    source?: string;
  };
  entitlementReservation?: ConversationEntitlementReservation;
  replyFile?: { slug: string; format: "txt" | "md" };
  attachments?: Array<{
    fileName: string;
    mimeType?: string;
    sizeBytes?: number;
    artifactId: string;
    url: string;
  }>;
  memoryUse?:
    | {
        runId: string;
        outcome: "completed";
        injectedItemIds: string[];
        citedItemIds: string[];
      }
    | {
        runId: string;
        outcome: "generation_failed";
      };
  /** Platform-authored failure text with no dependency on recalled evidence. */
  evidenceIndependentSystemFailure?: {
    failureCode: string;
  };
  /** Representative-authored recovery text that does not use recalled evidence. */
  sourceIndependentPublicRecovery?: {
    reasonCode: string;
  };
}) {
  // Last pre-commit guard for all generation adapters. Reuse the original
  // lease and failure path without retaining model-provided side effects.
  if (containsToolProtocol(input.replyText)) {
    input = {
      conversationId: input.conversationId, runId: input.runId, outboxId: input.outboxId,
      leaseAttempt: input.leaseAttempt, senderDisplayName: input.senderDisplayName,
      replyText: TOOL_PROTOCOL_FAILURE_TEXT, countUsage: false, deliveryKind: "other_notice",
      ...(input.completeOutbox !== undefined ? { completeOutbox: input.completeOutbox } : {}),
      ...(input.memoryUse ? { memoryUse: { runId: input.memoryUse.runId, outcome: "generation_failed" } } : {}),
      sourceIndependentPublicRecovery: { reasonCode: "tool_protocol_output_blocked" },
    };
  }
  const replyText = input.citationRanges ? input.replyText : input.replyText.trim();
  if (!replyText.trim()) throw new Error("Reply text is required.");
  if (input.keepConversationQueued && input.humanHandoff) {
    throw new Error(
      "A generation run cannot queue another AI step while requesting human handoff.",
    );
  }
  if (
    input.evidenceIndependentSystemFailure
    && (input.countUsage || input.memoryUse?.outcome === "completed")
  ) {
    throw new Error(
      "A source-independent response cannot consume usage or cite recalled evidence.",
    );
  }
  if (
    input.sourceIndependentPublicRecovery
    && (
      input.countUsage
      || (
        input.memoryUse?.outcome === "completed"
        && (
          input.memoryUse.injectedItemIds.length > 0
          || input.memoryUse.citedItemIds.length > 0
        )
      )
    )
  ) {
    throw new Error(
      "A public recovery cannot consume usage or depend on injected evidence.",
    );
  }

  const queuedV2 = input.intent === "agent_v2" && input.completeOutbox === false && input.memoryUse?.outcome === "completed";
  const retryableKnowledgeLocks = queuedV2 ? [POSTGRES_LOCK_NOT_AVAILABLE] : [];
  const complete = async (tx: Prisma.TransactionClient, markWebAnswer?: () => void) => {
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))
    `;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.runId}))`;
    await fenceGenerationWorkLease(tx, input);
    const run = await tx.generationRun.findUnique({
      where: { id: input.runId },
      include: {
        outputMessage: true,
        inputMessage: {
          select: {
            id: true,
            channelLifecycleRevision: true,
            channelBinding: {
              select: {
                id: true,
                kind: true,
                externalConversationId: true,
                metadata: true,
                representativeAssignmentRevision: true,
                representativeBinding: {
                  select: {
                    externalUserId: true,
                    endpointAssignmentRevision: true,
                    endpointLifecycleRevision: true,
                  },
                },
              },
            },
          },
        },
        conversation: {
          select: {
            id: true,
            state: true,
            audienceIdentityId: true,
            representativeId: true,
            sourceChannel: true,
          },
        },
      },
    });
    if (!run) throw new Error("Generation run not found.");
    if (run.conversationId !== input.conversationId) {
      throw new Error("Generation run does not belong to the conversation.");
    }
    if (run.status === GenerationRunStatus.COMPLETED && run.outputMessage) {
      return { run, message: run.outputMessage };
    }
    if (run.status === GenerationRunStatus.CANCELED) {
      throw new Error("Generation run was canceled.");
    }
    const deferUsageFinalization =
      input.completeOutbox === false
      && input.countUsage;
    if (
      run.conversation.state === "HUMAN_ACTIVE"
      || run.conversation.state === "NEEDS_HUMAN"
    ) {
      const deferredAt = new Date();
      await releaseConversationEntitlementByGenerationRunId(
        {
          generationRunId: run.id,
          reason: "generation_deferred_for_human",
        },
        tx as unknown as ServiceEntitlementClient,
      );
      const walletReservation = readGenerationWalletReservation(
        run.runtimePolicySnapshot,
      );
      let releasedSnapshot: Prisma.InputJsonObject | null = null;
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
        releasedSnapshot = markGenerationWalletReleased(
          run.runtimePolicySnapshot,
          deferredAt,
        );
      }
      await tx.generationRun.update({
        where: { id: run.id },
        data: {
          status: GenerationRunStatus.WAITING_HUMAN,
          completedAt: null,
          canceledAt: null,
          ...(releasedSnapshot
            ? { runtimePolicySnapshot: releasedSnapshot }
            : {}),
        },
      });
      await tx.message.update({
        where: { id: run.inputMessageId },
        data: {
          deliveryStatus: MessageDeliveryStatus.SENT,
          failureCode: null,
          failureReason: null,
        },
      });
      await cancelStartedMemoryUseForGeneration(
        tx,
        run.id,
        "memory_handoff_canceled",
        deferredAt,
      );
      const completedOutbox = await tx.outboxEvent.updateMany({
        where: {
          id: input.outboxId,
          aggregateType: "generation_run",
          aggregateId: run.id,
          eventType: generationRequests,
          status: "PROCESSING",
          attemptCount: input.leaseAttempt,
        },
        data: {
          status: "PROCESSED",
          processedAt: deferredAt,
          lastError: null,
        },
      });
      if (completedOutbox.count !== 1) {
        throw new GenerationWorkLeaseLostError(
          input.outboxId,
          input.leaseAttempt,
        );
      }
      return { deferredForHuman: true as const };
    }
    const matrixBinding =
      run.inputMessage?.channelBinding?.kind === RepresentativeChannelKind.MATRIX
        ? run.inputMessage.channelBinding
        : null;
    const matrixLifecycleCurrent = !matrixBinding || (
      Number.isSafeInteger(run.inputMessage.channelLifecycleRevision)
      && (run.inputMessage.channelLifecycleRevision ?? 0) > 0
      && Number.isSafeInteger(
        matrixBinding.representativeBinding?.endpointLifecycleRevision,
      )
      && (matrixBinding.representativeBinding
        ?.endpointLifecycleRevision ?? 0) > 0
      && run.inputMessage.channelLifecycleRevision
        === matrixBinding.representativeBinding
          ?.endpointLifecycleRevision
    );
    const matrixEndpointAvailability = matrixBinding
      ? resolveMatrixDeliveryEndpointAvailability({
          conversationRepresentativeMatrixUserId:
            readMatrixRepresentativeUserId(matrixBinding.metadata),
          representativeMatrixUserId:
            matrixBinding.representativeBinding?.externalUserId,
          conversationRepresentativeAssignmentRevision:
            matrixBinding.representativeAssignmentRevision,
          representativeAssignmentRevision:
            matrixBinding.representativeBinding
              ?.endpointAssignmentRevision,
        })
      : null;
    const matrixRoomSafe = matrixBinding
      && matrixEndpointAvailability?.available === true
      ? await lockAndVerifyMatrixDirectBinding(tx, {
          id: matrixBinding.id,
          externalConversationId: matrixBinding.externalConversationId,
        })
      : false;
    if (
      matrixBinding
      && (
        !matrixEndpointAvailability?.available
        || !matrixRoomSafe
        || !matrixLifecycleCurrent
      )
    ) {
      const endpointUnavailable = matrixEndpointAvailability?.available === false;
      const failureCode = endpointUnavailable
        ? matrixEndpointAvailability.code
        : !matrixRoomSafe
          ? "matrix_private_room_not_verified"
          : "matrix_channel_lifecycle_reactivated";
      const identityReassigned =
        failureCode === "matrix_identity_reassigned";
      const canceledAt = new Date();
      await releaseConversationEntitlementByGenerationRunId(
        {
          generationRunId: run.id,
          reason: failureCode,
        },
        tx as unknown as ServiceEntitlementClient,
      );
      const walletReservation = readGenerationWalletReservation(
        run.runtimePolicySnapshot,
      );
      if (walletReservation) {
        await releaseConversationWalletUsage(
          {
            usageChargeId: walletReservation.usageChargeId,
            expectedGenerationRunId: run.id,
            failed: true,
            reason: failureCode,
            idempotencyKey: `generation:${run.id}:release`,
          },
          tx as unknown as UsageChargeClient,
        );
      }
      await tx.generationRun.updateMany({
        where: {
          id: run.id,
          status: { in: cancellableGenerationStatuses },
        },
        data: {
          status: GenerationRunStatus.CANCELED,
          errorCode: failureCode,
          errorMessage:
            identityReassigned
              ? "Generation canceled because the Matrix room belongs to a previously assigned representative identity."
              : failureCode === "matrix_channel_lifecycle_reactivated"
                ? "Generation canceled because it belongs to an earlier Matrix channel activation."
                : "Generation canceled because the Matrix room is no longer a verified private conversation.",
          canceledAt,
        },
      });
      await tx.message.update({
        where: { id: run.inputMessageId },
        data: {
          deliveryStatus: MessageDeliveryStatus.CANCELED,
          failureCode,
          failureReason:
            identityReassigned
              ? "The Matrix room belongs to a previously assigned representative identity."
              : failureCode === "matrix_channel_lifecycle_reactivated"
                ? "The request belongs to an earlier Matrix channel activation."
                : "The Matrix room is no longer a verified private conversation.",
        },
      });
      await tx.conversation.updateMany({
        where: {
          id: run.conversationId,
          state: { in: ["AI_QUEUED", "PROCESSING", "WAITING_APPROVAL"] },
        },
        data: { state: "FAILED" },
      });
      if (run.episodeId) {
        await tx.conversationEpisode.updateMany({
          where: {
            id: run.episodeId,
            status: {
              in: [
                ConversationEpisodeStatus.ACTIVE,
                ConversationEpisodeStatus.WAITING_APPROVAL,
              ],
            },
          },
          data: { status: ConversationEpisodeStatus.FAILED },
        });
      }
      await tx.outboxEvent.updateMany({
        where: {
          aggregateType: "generation_run",
          aggregateId: run.id,
          status: { in: ["PENDING", "PROCESSING", "FAILED"] },
        },
        data: {
          status: "DEAD_LETTER",
          processedAt: canceledAt,
          lastError: failureCode,
        },
      });
      await cancelStartedMemoryUseForGeneration(
        tx,
        run.id,
        "memory_generation_canceled",
        canceledAt,
      );
      return { channelUnavailableCode: failureCode };
    }
    if (
      !deferUsageFinalization
      && input.entitlementReservation
    ) {
      const reservation = input.entitlementReservation;
      if (
        reservation.generationRunId !== run.id
        || reservation.representativeId !== run.conversation.representativeId
      ) {
        throw new Error(
          "Conversation entitlement reservation does not belong to this generation run.",
        );
      }
      const finalizedEntitlement = input.countUsage
        ? await consumeConversationEntitlement(
            reservation,
            tx as unknown as ServiceEntitlementClient,
          )
        : await releaseConversationEntitlement(
            reservation,
            tx as unknown as ServiceEntitlementClient,
          );
      if (
        finalizedEntitlement.audienceIdentityId
        !== run.conversation.audienceIdentityId
      ) {
        throw new Error(
          "Conversation entitlement reservation belongs to a different audience identity.",
        );
      }
    } else if (!input.countUsage) {
      await releaseConversationEntitlementByGenerationRunId(
        {
          generationRunId: run.id,
          reason: "generation_usage_not_counted",
        },
        tx as unknown as ServiceEntitlementClient,
      );
    }

    const walletReservation = readGenerationWalletReservation(
      run.runtimePolicySnapshot,
    );
    const now = new Date();
    const handoffResult = input.humanHandoff
      ? await ensureConversationLeadAndHandoffInTransaction(tx, {
          conversationId: run.conversationId,
          ...input.humanHandoff,
          requestHandoff: true,
        })
      : null;
    const resolvedTurnTrace = resolveHumanHandoffTurnTrace(
      input.turnTrace,
      handoffResult,
    );
    const resolvedReplyText = resolveHumanHandoffReplyText(
      replyText,
      handoffResult,
    );
    if (shouldFailOpenMemoryUseForSourceIndependentResponse({
      evidenceIndependentSystemFailure: Boolean(input.evidenceIndependentSystemFailure),
      sourceIndependentPublicRecovery: Boolean(input.sourceIndependentPublicRecovery),
      ...(input.memoryUse?.outcome
        ? { memoryUseOutcome: input.memoryUse.outcome }
        : {}),
    })) {
      const startedMemoryUse = await tx.memoryUseRun.findFirst({
        where: { generationRunId: run.id, status: "STARTED" },
        select: { id: true },
      });
      if (startedMemoryUse) {
        await failMemoryUseRunInTransaction(
          tx,
          startedMemoryUse.id,
          "memory_generation_failed",
          now,
        );
      }
    }
    let message = await tx.message.create({
      data: {
        conversationId: run.conversationId,
        episodeId: run.episodeId,
        senderType: input.evidenceIndependentSystemFailure
          ? MessageSenderType.SYSTEM
          : MessageSenderType.REPRESENTATIVE,
        senderDisplayName: input.evidenceIndependentSystemFailure
          ? "Delegate"
          : input.senderDisplayName,
        contentType: input.evidenceIndependentSystemFailure
          ? MessageContentType.SYSTEM
          : MessageContentType.TEXT,
        text: resolvedReplyText,
        ...(input.intent
          || input.deliveryKind
          || input.citationRanges
          || input.publicSources?.length
          || input.suggestedActions?.length
          || input.publicExecution?.length
          || input.humanHandoff
          || input.evidenceIndependentSystemFailure
          || input.agentTrace
          || input.publicKnowledgeIncomplete
          || input.sourceIndependentPublicRecovery
          ? {
              content: {
                ...(input.suggestedActions?.length ? { suggestedActions: readPublicSuggestedActions(input) as unknown as Prisma.InputJsonArray } : {}),
                ...(input.intent ? { intent: input.intent } : {}),
                ...(input.deliveryKind ? { generationDeliveryKind: input.deliveryKind } : {}),
                ...(input.citationRanges ? { citationProtocol: "reference-v1" } : {}),
                ...(input.showCitationNumbers && input.citationRanges?.length ? { showCitationNumbers: true } : {}),
                ...(input.agentTrace ? { requiresGenerationDelivery: true } : {}),
                ...(input.publicKnowledgeIncomplete ? { publicKnowledgeIncomplete: true } : {}),
                ...(input.publicSources?.length ? { publicSources: readPublicAnswerSources({ publicSources: input.publicSources }) as unknown as Prisma.InputJsonArray } : {}),
                ...(input.publicExecution?.length ? { publicExecution: readPublicExecution({ publicExecution: input.publicExecution }) as unknown as Prisma.InputJsonArray } : {}),
                ...(input.humanHandoff
                  || input.evidenceIndependentSystemFailure
                  || input.sourceIndependentPublicRecovery
                  ? {
                      deliveryControl: {
                        ...(input.humanHandoff ? { allowNeedsHuman: true } : {}),
                        ...(input.evidenceIndependentSystemFailure
                          ? {
                              evidenceIndependentSystemFailure: true,
                              failureCode:
                                input.evidenceIndependentSystemFailure.failureCode,
                            }
                          : {}),
                        ...(input.sourceIndependentPublicRecovery
                          ? {
                              sourceIndependentPublicRecovery: true,
                              recoveryCode:
                                input.sourceIndependentPublicRecovery.reasonCode,
                            }
                          : {}),
                        ...(
                          input.evidenceIndependentSystemFailure
                          || input.sourceIndependentPublicRecovery
                            ? { sourceIndependentDelivery: true }
                            : {}
                        ),
                        generationRunId: run.id,
                      },
                    }
                  : {}),
              },
            }
          : {}),
        deliveryStatus:
          input.completeOutbox === false
            ? MessageDeliveryStatus.QUEUED
            : MessageDeliveryStatus.SENT,
        retentionExpiresAt: buildMessageRetentionExpiry(now),
        createdAt: now,
        ...(input.attachments?.length
          ? {
              attachments: {
                create: input.attachments.map((attachment) => ({
                  fileName: attachment.fileName,
                  mimeType: attachment.mimeType ?? null,
                  sizeBytes: attachment.sizeBytes ?? null,
                  objectKey: attachment.artifactId,
                  externalUrl: attachment.url,
                })),
              },
            }
          : input.replyFile && input.deliveryKind === "answer" && !input.evidenceIndependentSystemFailure
              && run.conversation.sourceChannel === "web" && resolvedReplyText === input.replyText
            ? { attachments: { create: [{
                fileName: "result." + input.replyFile.format,
                mimeType: input.replyFile.format === "md" ? "text/markdown" : "text/plain",
                sizeBytes: Buffer.byteLength(resolvedReplyText),
                checksum: createHash("sha256").update(resolvedReplyText).digest("hex"),
                externalUrl: replyFileUrl(input.replyFile.slug, run.id),
              }] } }
          : {}),
      },
    });
    const checkWebEnqueue = queuedV2 && run.conversation.sourceChannel === "web"
      && input.memoryUse?.outcome === "completed" && input.memoryUse.injectedItemIds.length > 0;
    if (checkWebEnqueue && !input.humanHandoff) markWebAnswer?.();
    const rethrowSourceError = (error: unknown): never => {
      if (checkWebEnqueue && error instanceof MemoryUseExecutionError && error.code === "memory_use_source_rejected") {
        throw new AgentContextAuthorizationError();
      }
      throw error;
    };
    if (input.citationRanges) message = await persistCitationRangesInTransaction(tx, {
      runId: run.id, messageId: message.id, text: resolvedReplyText,
      ranges: resolvedReplyText === replyText ? input.citationRanges : [],
    }).catch(rethrowSourceError);
    const completed = await tx.generationRun.update({
      where: { id: run.id },
      data: {
        outputMessageId: message.id,
        status: GenerationRunStatus.COMPLETED,
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.inputTokens !== undefined ? { inputTokens: input.inputTokens } : {}),
        ...(input.outputTokens !== undefined ? { outputTokens: input.outputTokens } : {}),
        ...(input.costCents !== undefined ? { costCents: input.costCents } : {}),
        ...(input.runtimeOutcome || input.agentTrace || input.platformSystemRevisions || resolvedTurnTrace || deferUsageFinalization
          ? {
              contextSnapshot: mergeGenerationCompletionContext(
                run.contextSnapshot,
                {
                  ...(input.runtimeOutcome ? { runtimeOutcome: input.runtimeOutcome } : {}),
                  ...(input.agentTrace ? { agentTrace: input.agentTrace } : {}),
                  ...(input.platformSystemRevisions ? { platformSystemRevisions: input.platformSystemRevisions } : {}),
                  ...(resolvedTurnTrace ? { turnTrace: resolvedTurnTrace } : {}),
                  ...(deferUsageFinalization
                    ? { deliveryBillingPending: true }
                    : {}),
                },
              ),
            }
          : {}),
        startedAt: run.startedAt || now,
        completedAt: now,
        errorCode: null,
        errorMessage: null,
      },
    });
    if (input.memoryUse?.outcome === "completed") {
      const delivery = { runId: run.id, conversationId: run.conversationId, outputMessageId: message.id };
      if (checkWebEnqueue && !await revalidateAgentContextDeliveryInTransaction(tx, delivery)) {
        throw new AgentContextAuthorizationError();
      }
      const finalized = await finalizeMemoryUseGenerationInTransaction(tx, {
        useRunId: input.memoryUse.runId,
        outputMessageId: message.id,
        injectedItemIds: input.memoryUse.injectedItemIds,
        citedItemIds: input.memoryUse.citedItemIds,
      }, now, checkWebEnqueue ? { lockPublicKnowledge: true } : {}).catch(rethrowSourceError);
      if (finalized.webPublicKnowledge) {
        const content = isJsonRecord(message.content) ? message.content : {};
        message = await tx.message.update({ where: { id: message.id }, data: { content: {
          ...content,
          webPublicKnowledgeDeliveryProof: {
            version: 1, generationRunId: run.id, conversationId: run.conversationId, outputMessageId: message.id,
            bodyHash: citationBodyHash(message.text ?? ""), grant: finalized.webPublicKnowledge,
          },
        } } });
      }
    } else if (input.memoryUse?.outcome === "generation_failed") {
      await failMemoryUseRunInTransaction(
        tx,
        input.memoryUse.runId,
        "memory_generation_failed",
        now,
      );
    }
    if (input.evidenceIndependentSystemFailure) {
      await enqueueConversationMessageDeliveryInTransaction(tx, {
        conversationId: run.conversationId,
        messageId: message.id,
        deliveryKind: "system_notification",
      });
    }
    await tx.message.update({
      where: { id: run.inputMessageId },
      data: { deliveryStatus: MessageDeliveryStatus.SENT },
    });
    if (resolvedTurnTrace) {
      await tx.eventAudit.upsert({
        where: { id: deterministicConversationAuditId("turn", run.id) },
        update: {},
        create: {
          id: deterministicConversationAuditId("turn", run.id),
          representativeId: run.conversation.representativeId,
          conversationId: run.conversationId,
          type: "MODEL_REPLY_COMPLETED",
          payload: {
            generationRunId: run.id,
            outputMessageId: message.id,
            trace: resolvedTurnTrace as unknown as Prisma.InputJsonObject,
          },
        },
      });
    }
    const handoffRequested = Boolean(handoffResult?.handoff);
    await tx.conversation.updateMany({
      where: {
        id: run.conversationId,
        state: { notIn: ["HUMAN_ACTIVE", "NEEDS_HUMAN"] },
      },
      data: {
        state: handoffRequested
          ? "NEEDS_HUMAN"
          : input.keepConversationQueued
            ? "AI_QUEUED"
            : "WAITING_USER",
      },
    });
    await tx.conversation.update({
      where: { id: run.conversationId },
      data: {
        lastMessageAt: now,
        ...(handoffRequested ? { collectorState: Prisma.JsonNull } : {}),
        ...(!input.countUsage
          || walletReservation
          || deferUsageFinalization
          ? {}
          : { freeRepliesUsed: { increment: 1 } }),
      },
    });
    await tx.conversationEpisode.updateMany({
      where: {
        id: run.episodeId || "__no_episode__",
        status: {
          notIn: [
            ConversationEpisodeStatus.HUMAN_ACTIVE,
            ConversationEpisodeStatus.NEEDS_HUMAN,
          ],
        },
      },
      data: {
        status: handoffRequested
          ? ConversationEpisodeStatus.NEEDS_HUMAN
          : input.keepConversationQueued
            ? ConversationEpisodeStatus.ACTIVE
            : ConversationEpisodeStatus.WAITING_USER,
      },
    });
    if (
      input.completeOutbox !== false
      || input.evidenceIndependentSystemFailure
    ) {
      const completedOutbox = await tx.outboxEvent.updateMany({
        where: {
          id: input.outboxId,
          aggregateType: "generation_run",
          aggregateId: run.id,
          eventType: generationRequests,
          status: "PROCESSING",
          attemptCount: input.leaseAttempt,
        },
        data: { status: "PROCESSED", processedAt: now },
      });
      if (completedOutbox.count !== 1) {
        throw new GenerationWorkLeaseLostError(
          input.outboxId,
          input.leaseAttempt,
        );
      }
    }
    if (
      walletReservation
      && !deferUsageFinalization
    ) {
      if (!input.countUsage) {
        await releaseConversationWalletUsage(
          {
            usageChargeId: walletReservation.usageChargeId,
            expectedGenerationRunId: run.id,
            reason: "generation_usage_not_counted",
            idempotencyKey: `generation:${run.id}:release`,
          },
          tx as unknown as UsageChargeClient,
        );
      } else {
        await settleConversationWalletUsage(
          {
            usageChargeId: walletReservation.usageChargeId,
            expectedGenerationRunId: run.id,
            settledTokenAmount: walletReservation.tokenAmount,
            ...(input.costCents !== undefined
              ? { providerCostCents: input.costCents }
              : {}),
            ...(input.provider ? { provider: input.provider } : {}),
            idempotencyKey: `generation:${run.id}:settle`,
          },
          tx as unknown as UsageChargeClient,
        );
      }
    }
    return { run: completed, message };
  };
  const completedResult = await (queuedV2
    ? commitKnowledgeAnswer(complete)
    : runConversationWriteTransaction(complete)
  ).catch(error => {
    if (queuedV2 && isPrismaWriteConflict(error, retryableKnowledgeLocks)) throw new AgentContextTemporaryError();
    throw error;
  });
  if ("channelUnavailableCode" in completedResult) {
    throw new ChannelUnavailableError(
      completedResult.channelUnavailableCode,
    );
  }
  if ("deferredForHuman" in completedResult) {
    throw new ConversationAiDeliveryControlError();
  }
  return completedResult;
}

type InlineHandoffResult = {
  handoff: { id: string } | null;
  lead: { id: string } | null;
  skipped?: string;
} | null;

function resolveHumanHandoffReplyText(
  replyText: string,
  result: InlineHandoffResult,
) {
  if (!result || result.handoff) return replyText;
  switch (result.skipped) {
    case "human_active":
      return "真人已经在接待当前会话，无需重复提交接管请求。";
    case "handoff_disabled":
      return "当前对外代理未开放人工接管。你可以继续与对外代理对话。";
    case "entitlement_required":
      return "当前服务不包含人工接管权益。请先在服务与订单中购买包含人工接管的服务套餐。";
    case "active_request_exists":
      return "你已经有一个等待处理的人工接管请求，请先等待当前请求处理。";
    default:
      return "当前无法创建人工接管请求。系统没有将请求标记为已提交，请稍后重试。";
  }
}

function resolveHumanHandoffTurnTrace(
  trace: ConversationTurnTrace | undefined,
  result: InlineHandoffResult,
): ConversationTurnTrace | undefined {
  if (!trace || !result) return trace;
  const completed = Boolean(result.handoff) || result.skipped === "human_active";
  const summary = result.handoff
    ? "Human-handoff access was verified and the request was created or reused."
    : result.skipped === "human_active"
      ? "A human operator already controls the conversation."
      : result.skipped === "handoff_disabled"
        ? "Human handoff is disabled for this representative."
        : result.skipped === "entitlement_required"
          ? "The audience does not have the required human-handoff entitlement."
          : result.skipped === "active_request_exists"
            ? "Another active human-handoff request already covers this audience and representative."
            : "No human-handoff request was created.";
  return {
    ...trace,
    actions: trace.actions.map((action) => action.kind === "request_human_handoff"
      ? {
          ...action,
          authorization: completed
            ? {
                decision: "allow" as const,
                reason: "Human-handoff access was verified by the authoritative transaction.",
              }
            : {
                decision: "deny" as const,
                reason: summary,
              },
          execution: {
            actionId: action.id,
            status: completed ? "completed" as const : "denied" as const,
            summary,
            ...(result.handoff
              ? {
                  output: {
                    handoffRequestId: result.handoff.id,
                    ...(result.lead ? { leadId: result.lead.id } : {}),
                  },
                }
              : {}),
          },
        }
      : action),
  };
}

export async function cancelStartedMemoryUseForGeneration(
  tx: Prisma.TransactionClient,
  generationRunId: string,
  reasonCode: "memory_generation_canceled" | "memory_handoff_canceled",
  occurredAt: Date,
) {
  const memoryUseRun = await tx.memoryUseRun.findFirst({
    where: {
      generationRunId,
      status: "STARTED",
    },
    select: { id: true },
  });
  if (!memoryUseRun) return;
  await cancelMemoryUseRunInTransaction(
    tx,
    memoryUseRun.id,
    reasonCode,
    occurredAt,
  );
}

export async function waitGenerationRunForComputeApproval(input: {
  conversationId: string;
  runId: string;
  outboxId: string;
  leaseAttempt: number;
  approvalId: string;
  replyText: string;
  senderDisplayName: string;
  turnTrace?: ConversationTurnTrace;
  checkpoint?: Record<string, unknown>;
}) {
  const replyText = input.replyText.trim();
  if (!replyText) throw new Error("Approval waiting reply text is required.");

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))
    `;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.runId}))`;
    await fenceGenerationWorkLease(tx, input);
    const run = await tx.generationRun.findUnique({
      where: { id: input.runId },
      include: { outputMessage: true },
    });
    if (!run) throw new Error("Generation run not found.");
    if (run.conversationId !== input.conversationId) {
      throw new Error("Generation run does not belong to the conversation.");
    }
    if (run.status === GenerationRunStatus.COMPLETED && run.outputMessage) {
      return { run, message: run.outputMessage };
    }
    if (run.status === GenerationRunStatus.WAITING_APPROVAL && run.outputMessage) {
      return { run, message: run.outputMessage };
    }
    if (run.status === GenerationRunStatus.CANCELED) {
      throw new Error("Generation run was canceled.");
    }
    const conversation = await tx.conversation.findUnique({
      where: { id: input.conversationId },
      select: { state: true },
    });
    if (!conversation) throw new Error("Conversation not found.");
    if (
      conversation.state === "HUMAN_ACTIVE"
      || conversation.state === "NEEDS_HUMAN"
    ) {
      throw new ConversationAiDeliveryControlError();
    }

    const approval = await tx.approvalRequest.findUnique({
      where: { id: input.approvalId },
      select: { id: true, conversationId: true },
    });
    if (!approval || approval.conversationId !== run.conversationId) {
      throw new Error("Compute approval does not belong to this generation run conversation.");
    }

    const now = new Date();
    const message = await tx.message.create({
      data: {
        conversationId: run.conversationId,
        episodeId: run.episodeId,
        senderType: MessageSenderType.REPRESENTATIVE,
        senderDisplayName: input.senderDisplayName,
        contentType: MessageContentType.TEXT,
        text: replyText,
        content: { kind: "compute_approval_pending", approvalId: input.approvalId },
        clientMessageId: `compute-approval-pending:${input.approvalId}`,
        deliveryStatus: MessageDeliveryStatus.QUEUED,
        retentionExpiresAt: buildMessageRetentionExpiry(now),
        createdAt: now,
      },
    });
    const waitingRun = await tx.generationRun.update({
      where: { id: run.id },
      data: {
        outputMessageId: message.id,
        status: GenerationRunStatus.WAITING_APPROVAL,
        startedAt: run.startedAt || now,
        completedAt: null,
        errorCode: null,
        errorMessage: null,
        contextSnapshot: markPiApprovalContinuationPending(
          input.turnTrace
            ? mergeGenerationCompletionContext(
                run.contextSnapshot,
                { turnTrace: input.turnTrace },
              )
            : run.contextSnapshot,
          input.approvalId,
          input.checkpoint,
        ),
      },
    });
    await tx.approvalRequest.update({
      where: { id: input.approvalId },
      data: {
        generationRunId: run.id,
      },
    });
    await tx.message.update({
      where: { id: run.inputMessageId },
      data: { deliveryStatus: MessageDeliveryStatus.SENT },
    });
    await tx.conversation.update({
      where: { id: run.conversationId },
      data: { state: "WAITING_APPROVAL", lastMessageAt: now },
    });
    await tx.conversationEpisode.updateMany({
      where: { id: run.episodeId || "__no_episode__" },
      data: { status: ConversationEpisodeStatus.WAITING_APPROVAL },
    });
    // The worker still owns this outbox lease until the audience-visible
    // approval notice has passed the channel adapter. Matrix and Telegram must
    // never be marked delivered merely because the waiting state was stored.
    return { run: waitingRun, message };
  });
}

export type ClaimedGenerationWorkItem = {
  workspaceExecution?: { snapshotId: string; prompt: string; patches: FrozenPatch[]; legacyRole?: true };
  outboxId: string;
  /**
   * The outbox attempt that owns the current visibility lease. Workers pass
   * this value back when renewing so an older worker cannot extend a lease
   * after a newer attempt has reclaimed the item.
   */
  leaseAttempt: number;
  runId: string;
  contextSnapshot?: unknown;
  representativeVersionId: string | null;
  representativeSlug: string;
  representativeName: string;
  conversationId: string;
  contactId: string;
  audienceIdentityId?: string;
  controlState: string;
  collectorState?: unknown;
  episodeId?: string;
  clarificationInputFromPreviousEpisode?: true;
  inputMessageId: string;
  userText: string;
  inputAttachments: Array<{
    id: string;
    fileName: string;
    mimeType: string;
    sizeBytes: number;
  }>;
  sourceSenderId?: string;
  privateChannelConnectionId?: string;
  channel: "web" | "matrix" | "telegram";
  externalConversationId?: string;
  telegramConnectionId?: string;
  matrixSenderUserId?: string;
  matrixEndpointLifecycleRevision?: number;
  deliveryOnly?: boolean;
  outputMessageId?: string;
  outputText?: string;
  /** Billing policy pinned when the inbound generation run was accepted. */
  accessMode?: RepresentativeAccessMode;
  /** `null` means the pinned FREE policy has no reply ceiling. */
  effectiveFreeReplyLimit?: number | null;
  walletReservation?: GenerationWalletReservation;
  usageExemptReason?: GenerationUsageExemptReason;
  usage: {
    freeRepliesUsed: number;
    passUnlocked: boolean;
    deepHelpUnlocked: boolean;
  };
};

export const GENERATION_WORK_MAX_ATTEMPTS = 5;
export const GENERATION_WORK_LEASE_DURATION_MS = 5 * 60_000;

const GENERATION_WORK_LEASE_EXHAUSTED_ERROR = "generation_work_lease_exhausted";
const GENERATION_WORK_LEASE_LOST_ERROR = "generation_work_lease_lost";
const GENERATION_MEMORY_DELIVERY_BLOCKED_ERROR =
  "generation_memory_delivery_source_revoked";
const GENERATION_PLAN_DELIVERY_SUPERSEDED_ERROR =
  "turn_plan_superseded_before_delivery";

export type GenerationWorkLease = {
  outboxId: string;
  leaseAttempt: number;
};

export type GenerationMessageDeliveryAdmission = {
  attemptNumber: number;
  leaseToken: string;
};

export class GenerationWorkLeaseLostError extends Error {
  readonly code = GENERATION_WORK_LEASE_LOST_ERROR;

  constructor(readonly outboxId: string, readonly leaseAttempt: number) {
    super("The conversation worker no longer owns this generation work lease.");
    this.name = "GenerationWorkLeaseLostError";
  }
}

export function isGenerationWorkLeaseLostError(
  error: unknown,
): error is GenerationWorkLeaseLostError {
  return error instanceof GenerationWorkLeaseLostError
    || (
      error instanceof Error
      && "code" in error
      && error.code === GENERATION_WORK_LEASE_LOST_ERROR
    );
}

export class GenerationMemoryDeliveryBlockedError extends Error {
  readonly code = GENERATION_MEMORY_DELIVERY_BLOCKED_ERROR;

  constructor() {
    super(
      "Generation delivery was canceled because an injected source is no longer authorized.",
    );
    this.name = "GenerationMemoryDeliveryBlockedError";
  }
}

export function isGenerationMemoryDeliveryBlockedError(
  error: unknown,
): error is GenerationMemoryDeliveryBlockedError {
  return error instanceof GenerationMemoryDeliveryBlockedError
    || (
      error instanceof Error
      && "code" in error
      && error.code === GENERATION_MEMORY_DELIVERY_BLOCKED_ERROR
    );
}

export class GenerationPlanDeliverySupersededError extends Error {
  readonly code = GENERATION_PLAN_DELIVERY_SUPERSEDED_ERROR;

  constructor() {
    super(
      "Generation delivery was canceled because its TurnPlan revision is no longer current.",
    );
    this.name = "GenerationPlanDeliverySupersededError";
  }
}

export function isGenerationPlanDeliverySupersededError(
  error: unknown,
): error is GenerationPlanDeliverySupersededError {
  return error instanceof GenerationPlanDeliverySupersededError
    || (
      error instanceof Error
      && "code" in error
      && error.code === GENERATION_PLAN_DELIVERY_SUPERSEDED_ERROR
    );
}

export async function fenceGenerationWorkLease(
  tx: Prisma.TransactionClient,
  input: GenerationWorkLease & { runId: string },
) {
  if (
    !input.outboxId
    || !Number.isSafeInteger(input.leaseAttempt)
    || input.leaseAttempt < 1
  ) {
    throw new GenerationWorkLeaseLostError(
      input.outboxId,
      input.leaseAttempt,
    );
  }

  // The no-op status assignment deliberately takes a row lock. Any concurrent
  // reclaim must either happen first (and make this predicate miss) or wait
  // until this transaction commits. All business writes after this point are
  // therefore owned by exactly one lease attempt and roll back with the fence.
  const fenced = await tx.outboxEvent.updateMany({
    where: {
      id: input.outboxId,
      aggregateType: "generation_run",
      aggregateId: input.runId,
      eventType: generationRequests,
      status: "PROCESSING",
      attemptCount: input.leaseAttempt,
      availableAt: { gt: new Date() },
    },
    data: { status: "PROCESSING" },
  });
  if (fenced.count !== 1) {
    throw new GenerationWorkLeaseLostError(
      input.outboxId,
      input.leaseAttempt,
    );
  }
}

export async function updateGenerationTurnExecutionProgress(input: {
  runId: string;
  outboxId: string;
  leaseAttempt: number;
  stage: GenerationTurnExecutionStage;
  part?: number;
  maxParts?: number;
}) {
  const now = new Date();
  return runConversationWriteTransaction(async (tx) => {
    await fenceGenerationWorkLease(tx, input);
    const run = await tx.generationRun.findUnique({
      where: { id: input.runId },
      select: { contextSnapshot: true },
    });
    if (!run) {
      throw new GenerationWorkLeaseLostError(
        input.outboxId,
        input.leaseAttempt,
      );
    }
    return tx.generationRun.update({
      where: { id: input.runId },
      data: {
        contextSnapshot: mergeGenerationTurnExecutionProgress(
          run.contextSnapshot,
          {
            stage: input.stage,
            updatedAt: now,
            ...(typeof input.part === "number" ? { part: input.part } : {}),
            ...(typeof input.maxParts === "number"
              ? { maxParts: input.maxParts }
              : {}),
          },
        ),
      },
      select: { id: true, contextSnapshot: true },
    });
  });
}

/** Cancel only unapproved work in the caller's own conversation. Winning the
 * PENDING -> REJECTED CAS prevents a concurrent approval from dispatching it. */
export async function cancelGenerationPendingApprovals(input: {
  conversationId: string; runId: string; outboxId: string; leaseAttempt: number;
}) {
  return runConversationWriteTransaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))`;
    await fenceGenerationWorkLease(tx, input);
    const caller = await tx.generationRun.findUnique({ where: { id: input.runId }, select: { conversationId: true } });
    if (caller?.conversationId !== input.conversationId) throw new Error("Cancellation conversation mismatch.");
    const runs = await tx.generationRun.findMany({ where: {
      conversationId: input.conversationId, id: { not: input.runId }, status: GenerationRunStatus.WAITING_APPROVAL,
    }, orderBy: { id: "asc" } });
    let canceledCount = 0;
    for (const run of runs) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${run.id}))`;
      const approvals = await tx.approvalRequest.findMany({ where: { generationRunId: run.id, status: "PENDING" }, select: { id: true, toolExecutionId: true } });
      if (!approvals.length) continue;
      const now = new Date();
      const claimed = await tx.approvalRequest.updateMany({ where: { id: { in: approvals.map(a => a.id) }, status: "PENDING" }, data: {
        status: "REJECTED", resolvedAt: now, resolvedBy: "audience", decisionNote: "The audience canceled the pending task.",
      } });
      if (claimed.count !== approvals.length) throw new Error("Approval changed during cancellation; retry after checking its state.");
      const reservation = readGenerationWalletReservation(run.runtimePolicySnapshot);
      const releasedSnapshot = reservation ? markGenerationWalletReleased(run.runtimePolicySnapshot, now) : null;
      const canceled = await tx.generationRun.updateMany({ where: { id: run.id, status: GenerationRunStatus.WAITING_APPROVAL }, data: {
        status: GenerationRunStatus.CANCELED, canceledAt: now, errorCode: "audience_canceled_pending_approval",
        ...(releasedSnapshot ? { runtimePolicySnapshot: releasedSnapshot } : {}),
      } });
      if (canceled.count !== 1) throw new Error("Generation changed during cancellation.");
      await tx.toolExecution.updateMany({ where: { id: { in: approvals.flatMap(a => a.toolExecutionId ? [a.toolExecutionId] : []) }, status: { in: ["QUEUED", "BLOCKED"] } }, data: { status: "CANCELED", finishedAt: now } });
      await tx.outboxEvent.updateMany({ where: { aggregateType: "generation_run", aggregateId: run.id, status: { in: ["PENDING", "PROCESSING", "FAILED"] } }, data: { status: "PROCESSED", processedAt: now } });
      await releaseConversationEntitlementByGenerationRunId({ generationRunId: run.id, reason: "audience_canceled_pending_approval" }, tx as unknown as ServiceEntitlementClient);
      if (reservation) await releaseConversationWalletUsage({ usageChargeId: reservation.usageChargeId, expectedGenerationRunId: run.id, reason: "audience_canceled_pending_approval", idempotencyKey: `generation:${run.id}:release` }, tx as unknown as UsageChargeClient);
      canceledCount += 1;
    }
    return { canceledCount };
  });
}

/** Pin once under the work lease so retries/approval continuations cannot switch loops. */
export function resolveGenerationAgentVariant(snapshot: unknown): "pi" | "v2" {
  const value = isJsonRecord(snapshot) ? snapshot : {};
  if (value.agentVariant === "pi" || value.piExecutionProtocol || value.piApprovalContinuation) return "pi";
  if (value.agentVariant === "v2") return "v2";
  if (value.agentTrace || value.piStream) return "pi";
  return "v2";
}

export async function pinGenerationAgentVariant(input: { runId: string; outboxId: string; leaseAttempt: number }): Promise<"pi" | "v2"> {
  return runConversationWriteTransaction(async tx => {
    await fenceGenerationWorkLease(tx, input);
    const run = await tx.generationRun.findUnique({ where: { id: input.runId }, select: { contextSnapshot: true } });
    if (!run) throw new GenerationWorkLeaseLostError(input.outboxId, input.leaseAttempt);
    const snapshot = isJsonRecord(run.contextSnapshot) ? run.contextSnapshot : {};
    const agentVariant = resolveGenerationAgentVariant(snapshot);
    await tx.generationRun.update({ where: { id: input.runId }, data: { contextSnapshot: { ...snapshot, agentVariant,
      ...(agentVariant === "v2" ? { piActionIdentityVersion: 1 } : {}) } } });
    return agentVariant;
  });
}

export async function updateGenerationPiProgress(input: {
  runId: string; outboxId: string; leaseAttempt: number; sequence: number; stage: PublicAgentStage;
}) {
  const now = new Date().toISOString();
  const frame = readPublicAgentProgress({ ...input, startedAt: now, updatedAt: now });
  if (!frame) throw new Error("Invalid public progress frame.");
  if (!input.outboxId || !Number.isSafeInteger(input.leaseAttempt) || input.leaseAttempt < 1) {
    throw new GenerationWorkLeaseLostError(input.outboxId, input.leaseAttempt);
  }
  // Progress can overlap usage recording, tool authorization and lease renewal.
  // Lock in business-write order, but do not create a new OutboxEvent version
  // for a presentation-only update. Read the latest snapshot after waiting.
  async function persist(tx: Prisma.TransactionClient) {
    const [lease] = await tx.$queryRaw<Array<{ availableAt: Date }>>`
      SELECT "availableAt" FROM "OutboxEvent"
      WHERE id = ${input.outboxId} AND "aggregateType" = 'generation_run'
        AND "aggregateId" = ${input.runId} AND "eventType" IN (${Prisma.join(generationRequests.in)})
        AND status = 'PROCESSING' AND "attemptCount" = ${input.leaseAttempt}
      FOR UPDATE`;
    if (!lease || lease.availableAt.getTime() <= Date.now()) {
      throw new GenerationWorkLeaseLostError(input.outboxId, input.leaseAttempt);
    }
    const [run] = await tx.$queryRaw<Array<{ contextSnapshot: Prisma.JsonValue; createdAt: Date }>>`
      SELECT "contextSnapshot", "createdAt" FROM "GenerationRun" WHERE id = ${input.runId} FOR UPDATE`;
    if (!run || lease.availableAt.getTime() <= Date.now()) throw new GenerationWorkLeaseLostError(input.outboxId, input.leaseAttempt);
    const snapshot = isJsonRecord(run.contextSnapshot) ? run.contextSnapshot : {};
    const previous = isJsonRecord(snapshot.piProgress) ? snapshot.piProgress : {};
    if (previous.leaseAttempt === input.leaseAttempt && Number(previous.sequence) >= input.sequence) return;
    await tx.generationRun.update({ where: { id: input.runId }, data: { contextSnapshot: {
      ...snapshot, piProgress: { ...frame, startedAt: run.createdAt.toISOString(), leaseAttempt: input.leaseAttempt },
    } } });
  }
  return runWithPrismaWriteConflictRetry(() =>
    prisma.$transaction(persist, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }),
  );
}

export async function updateGenerationPiStream(input: {
  runId: string;
  outboxId: string;
  leaseAttempt: number;
  sequence: number;
  text: string;
  previewPhase?: "generating" | "verifying" | "revising" | "withheld";
}) {
  if (!Number.isSafeInteger(input.sequence) || input.sequence < 1) {
    throw new Error("Pi stream sequence must be a positive integer.");
  }
  const text = input.previewPhase === "withheld" || input.previewPhase === "revising" || containsToolProtocolPrefix(input.text) ? "" : input.text.slice(-32_000);
  return runConversationWriteTransaction(async (tx) => {
    await fenceGenerationWorkLease(tx, input);
    const run = await tx.generationRun.findUnique({
      where: { id: input.runId },
      select: { contextSnapshot: true },
    });
    if (!run) {
      throw new GenerationWorkLeaseLostError(input.outboxId, input.leaseAttempt);
    }
    const snapshot = isJsonRecord(run.contextSnapshot)
      ? run.contextSnapshot
      : {};
    const previous = isJsonRecord(snapshot.piStream)
      ? snapshot.piStream
      : null;
    const previousSequence = typeof previous?.sequence === "number" && (!input.previewPhase || previous.leaseAttempt === input.leaseAttempt)
      ? previous.sequence
      : 0;
    if (previousSequence >= input.sequence) {
      return { id: input.runId, contextSnapshot: snapshot };
    }
    return tx.generationRun.update({
      where: { id: input.runId },
      data: {
        contextSnapshot: {
          ...snapshot,
          piStream: {
            version: input.previewPhase ? 2 : 1,
            sequence: input.sequence,
            text,
            updatedAt: new Date().toISOString(),
            ...(input.previewPhase ? { phase: input.previewPhase, leaseAttempt: input.leaseAttempt } : {}),
          },
        },
      },
      select: { id: true, contextSnapshot: true },
    });
  });
}

/**
 * Reserves one agent-wallet service credit for a claimed generation run whose
 * ingress transport could not carry Web wallet coordinates (for example,
 * Matrix or Telegram). Wallet ownership is resolved exclusively from the
 * canonical audience identity already bound to the conversation.
 *
 * The generation advisory lock, outbox lease fence, dual-ledger reservation,
 * and GenerationRun snapshot update share one serializable transaction. A
 * replay therefore returns the persisted reservation without charging twice.
 */
export async function reserveGenerationConversationWalletUsage(input: {
  runId: string;
  outboxId: string;
  leaseAttempt: number;
  audienceIdentityId: string;
  representativeId: string;
  tokenAmount?: number;
}): Promise<GenerationWalletReservation | null> {
  const runId = input.runId.trim();
  const audienceIdentityId = input.audienceIdentityId.trim();
  const representativeId = input.representativeId.trim();
  const tokenAmount = input.tokenAmount ?? 1;
  if (!runId || !audienceIdentityId || !representativeId) {
    throw new Error(
      "runId, audienceIdentityId, and representativeId are required for generation wallet reservation.",
    );
  }
  if (!Number.isSafeInteger(tokenAmount) || tokenAmount <= 0) {
    throw new Error("Generation wallet tokenAmount must be a positive integer.");
  }

  return runConversationWriteTransaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${runId}))`;
    await fenceGenerationWorkLease(tx, {
      runId,
      outboxId: input.outboxId,
      leaseAttempt: input.leaseAttempt,
    });

    const run = await tx.generationRun.findUnique({
      where: { id: runId },
      select: {
        conversationId: true,
        runtimePolicySnapshot: true,
        conversation: {
          select: {
            audienceIdentityId: true,
            representativeId: true,
          },
        },
      },
    });
    if (!run?.conversationId) {
      throw new Error("Generation run was not found for wallet reservation.");
    }
    if (run.conversation.representativeId !== representativeId) {
      throw new Error(
        "Generation run representative does not match wallet reservation coordinates.",
      );
    }
    if (!run.conversation.audienceIdentityId) {
      throw new Error(
        "Generation run conversation does not have a canonical audience identity.",
      );
    }

    const serviceEntitlementClient =
      tx as unknown as ServiceEntitlementClient;
    const [canonicalAudienceIdentityId, canonicalRunAudienceIdentityId] =
      await Promise.all([
        resolveServiceEntitlementAudienceIdentityId(
          audienceIdentityId,
          serviceEntitlementClient,
        ),
        resolveServiceEntitlementAudienceIdentityId(
          run.conversation.audienceIdentityId,
          serviceEntitlementClient,
        ),
      ]);
    if (canonicalRunAudienceIdentityId !== canonicalAudienceIdentityId) {
      throw new Error(
        "Generation run audience does not match wallet reservation coordinates.",
      );
    }

    const existingReservation = readGenerationWalletReservation(
      run.runtimePolicySnapshot,
    );
    if (existingReservation) {
      if (existingReservation.tokenAmount !== tokenAmount) {
        throw new Error(
          "Generation run already owns a wallet reservation for a different token amount.",
        );
      }
      return existingReservation;
    }

    // Serialize candidate selection for workers serving the same canonical
    // audience and representative. Other wallet writers remain protected by
    // the outer serializable transaction and its write-conflict retry.
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(
        hashtext(${`generation-wallet:${canonicalAudienceIdentityId}:${representativeId}`})
      )
    `;

    // New package purchases are attached to the canonical audience wallet.
    // Deliberately do not trust transport sender ids or caller-supplied wallet
    // ids here: those coordinates are not stable across private channels.
    const agentWallet = await tx.agentWallet.findUnique({
      where: { representativeId },
      select: { id: true, currency: true },
    });
    if (!agentWallet) return null;

    const candidates = await tx.userAgentWallet.findMany({
      where: {
        agentWalletId: agentWallet.id,
        currency: agentWallet.currency,
        availableTokenAmount: { gte: tokenAmount },
        userWallet: {
          audienceIdentityId: canonicalAudienceIdentityId,
          currency: agentWallet.currency,
        },
      },
      // A merged identity may own more than one historical UserWallet. Prefer
      // the oldest funded scoped wallet, with id as a stable tie-breaker.
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true },
    });

    let reserved:
      | Awaited<ReturnType<typeof reserveConversationWalletUsage>>
      | null = null;
    for (const candidate of candidates) {
      try {
        reserved = await reserveConversationWalletUsage(
          {
            userAgentWalletId: candidate.id,
            audienceIdentityId: canonicalAudienceIdentityId,
            representativeId,
            conversationId: run.conversationId,
            generationRunId: runId,
            tokenAmount,
            currency: agentWallet.currency,
            idempotencyKey: `generation:${runId}:wallet-reserve`,
          },
          tx as unknown as UsageChargeClient,
        );
        break;
      } catch (error) {
        // The candidate query is only a hint. Another run may consume that
        // wallet before this reservation reaches its fenced write. The dual-
        // ledger reserve fails before mutation when the balance is gone, so it
        // is safe to try the next canonical wallet. Serializable retry handles
        // a conflict discovered at transaction commit.
        if (error instanceof InsufficientAgentUsageCreditsError) continue;
        throw error;
      }
    }
    if (!reserved) return null;

    const walletReservation = {
      usageChargeId: reserved.usageCharge.id,
      tokenAmount: reserved.usageCharge.reservedTokenAmount,
    };
    const currentSnapshot =
      run.runtimePolicySnapshot
      && typeof run.runtimePolicySnapshot === "object"
      && !Array.isArray(run.runtimePolicySnapshot)
        ? run.runtimePolicySnapshot as Prisma.JsonObject
        : {};
    await tx.generationRun.update({
      where: { id: runId },
      data: {
        runtimePolicySnapshot: {
          ...currentSnapshot,
          billingMode: "service_credit",
          walletReservation,
        },
      },
    });
    return walletReservation;
  });
}

export async function claimNextGenerationWorkItem(
  options: {
    telegramWorkerEnabled?: boolean;
    processingLeaseMs?: number;
  } = {},
): Promise<ClaimedGenerationWorkItem | null> {
  return runConversationWriteTransaction(async (tx) => {
    const selectedCandidates = await tx.$queryRaw<Array<{
      id: string;
      aggregateId: string;
      conversationId: string | null;
      status: string;
      attemptCount: number;
    }>>`
      SELECT
        outbox."id",
        outbox."aggregateId",
        run."conversationId" AS "conversationId",
        outbox."status",
        outbox."attemptCount"
      FROM "OutboxEvent" AS outbox
      LEFT JOIN "GenerationRun" AS run
        ON run."id" = outbox."aggregateId"
      WHERE outbox."eventType" IN ('generation.requested', 'generation.workspace.requested')
        AND outbox."availableAt" <= NOW()
        AND (
          (
            outbox."status" IN ('PENDING', 'FAILED')
            AND outbox."attemptCount" < ${GENERATION_WORK_MAX_ATTEMPTS}
          )
          OR outbox."status" = 'PROCESSING'
        )
      ORDER BY
        CASE
          WHEN outbox."status" = 'PROCESSING'
            AND outbox."attemptCount" >= ${GENERATION_WORK_MAX_ATTEMPTS}
          THEN 0
          ELSE 1
        END,
        outbox."createdAt" ASC
      LIMIT 1
    `;
    const selectedCandidate = selectedCandidates[0];
    if (!selectedCandidate) return null;

    if (selectedCandidate.conversationId) {
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(
          hashtext(${selectedCandidate.conversationId})
        )
      `;
    }
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${selectedCandidate.aggregateId}))
    `;
    const lockedCandidates = await tx.$queryRaw<Array<{
      id: string;
      aggregateId: string;
      status: string;
      attemptCount: number;
      runStatus: string | null;
      conversationId: string | null;
      outputMessageId: string | null;
      publishedName: string | null;
    }>>`
      SELECT
        outbox."id",
        outbox."aggregateId",
        outbox."status",
        outbox."attemptCount",
        run."status" AS "runStatus",
        run."conversationId" AS "conversationId",
        run."outputMessageId" AS "outputMessageId",
        version."snapshot" #>> '{identity,displayName}' AS "publishedName"
      FROM "OutboxEvent" AS outbox
      LEFT JOIN "GenerationRun" AS run
        ON run."id" = outbox."aggregateId"
      LEFT JOIN "Conversation" AS conversation ON conversation.id = run."conversationId"
      LEFT JOIN "RepresentativeVersion" AS version
        ON version.id = run."representativeVersionId" AND version."representativeId" = conversation."representativeId"
        AND version.status = 'PUBLISHED'
      WHERE outbox."id" = ${selectedCandidate.id}
        AND outbox."eventType" IN ('generation.requested', 'generation.workspace.requested')
        AND outbox."availableAt" <= NOW()
        AND run."conversationId"
          IS NOT DISTINCT FROM ${selectedCandidate.conversationId}
        AND (
          (
            outbox."status" IN ('PENDING', 'FAILED')
            AND outbox."attemptCount" < ${GENERATION_WORK_MAX_ATTEMPTS}
          )
          OR outbox."status" = 'PROCESSING'
        )
      FOR UPDATE OF outbox SKIP LOCKED
    `;
    const candidate = lockedCandidates[0];
    if (!candidate) return null;

    if (candidate.status === "PROCESSING" && candidate.attemptCount > 0) {
      if (
        candidate.runStatus === GenerationRunStatus.COMPLETED
        && candidate.outputMessageId
        && candidate.conversationId
      ) {
        const uncertainAttempt = await tx.messageDeliveryAttempt.findUnique({
          where: {
            messageId_attemptNumber: {
              messageId: candidate.outputMessageId,
              attemptNumber: candidate.attemptCount,
            },
          },
          select: { status: true, attemptPhase: true, externalMessageId: true, providerCallStartedAt: true, responseReceivedAt: true },
        });
        const externalMessageId = readGenerationProviderAcceptance(uncertainAttempt);
        if (externalMessageId) {
          await finalizeAcceptedGenerationDeliveryInTransaction(tx, {
            runId: candidate.aggregateId, outboxId: candidate.id, attemptNumber: candidate.attemptCount,
            messageId: candidate.outputMessageId, conversationId: candidate.conversationId,
            externalMessageId,
          });
          return null;
        }
        if (
          uncertainAttempt?.status === MessageDeliveryAttemptStatus.PROCESSING
          && generationDeliveryMayHaveReachedProvider(uncertainAttempt.attemptPhase)
        ) {
          await terminalizeGenerationMessageDeliveryInTransaction(tx, {
            outboxId: candidate.id,
            attemptNumber: candidate.attemptCount,
            runId: candidate.aggregateId,
            messageId: candidate.outputMessageId,
            conversationId: candidate.conversationId,
            messageStatus: MessageDeliveryStatus.FAILED,
            attemptStatus:
              MessageDeliveryAttemptStatus.RECONCILIATION_REQUIRED,
            failureCode: "provider_outcome_unknown_after_lease_expiry",
            failureReason:
              "Delivery lease expired after provider execution may have started; automatic retry is disabled.",
          });
          return null;
        }
        if (
          uncertainAttempt?.status === MessageDeliveryAttemptStatus.PROCESSING
          && ([
            MessageDeliveryAttemptPhase.CREATED,
            MessageDeliveryAttemptPhase.CLAIMED,
            MessageDeliveryAttemptPhase.CALL_PREPARED,
          ] as MessageDeliveryAttemptPhase[]).includes(
            uncertainAttempt.attemptPhase,
          )
        ) {
          const leaseExpiredAt = new Date();
          await transitionMessageDeliveryAttemptInTransaction(tx, {
            messageId: candidate.outputMessageId,
            conversationId: candidate.conversationId,
            attemptNumber: candidate.attemptCount,
            idempotencyKey:
              `generation-message:${candidate.outputMessageId}:attempt:${candidate.attemptCount}`,
            expectedStatuses: [MessageDeliveryAttemptStatus.PROCESSING],
            status: MessageDeliveryAttemptStatus.FAILED,
            attemptPhase: MessageDeliveryAttemptPhase.LEASE_EXPIRED,
            leaseToken: null,
            failureCode: "delivery_lease_expired_before_provider_call",
            failureReason:
              "The delivery lease expired before provider execution; a new fenced attempt may retry.",
            completedAt: leaseExpiredAt,
          });
          await tx.message.updateMany({
            where: {
              id: candidate.outputMessageId,
              deliveryStatus: MessageDeliveryStatus.PROCESSING,
            },
            data: {
              deliveryStatus: MessageDeliveryStatus.FAILED,
              failureCode: "delivery_lease_expired_before_provider_call",
              failureReason:
                "The delivery lease expired before provider execution and is safe to retry.",
            },
          });
        }
      }
    }

    if (
      candidate.status === "PROCESSING"
      && candidate.attemptCount >= GENERATION_WORK_MAX_ATTEMPTS
    ) {
      await terminalizeExpiredGenerationLease(
        tx,
        candidate.aggregateId,
        candidate.id,
        {},
      );
      return null;
    }

    const processingLeaseMs = Math.max(
      GENERATION_WORK_LEASE_DURATION_MS,
      options.processingLeaseMs ?? GENERATION_WORK_LEASE_DURATION_MS,
    );
    const outbox = await tx.outboxEvent.update({
      where: { id: candidate.id },
      data: {
        status: "PROCESSING",
        attemptCount: { increment: 1 },
        availableAt: new Date(Date.now() + processingLeaseMs),
        processedAt: null,
        lastError: null,
      },
    });
    const runId = outbox.aggregateId;
    const run = await tx.generationRun.findUnique({
      where: { id: runId },
      include: {
        inputMessage: {
          include: {
            attachments: {
              select: {
                id: true,
                fileName: true,
                mimeType: true,
                sizeBytes: true,
              },
            },
            channelBinding: {
              include: {
                representativeBinding: {
                  select: {
                    status: true,
                    desiredState: true,
                    healthStatus: true,
                    connectionId: true,
                    externalUserId: true,
                    telegramBotConnectionId: true,
                    endpointAssignmentRevision: true,
                    endpointLifecycleRevision: true,
                    telegramBotConnection: {
                      select: {
                        id: true,
                        botId: true,
                        status: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
        outputMessage: true,
        episode: {
          select: {
            workspaceSnapshotId: true,
            representativeVersionId: true,
          },
        },
        conversation: {
          include: {
            representative: {
              select: {
                ownerId: true,
                slug: true,
                lifecycleState: true,
                activeVersionId: true,
                publicMode: true,
                channelBindings: webAdmissionSelect,
                runtimePolicyOverlays: {
                  where: { enabled: true },
                  select: {
                    enabled: true,
                    priority: true,
                    startsAt: true,
                    expiresAt: true,
                    payload: true,
                  },
                },
              },
            },
            channelBindings: {
              include: {
                representativeBinding: {
                  select: {
                    status: true,
                    desiredState: true,
                    healthStatus: true,
                    connectionId: true,
                    externalUserId: true,
                    telegramBotConnectionId: true,
                    endpointAssignmentRevision: true,
                    endpointLifecycleRevision: true,
                    telegramBotConnection: {
                      select: {
                        id: true,
                        botId: true,
                        status: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!run) {
      await tx.outboxEvent.update({
        where: { id: outbox.id },
        data: { status: "DEAD_LETTER", lastError: "generation_run_not_found" },
      });
      return null;
    }
    if (run.status === GenerationRunStatus.CANCELED) {
      await releaseConversationEntitlementByGenerationRunId(
        {
          generationRunId: run.id,
          reason: "generation_run_canceled",
        },
        tx as unknown as ServiceEntitlementClient,
      );
      const walletReservation = readGenerationWalletReservation(
        run.runtimePolicySnapshot,
      );
      if (
        walletReservation
      ) {
        await releaseConversationWalletUsage(
          {
            usageChargeId: walletReservation.usageChargeId,
            expectedGenerationRunId: run.id,
            failed: true,
            reason: "generation_run_canceled",
            idempotencyKey: `generation:${run.id}:release`,
          },
          tx as unknown as UsageChargeClient,
        );
      }
      await tx.outboxEvent.update({
        where: { id: outbox.id },
        data: { status: "PROCESSED", processedAt: new Date() },
      });
      return null;
    }
    // The episode identifies the formal version, not the instruction revision
    // for later messages. Never substitute the current pointer on a retry.
    let workspaceExecution: ClaimedGenerationWorkItem["workspaceExecution"];
    const matchesEnqueue = matchesEnqueueRecord(outbox, run);
    if (matchesEnqueue && run.status !== GenerationRunStatus.COMPLETED && run.workspaceSnapshotId && run.representativeVersionId) {
      try {
        const { snapshotId, prompt, patches, legacyRole } = await readExecution(tx, {
          ownerId: run.conversation.representative.ownerId, representativeId: run.conversation.representativeId,
          versionId: run.representativeVersionId, snapshotId: run.workspaceSnapshotId,
        });
        workspaceExecution = { snapshotId, prompt, patches, ...(legacyRole ? { legacyRole } : {}) };
      } catch (error) {
        if (!(error instanceof InvalidWorkspacePin)) throw error;
      }
    }
    if (
      run.status !== GenerationRunStatus.COMPLETED
      && (
        !matchesEnqueue ||
        ((run.workspaceSnapshotId != null || run.episode?.workspaceSnapshotId != null) && !workspaceExecution) ||
        !run.representativeVersionId ||
        (
          run.episodeId
          && (
            !run.episode?.representativeVersionId
            || run.episode.representativeVersionId !== run.representativeVersionId
          )
        )
      )
    ) {
      const failedAt = new Date();
      const failureReason =
        "The generation run has no valid representative version pin or differs from its conversation episode.";
      await releaseConversationEntitlementByGenerationRunId(
        {
          generationRunId: run.id,
          reason: "representative_version_context_mismatch",
        },
        tx as unknown as ServiceEntitlementClient,
      );
      await tx.generationRun.update({
        where: { id: run.id },
        data: {
          status: GenerationRunStatus.FAILED,
          errorCode: "representative_version_context_mismatch",
          errorMessage: failureReason,
          completedAt: failedAt,
        },
      });
      await tx.message.update({
        where: { id: run.inputMessageId },
        data: {
          deliveryStatus: MessageDeliveryStatus.FAILED,
          failureCode: "representative_version_context_mismatch",
          failureReason:
            "The generation run has no valid representative version pin or differs from its conversation episode.",
        },
      });
      await tx.outboxEvent.update({
        where: { id: outbox.id },
        data: {
          status: "DEAD_LETTER",
          lastError: "representative_version_context_mismatch",
        },
      });
      const walletReservation = readGenerationWalletReservation(
        run.runtimePolicySnapshot,
      );
      if (
        walletReservation
      ) {
        await releaseConversationWalletUsage(
          {
            usageChargeId: walletReservation.usageChargeId,
            expectedGenerationRunId: run.id,
            failed: true,
            reason: "representative_version_context_mismatch",
            idempotencyKey: `generation:${run.id}:release`,
          },
          tx as unknown as UsageChargeClient,
        );
      }
      return null;
    }

    const inputBinding = run.inputMessage.channelBinding;
    const matrixBinding = inputBinding?.kind === RepresentativeChannelKind.MATRIX
      ? inputBinding
      : run.conversation.channelBindings.find(
      (binding) => binding.kind === RepresentativeChannelKind.MATRIX,
      );
    const telegramBinding = inputBinding?.kind === RepresentativeChannelKind.TELEGRAM
      ? inputBinding
      : run.conversation.channelBindings.find(
      (binding) => binding.kind === RepresentativeChannelKind.TELEGRAM,
      );
    const channel = inputBinding
      ? inputBinding.kind === RepresentativeChannelKind.MATRIX
        ? "matrix"
        : inputBinding.kind === RepresentativeChannelKind.TELEGRAM
          ? "telegram"
          : "web"
      : matrixBinding
        ? "matrix"
        : telegramBinding
          ? "telegram"
          : "web";
    const activeBinding = channel === "matrix"
      ? matrixBinding
      : channel === "telegram"
        ? telegramBinding
        : inputBinding?.kind === RepresentativeChannelKind.WEB
          ? inputBinding
          : run.conversation.channelBindings.find(
              (binding) => binding.kind === RepresentativeChannelKind.WEB,
            );

    if (channel === "telegram" && options.telegramWorkerEnabled === false) {
      await tx.outboxEvent.update({
        where: { id: outbox.id },
        data: {
          status: "PENDING",
          attemptCount: { decrement: 1 },
          availableAt: new Date(Date.now() + telegramWorkerOwnershipRetryMs),
          lastError: "telegram_worker_not_delivery_owner",
        },
      });
      return null;
    }

    if (channel === "matrix") {
      const currentLifecycleRevision =
        matrixBinding?.representativeBinding?.endpointLifecycleRevision;
      const matrixLifecycleCurrent =
        Number.isSafeInteger(run.inputMessage.channelLifecycleRevision)
        && (run.inputMessage.channelLifecycleRevision ?? 0) > 0
        && Number.isSafeInteger(currentLifecycleRevision)
        && (currentLifecycleRevision ?? 0) > 0
        && run.inputMessage.channelLifecycleRevision
          === currentLifecycleRevision;
      const matrixEndpointAvailability = matrixBinding
        ? resolveMatrixDeliveryEndpointAvailability({
            conversationRepresentativeMatrixUserId:
              readMatrixRepresentativeUserId(matrixBinding.metadata),
            representativeMatrixUserId:
              matrixBinding.representativeBinding?.externalUserId,
            conversationRepresentativeAssignmentRevision:
              matrixBinding.representativeAssignmentRevision,
            representativeAssignmentRevision:
              matrixBinding.representativeBinding
                ?.endpointAssignmentRevision,
          })
        : null;
      const matrixBindingSafe = matrixBinding
        ? await lockAndVerifyMatrixDirectBinding(tx, {
            id: matrixBinding.id,
            externalConversationId: matrixBinding.externalConversationId,
          })
        : false;
      if (
        matrixEndpointAvailability?.available === false
        || !matrixBindingSafe
        || !matrixLifecycleCurrent
      ) {
        const failureCode = matrixEndpointAvailability?.available === false
          ? matrixEndpointAvailability.code
          : !matrixBindingSafe
            ? "matrix_private_room_not_verified"
            : "matrix_channel_lifecycle_reactivated";
        const failureReason =
          matrixEndpointAvailability?.available === false
            ? "Generation canceled because the Matrix room belongs to a previously assigned representative identity."
            : !matrixBindingSafe
            ? "Generation canceled because the Matrix room is no longer a verified private conversation."
            : "Generation canceled because it belongs to an earlier Matrix channel activation.";
        if (run.status !== GenerationRunStatus.COMPLETED) {
          await releaseConversationEntitlementByGenerationRunId(
            {
              generationRunId: run.id,
              reason: failureCode,
            },
            tx as unknown as ServiceEntitlementClient,
          );
        }
        if (run.status === GenerationRunStatus.COMPLETED) {
          if (run.outputMessage) {
            await terminalizeGenerationMessageDeliveryInTransaction(tx, {
              outboxId: outbox.id,
              attemptNumber: outbox.attemptCount,
              runId: run.id,
              messageId: run.outputMessage.id,
              conversationId: run.conversationId,
              messageStatus: MessageDeliveryStatus.CANCELED,
              attemptStatus: MessageDeliveryAttemptStatus.CANCELED,
              failureCode,
              failureReason:
                matrixEndpointAvailability?.available === false
                  ? "Matrix delivery was canceled because this room belongs to a previously assigned representative identity."
                  : !matrixBindingSafe
                  ? "Matrix delivery was canceled because the room is no longer a verified private conversation."
                  : "Matrix delivery was canceled because it belongs to an earlier channel activation.",
            });
          } else {
            const deadLettered = await tx.outboxEvent.updateMany({
              where: {
                id: outbox.id,
                status: "PROCESSING",
                attemptCount: outbox.attemptCount,
              },
              data: {
                status: "DEAD_LETTER",
                processedAt: new Date(),
                lastError: failureCode,
              },
            });
            if (deadLettered.count !== 1) {
              throw new Error("Generation delivery lost its missing-output outbox fence.");
            }
          }
          return null;
        } else {
          const walletReservation = readGenerationWalletReservation(
            run.runtimePolicySnapshot,
          );
          if (
            walletReservation
          ) {
            await releaseConversationWalletUsage(
              {
                usageChargeId: walletReservation.usageChargeId,
                expectedGenerationRunId: run.id,
                failed: true,
                reason: failureCode,
                idempotencyKey: `generation:${run.id}:release`,
              },
              tx as unknown as UsageChargeClient,
            );
          }
          const canceledAt = new Date();
          await tx.generationRun.update({
            where: { id: run.id },
            data: {
              status: GenerationRunStatus.CANCELED,
              errorCode: failureCode,
              errorMessage: failureReason,
              canceledAt,
            },
          });
          await tx.message.update({
            where: { id: run.inputMessageId },
            data: {
              deliveryStatus: MessageDeliveryStatus.CANCELED,
              failureCode,
              failureReason:
                matrixEndpointAvailability?.available === false
                  ? "The Matrix room belongs to a previously assigned representative identity."
                  : !matrixBindingSafe
                  ? "The Matrix room is no longer a verified private conversation."
                  : "The request belongs to an earlier Matrix channel activation.",
            },
          });
        }
        const canceledOutbox = await tx.outboxEvent.updateMany({
          where: {
            id: outbox.id,
            status: "PROCESSING",
            attemptCount: outbox.attemptCount,
          },
          data: { status: "DEAD_LETTER", lastError: failureCode },
        });
        if (canceledOutbox.count !== 1) {
          throw new Error("Canceled generation lost its outbox fence.");
        }
        return null;
      }
    }

    if (run.status === GenerationRunStatus.COMPLETED) {
      if (!run.outputMessage?.text) {
        if (run.outputMessage) {
          await terminalizeGenerationMessageDeliveryInTransaction(tx, {
            outboxId: outbox.id,
            attemptNumber: outbox.attemptCount,
            runId: run.id,
            messageId: run.outputMessage.id,
            conversationId: run.conversationId,
            messageStatus: MessageDeliveryStatus.FAILED,
            attemptStatus: MessageDeliveryAttemptStatus.DEAD_LETTER,
            failureCode: "completed_generation_output_missing",
            failureReason: "Completed generation has no deliverable output text.",
          });
        } else {
          const missingOutputOutbox = await tx.outboxEvent.updateMany({
            where: {
              id: outbox.id,
              status: "PROCESSING",
              attemptCount: outbox.attemptCount,
            },
            data: {
              status: "DEAD_LETTER",
              processedAt: new Date(),
              lastError: "completed_generation_output_missing",
            },
          });
          if (missingOutputOutbox.count !== 1) {
            throw new Error("Missing generation output lost its outbox fence.");
          }
          await releasePendingGenerationDeliveryBillingInTransaction(tx, {
            generationRunId: run.id,
            reason: "completed_generation_output_missing",
            releasedAt: new Date(),
          });
        }
        return null;
      }
      if (run.outputMessage.externalMessageId
        || (channel === "web" && run.outputMessage.deliveryStatus === MessageDeliveryStatus.SENT)) {
        await finalizeAcceptedGenerationDeliveryInTransaction(tx, {
          runId: run.id, outboxId: outbox.id, conversationId: run.conversationId, messageId: run.outputMessage.id,
          attemptNumber: outbox.attemptCount,
          externalMessageId: run.outputMessage.externalMessageId ?? null,
        });
        return null;
      }
    }

    const technicalDelivery = channel === "web" && run.status === GenerationRunStatus.COMPLETED
      && !!v2Binding(run.contextSnapshot);
    if (technicalDelivery && !await currentV2Delivery(tx, run.id, run.conversationId, run.outputMessage!.id)) {
      await stopV2Run(tx, run.conversationId, run.id, "v2_delivery_revoked", "system");
      return null;
    }
    const lifecycle = run.conversation.representative.lifecycleState;
    const availability = resolveChannelAvailability({
      channel,
      lifecycleState: technicalDelivery && lifecycle === "PAUSED" ? "PUBLISHED" : lifecycle,
      activeVersionId: run.conversation.representative.activeVersionId,
      publicMode: run.conversation.representative.publicMode,
      binding: channel === "web"
        ? activeBinding && webAdmission(run.conversation.representative.channelBindings?.[0], activeBinding.representativeBindingId) || null
        : activeBinding?.representativeBinding ? {
            legacyStatus: activeBinding.representativeBinding.status,
            desiredState: activeBinding.representativeBinding.desiredState,
            healthStatus: activeBinding.representativeBinding.healthStatus,
          } : null,
      ...(channel === "telegram" && activeBinding
        ? {
            telegramEndpoint: {
              conversationConnectionId: activeBinding.connectionId,
              representativeConnectionId:
                activeBinding.representativeBinding?.connectionId,
              conversationRepresentativeAssignmentRevision:
                activeBinding.representativeAssignmentRevision,
              representativeAssignmentRevision:
                activeBinding.representativeBinding
                  ?.endpointAssignmentRevision,
              ...(outbox.connectionId?.trim()
                ? { expectedConnectionId: outbox.connectionId }
                : {}),
              representativeTelegramBotConnectionId:
                activeBinding.representativeBinding?.telegramBotConnectionId,
              representativeTelegramBot:
                activeBinding.representativeBinding?.telegramBotConnection,
            },
          }
        : {}),
      ...(channel === "matrix" && activeBinding
        ? {
            matrixEndpoint: {
              conversationRepresentativeMatrixUserId:
                readMatrixRepresentativeUserId(activeBinding.metadata),
              representativeMatrixUserId:
                activeBinding.representativeBinding?.externalUserId,
              conversationRepresentativeAssignmentRevision:
                activeBinding.representativeAssignmentRevision,
              representativeAssignmentRevision:
                activeBinding.representativeBinding
                  ?.endpointAssignmentRevision,
            },
          }
        : {}),
      overlays: (run.conversation.representative.runtimePolicyOverlays ?? []).map((overlay) => ({
        ...overlay,
        payload: isJsonRecord(overlay.payload) ? overlay.payload : {},
      })),
    });
    if (!availability.available) {
      if (technicalDelivery) {
        await stopV2Run(tx, run.conversationId, run.id, "v2_delivery_revoked", "system");
        return null;
      }
      if (run.status === GenerationRunStatus.COMPLETED) {
        if (
          availability.code === "telegram_connection_reassigned"
          || availability.code === "matrix_identity_reassigned"
        ) {
          const identityReassigned =
            availability.code === "matrix_identity_reassigned";
          if (run.outputMessage) {
            await terminalizeGenerationMessageDeliveryInTransaction(tx, {
              outboxId: outbox.id,
              attemptNumber: outbox.attemptCount,
              runId: run.id,
              messageId: run.outputMessage.id,
              conversationId: run.conversationId,
              messageStatus: MessageDeliveryStatus.CANCELED,
              attemptStatus: MessageDeliveryAttemptStatus.CANCELED,
              failureCode: availability.code,
              failureReason:
                identityReassigned
                  ? "Matrix delivery was canceled because this room belongs to a previously assigned representative identity."
                  : "Telegram delivery was canceled because this conversation belongs to a previously assigned Bot.",
            });
          } else {
            const canceledOutbox = await tx.outboxEvent.updateMany({
              where: {
                id: outbox.id,
                status: "PROCESSING",
                attemptCount: outbox.attemptCount,
              },
              data: {
                status: "DEAD_LETTER",
                processedAt: new Date(),
                lastError: availability.code,
              },
            });
            if (canceledOutbox.count !== 1) {
              throw new Error("Canceled generation output lost its outbox fence.");
            }
          }
          return null;
        }
        await tx.outboxEvent.update({
          where: { id: outbox.id },
          data: {
            status: "FAILED",
            attemptCount: { decrement: 1 },
            availableAt: new Date(Date.now() + telegramWorkerOwnershipRetryMs),
            lastError: availability.code,
          },
        });
        return null;
      }
      const canceledAt = new Date();
      const failureReason =
        availability.code === "telegram_connection_reassigned"
          ? "Generation canceled because this Telegram conversation belongs to a previously assigned Bot."
          : availability.code === "matrix_identity_reassigned"
            ? "Generation canceled because this Matrix room belongs to a previously assigned representative identity."
          : `Generation canceled because ${availability.code}.`;
      await releaseConversationEntitlementByGenerationRunId(
        {
          generationRunId: run.id,
          reason: availability.code,
        },
        tx as unknown as ServiceEntitlementClient,
      );
      const walletReservation = readGenerationWalletReservation(
        run.runtimePolicySnapshot,
      );
      if (
        walletReservation
      ) {
        await releaseConversationWalletUsage(
          {
            usageChargeId: walletReservation.usageChargeId,
            expectedGenerationRunId: run.id,
            failed: true,
            reason: availability.code,
            idempotencyKey: `generation:${run.id}:release`,
          },
          tx as unknown as UsageChargeClient,
        );
      }
      await tx.generationRun.update({
        where: { id: run.id },
        data: {
          status: GenerationRunStatus.CANCELED,
          errorCode: availability.code,
          errorMessage: failureReason,
          canceledAt,
        },
      });
      await tx.message.update({
        where: { id: run.inputMessageId },
        data: {
          deliveryStatus: MessageDeliveryStatus.CANCELED,
          failureCode: availability.code,
          failureReason:
            availability.code === "telegram_connection_reassigned"
              ? "This Telegram conversation belongs to a previously assigned Bot."
              : availability.code === "matrix_identity_reassigned"
                ? "This Matrix room belongs to a previously assigned representative identity."
              : "The channel is not currently available.",
        },
      });
      await tx.outboxEvent.update({
        where: { id: outbox.id },
        data: { status: "DEAD_LETTER", lastError: availability.code },
      });
      return null;
    }
    const matrixVirtualUser = channel === "matrix"
      ? await tx.matrixVirtualUserBinding.findFirst({
          where: {
            representativeId: run.conversation.representativeId,
            kind: "REPRESENTATIVE",
            enabled: true,
          },
          select: { matrixUserId: true },
        })
      : null;
    const walletReservation = readGenerationWalletReservation(
      run.runtimePolicySnapshot,
    );
    // Never consult the representative's mutable commerce setting here. The
    // ingress snapshot is the authority for the lifetime of this run.
    const accessPolicy = readGenerationAccessPolicy(
      run.runtimePolicySnapshot,
    );
    const usageExemptReason = readGenerationUsageExemptReason(
      run.runtimePolicySnapshot,
    );
    const telegramConnectionId =
      channel === "telegram"
        ? activeBinding?.representativeBinding?.connectionId || null
        : null;
    if (run.status !== GenerationRunStatus.COMPLETED) {
      await tx.generationRun.update({
        where: { id: run.id },
        data: {
          status: GenerationRunStatus.PROCESSING,
          startedAt: run.startedAt || new Date(),
          attemptCount: { increment: 1 },
        },
      });
      await tx.message.update({
        where: { id: run.inputMessageId },
        data: { deliveryStatus: MessageDeliveryStatus.PROCESSING },
      });
    }

    return {
      outboxId: outbox.id,
      leaseAttempt: outbox.attemptCount,
      runId: run.id,
      ...(run.contextSnapshot !== null ? { contextSnapshot: run.contextSnapshot } : {}),
      representativeVersionId: run.representativeVersionId,
      ...(workspaceExecution ? { workspaceExecution } : {}),
      representativeSlug: run.conversation.representative.slug,
      // A pending draft rename cannot change an existing reply's public signature.
      // Runtime setup rejects missing published identities before generation.
      representativeName: candidate.publishedName?.trim() ?? "",
      conversationId: run.conversationId,
      contactId: run.conversation.contactId,
      ...(run.conversation.audienceIdentityId
        ? { audienceIdentityId: run.conversation.audienceIdentityId }
        : {}),
      controlState: run.conversation.state,
      ...(run.conversation.collectorState !== null
        ? { collectorState: run.conversation.collectorState }
        : {}),
      ...(run.episodeId ? { episodeId: run.episodeId } : {}),
      ...(run.episodeId !== run.inputMessage.episodeId && readClarificationRetryBinding(run, run.inputMessage)
        ? { clarificationInputFromPreviousEpisode: true as const }
        : {}),
      inputMessageId: run.inputMessageId,
      userText: run.inputMessage.text || "",
      inputAttachments: (run.inputMessage.attachments ?? []).map((attachment) => ({
        id: attachment.id,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType || "application/octet-stream",
        sizeBytes: attachment.sizeBytes || 0,
      })),
      ...(run.inputMessage.senderId
        ? { sourceSenderId: run.inputMessage.senderId }
        : {}),
      ...(activeBinding?.connectionId
        ? { privateChannelConnectionId: activeBinding.connectionId }
        : {}),
      channel,
      ...(activeBinding
        ? { externalConversationId: activeBinding.externalConversationId }
        : {}),
      ...(telegramConnectionId
        ? { telegramConnectionId }
        : {}),
      ...(matrixVirtualUser ? { matrixSenderUserId: matrixVirtualUser.matrixUserId } : {}),
      ...(
        channel === "matrix"
        && Number.isSafeInteger(run.inputMessage.channelLifecycleRevision)
        && (run.inputMessage.channelLifecycleRevision ?? 0) > 0
          ? {
              matrixEndpointLifecycleRevision:
                run.inputMessage.channelLifecycleRevision!,
            }
          : {}
      ),
      ...(run.status === GenerationRunStatus.COMPLETED && run.outputMessage
        ? {
            deliveryOnly: true,
            outputMessageId: run.outputMessage.id,
            outputText: run.outputMessage.text!,
          }
        : {}),
      ...(accessPolicy
        ? {
            accessMode: accessPolicy.accessMode,
            effectiveFreeReplyLimit: accessPolicy.effectiveFreeReplyLimit,
          }
        : {}),
      ...(walletReservation ? { walletReservation } : {}),
      ...(usageExemptReason ? { usageExemptReason } : {}),
      usage: {
        freeRepliesUsed: run.conversation.freeRepliesUsed,
        passUnlocked:
          Boolean(run.conversation.passUnlockedAt)
          || Boolean(walletReservation),
        deepHelpUnlocked: Boolean(run.conversation.deepHelpUnlockedAt),
      },
    };
  });
}

/**
 * Extend a claimed work item's visibility lease.
 *
 * `attemptCount` fences stale workers: once another worker reclaims the row,
 * the older attempt can no longer renew it.
 */
export async function renewGenerationWorkItemLease(input: {
  outboxId: string;
  leaseAttempt: number;
}): Promise<boolean> {
  const leaseExpiresAt = new Date(
    Date.now() + GENERATION_WORK_LEASE_DURATION_MS,
  );
  const renewed = await prisma.outboxEvent.updateMany({
    where: {
      id: input.outboxId,
      status: "PROCESSING",
      attemptCount: input.leaseAttempt,
    },
    data: { availableAt: leaseExpiresAt },
  });
  return renewed.count === 1;
}

async function terminalizeExpiredGenerationLease(
  tx: Prisma.TransactionClient,
  runId: string,
  outboxId: string,
  options: {
    errorCode?: string;
    errorMessage?: string;
  } = {},
) {
  const now = new Date();
  const errorCode =
    options.errorCode ?? GENERATION_WORK_LEASE_EXHAUSTED_ERROR;
  const errorMessage =
    options.errorMessage
    ?? "The conversation worker stopped renewing its lease and exhausted all retry attempts.";
  const run = await tx.generationRun.findUnique({
    where: { id: runId },
    select: {
      id: true,
      status: true,
      inputMessageId: true,
      outputMessageId: true,
      conversationId: true,
      episodeId: true,
      runtimePolicySnapshot: true,
      contextSnapshot: true,
    },
  });
  if (!run) {
    await tx.outboxEvent.update({
      where: { id: outboxId },
      data: {
        status: "DEAD_LETTER",
        lastError: "generation_run_not_found",
      },
    });
    return;
  }
  if (run.status === GenerationRunStatus.COMPLETED) {
    const deliveryOutbox = await tx.outboxEvent.findUnique({
      where: { id: outboxId },
      select: { attemptCount: true, status: true },
    });
    if (!deliveryOutbox) {
      throw new Error("Expired generation delivery has no outbox.");
    }
    await releasePendingGenerationDeliveryBillingInTransaction(tx, {
      generationRunId: run.id,
      reason: GENERATION_WORK_LEASE_EXHAUSTED_ERROR,
      releasedAt: now,
    });
    if (run.outputMessageId) {
      const failedMessage = await tx.message.updateMany({
        where: {
          id: run.outputMessageId,
          deliveryStatus: {
            in: [
              MessageDeliveryStatus.QUEUED,
              MessageDeliveryStatus.PROCESSING,
              MessageDeliveryStatus.FAILED,
            ],
          },
        },
        data: {
          deliveryStatus: MessageDeliveryStatus.FAILED,
          failureCode: GENERATION_WORK_LEASE_EXHAUSTED_ERROR,
          failureReason:
            "The channel delivery worker exhausted all retry attempts.",
        },
      });
      if (failedMessage.count !== 1) {
        throw new Error("Expired generation delivery lost its message fence.");
      }
      await transitionMessageDeliveryAttemptInTransaction(tx, {
        messageId: run.outputMessageId,
        conversationId: run.conversationId,
        attemptNumber: deliveryOutbox.attemptCount,
        idempotencyKey:
          `generation-message:${run.outputMessageId}:attempt:${deliveryOutbox.attemptCount}`,
        expectedStatuses: [
          MessageDeliveryAttemptStatus.QUEUED,
          MessageDeliveryAttemptStatus.PROCESSING,
          MessageDeliveryAttemptStatus.FAILED,
        ],
        status: MessageDeliveryAttemptStatus.DEAD_LETTER,
        failureCode: GENERATION_WORK_LEASE_EXHAUSTED_ERROR,
        failureReason:
          "The channel delivery worker exhausted all retry attempts.",
        completedAt: now,
      });
    }
    const deadLetteredOutbox = await tx.outboxEvent.updateMany({
      where: {
        id: outboxId,
        status: deliveryOutbox.status,
        attemptCount: deliveryOutbox.attemptCount,
      },
      data: {
        status: "DEAD_LETTER",
        processedAt: now,
        lastError: GENERATION_WORK_LEASE_EXHAUSTED_ERROR,
      },
    });
    if (deadLetteredOutbox.count !== 1) {
      throw new Error("Expired generation delivery lost its outbox fence.");
    }
    return;
  }
  if (run.status === GenerationRunStatus.CANCELED) {
    await tx.outboxEvent.update({
      where: { id: outboxId },
      data: {
        status: "PROCESSED",
        processedAt: now,
        lastError: null,
      },
    });
    return;
  }
  const executionReference = await tx.toolExecution.findUnique({
    where: { generationOutboxId: outboxId },
    select: { id: true },
  });
  if (executionReference) {
    await tx.$executeRaw`
      SELECT "id"
      FROM "ToolExecution"
      WHERE "id" = ${executionReference.id}
      FOR UPDATE
    `;
  }
  const inFlightExecution =
    executionReference
      ? await tx.toolExecution.findUnique({
          where: { id: executionReference.id },
          select: {
            id: true,
            sessionId: true,
            status: true,
            session: {
              select: {
                generationRunId: true,
              },
            },
          },
        })
      : null;
  const executionMatchesGeneration = Boolean(
    inFlightExecution
    && inFlightExecution.session?.generationRunId === run.id,
  );
  if (
    inFlightExecution
    && executionMatchesGeneration
    && inFlightExecution.status !== "RUNNING"
  ) {
    await tx.outboxEvent.update({
      where: { id: outboxId },
      data: {
        status: "PENDING",
        attemptCount: 0,
        availableAt: now,
        processedAt: null,
        lastError: "generation_execution_replay_pending",
      },
    });
    return;
  }
  const fencedInFlightExecution =
    inFlightExecution && executionMatchesGeneration
      ? await tx.toolExecution.updateMany({
          where: {
            id: inFlightExecution.id,
            status: "RUNNING",
          },
          data: {
            status: "FAILED",
            finishedAt: now,
            executionLeaseToken: null,
          },
        })
      : { count: 0 };
  if (
    fencedInFlightExecution.count === 1
    && inFlightExecution?.sessionId
  ) {
    await tx.computeSession.updateMany({
      where: { id: inFlightExecution.sessionId },
      data: {
        status: "IDLE",
        failureReason: "generation_execution_result_unknown",
        lastHeartbeatAt: now,
      },
    });
  }

  await tx.generationRun.update({
    where: { id: run.id },
    data: {
      status: GenerationRunStatus.FAILED,
      errorCode,
      errorMessage,
      completedAt: now,
    },
  });
  await tx.message.update({
    where: { id: run.inputMessageId },
    data: {
      deliveryStatus: MessageDeliveryStatus.FAILED,
      failureCode: errorCode,
      failureReason: errorMessage,
    },
  });
  await tx.conversation.updateMany({
    where: {
      id: run.conversationId,
      state: { notIn: ["HUMAN_ACTIVE", "NEEDS_HUMAN"] },
    },
    data: { state: "FAILED" },
  });
  if (run.episodeId) {
    await tx.conversationEpisode.updateMany({
      where: {
        id: run.episodeId,
        status: {
          in: [
            ConversationEpisodeStatus.ACTIVE,
            ConversationEpisodeStatus.WAITING_APPROVAL,
          ],
        },
      },
      data: { status: ConversationEpisodeStatus.FAILED },
    });
  }
  await tx.outboxEvent.update({
    where: { id: outboxId },
    data: {
      status: "DEAD_LETTER",
      lastError: errorCode,
    },
  });

  const executionRequiresReconciliation =
    fencedInFlightExecution.count === 1;
  if (!executionRequiresReconciliation) {
    await releaseConversationEntitlementByGenerationRunId(
      {
        generationRunId: run.id,
        reason: errorCode,
      },
      tx as unknown as ServiceEntitlementClient,
    );
  }
  const walletReservation = readGenerationWalletReservation(
    run.runtimePolicySnapshot,
  );
  if (walletReservation && !executionRequiresReconciliation) {
    await releaseConversationWalletUsage(
      {
        usageChargeId: walletReservation.usageChargeId,
        expectedGenerationRunId: run.id,
        failed: true,
        reason: errorCode,
        idempotencyKey: `generation:${run.id}:release`,
      },
      tx as unknown as UsageChargeClient,
    );
  }
}

export async function loadGenerationRecentTurns(input: {
  representativeId: string;
  conversationId: string;
  beforeMessageId: string;
  limit?: number;
  focusCurrentTask?: boolean;
  /** V2 reference metadata only; never replays prior assistant/tool bodies. */
  includeRequestState?: boolean;
}) {
  const [before, policy] = await Promise.all([
    prisma.message.findUnique({
      where: { id: input.beforeMessageId },
      select: { createdAt: true, episodeId: true },
    }),
    prisma.representativeMemoryPolicy.findUnique({
      where: { representativeId: input.representativeId },
      select: { shortTermMemoryEnabled: true },
    }),
  ]);

  // Short-term context historically existed before it became configurable.
  // A missing policy therefore preserves the existing same-episode behavior,
  // while an explicit false value fails closed to the current message only.
  if (policy?.shortTermMemoryEnabled === false || !before?.episodeId) {
    return [];
  }

  const rows = await prisma.message.findMany({
    where: {
      conversationId: input.conversationId,
      episodeId: before.episodeId,
      redactedAt: null,
      text: { not: null },
      createdAt: { lt: before.createdAt },
      // Outbound replies can contain facts injected from a source that has
      // since been disabled or deleted. Re-injecting that text as an
      // unclassified recent turn would bypass the new generation's UseRun
      // and defeat immediate recall revocation. Keep only audience-authored
      // short-term context; every system/representative fact must be
      // re-authorized through the current generation ledger.
      senderType: MessageSenderType.AUDIENCE,
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: input.limit || 10,
    select: { id: true, senderType: true, text: true, createdAt: true },
  });
  let selected = rows.reverse();
  let anchorId: string | undefined;
  if (input.focusCurrentTask) {
    const previous = await prisma.generationRun.findFirst({
      where: { conversationId: input.conversationId, episodeId: before.episodeId, createdAt: { lt: before.createdAt } },
      orderBy: { createdAt: "desc" }, select: { contextSnapshot: true },
    });
    const stored = previous?.contextSnapshot as { agentTrace?: { conversationFocus?: { anchorMessageId?: unknown; parameterMessageId?: unknown } } } | null;
    const reference = stored?.agentTrace?.conversationFocus?.anchorMessageId;
    if (typeof reference === "string") {
      // A model-picked reference is only a hint. Re-read the visitor's original
      // message under the same episode/deletion/identity boundaries before use.
      const anchor = await prisma.message.findFirst({ where: {
        id: reference, conversationId: input.conversationId, episodeId: before.episodeId,
        senderType: MessageSenderType.AUDIENCE, redactedAt: null, text: { not: null }, createdAt: { lt: before.createdAt },
      }, select: { id: true, senderType: true, text: true, createdAt: true } });
      if (anchor) {
        anchorId = anchor.id;
        selected = [anchor, ...selected.filter(row => row.id !== anchor.id && row.createdAt >= anchor.createdAt)];
        const parameterId=stored?.agentTrace?.conversationFocus?.parameterMessageId;
        if (typeof parameterId==='string' && !selected.some(row=>row.id===parameterId)) {
          const parameter=await prisma.message.findFirst({where:{id:parameterId,conversationId:input.conversationId,episodeId:before.episodeId,
            senderType:MessageSenderType.AUDIENCE,redactedAt:null,text:{not:null},createdAt:{lt:before.createdAt}},select:{id:true,senderType:true,text:true,createdAt:true}});
          if(parameter) selected.splice(1,0,parameter);
        }
      }
    }
    // Legacy conversations have no focus reference. Bootstrap from recent
    // context, never present all old topics as a backlog of user commands.
    if (!anchorId) selected = selected.slice(-3);
  }
  const requestStates = new Map<string, string>();
  if (input.includeRequestState && selected.length) {
    const requests = await prisma.generationRun.findMany({ where: {
      conversationId: input.conversationId, episodeId: before.episodeId,
      conversation: { representativeId: input.representativeId },
      inputMessageId: { in: selected.map(message => message.id) }, createdAt: { lt: before.createdAt },
    }, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { inputMessageId: true, status: true, contextSnapshot: true } });
    for (const request of requests) {
      if (requestStates.has(request.inputMessageId)) continue;
      const snapshot = isJsonRecord(request.contextSnapshot) ? request.contextSnapshot : {};
      const trace = isJsonRecord(snapshot.agentTrace) ? snapshot.agentTrace : {};
      const state = request.status === "CANCELED" ? "cancelled" : request.status === "FAILED" ? "failed"
        : trace.runtime === "delegate-agent-v2" && typeof trace.status === "string"
        && ["completed", "partial", "waiting_user", "failed", "cancelled"].includes(trace.status) ? trace.status
        : request.status === "COMPLETED" ? "answered" : "in_progress";
      requestStates.set(request.inputMessageId, state);
    }
  }
  return selected.map((message, index) => ({
    id: message.id ?? `recent-${index + 1}`,
    direction: "inbound" as const,
    messageText: message.text || "",
    createdAt: message.createdAt?.toISOString() ?? new Date(0).toISOString(),
    ...(input.focusCurrentTask ? { taskAnchor: message.id === anchorId } : {}),
    ...(input.includeRequestState ? { requestState: requestStates.get(message.id) ?? "unknown" } : {}),
  }));
}

/**
 * Loads only the audience-visible state required to continue a conversation.
 * Raw task input, approval payloads, private notes, and internal identifiers
 * never cross this boundary into the model runtime.
 */
export async function loadConversationOperationalContext(input: {
  representativeId: string;
  conversationId: string;
  audienceIdentityId?: string;
}) {
  const now = new Date();
  const [conversation, pendingApproval, activeHandoff, entitlementAccounts] =
    await Promise.all([
      prisma.conversation.findFirst({
        where: {
          id: input.conversationId,
          representativeId: input.representativeId,
          ...(input.audienceIdentityId ? { audienceIdentityId: input.audienceIdentityId } : {}),
        },
        select: { state: true, collectorState: true },
      }),
      prisma.approvalRequest.findFirst({
        where: {
          conversationId: input.conversationId,
          representativeId: input.representativeId,
          status: "PENDING",
          OR: [
            { expiresAt: null },
            { expiresAt: { gt: now } },
          ],
        },
        orderBy: [{ requestedAt: "desc" }, { id: "desc" }],
        select: { expiresAt: true },
      }),
      prisma.handoffRequest.findFirst({
        where: {
          conversationId: input.conversationId,
          representativeId: input.representativeId,
          status: {
            in: [
              HandoffStatus.OPEN,
              HandoffStatus.REVIEWING,
              HandoffStatus.ACCEPTED,
            ],
          },
        },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        select: { status: true },
      }),
      input.audienceIdentityId
        ? prisma.serviceEntitlementAccount.findMany({
            where: {
              audienceIdentityId: input.audienceIdentityId,
              representativeId: input.representativeId,
              status: "ACTIVE",
              OR: [
                { expiresAt: null },
                { expiresAt: { gt: now } },
              ],
            },
            select: { remainingUnits: true },
          })
        : Promise.resolve([]),
    ]);

  if (!conversation) return null;
  const collector = readStructuredCollectorState(conversation.collectorState);
  const remainingUnits = entitlementAccounts.reduce(
    (total, account) => total + Math.max(0, account.remainingUnits),
    0,
  );

  return {
    conversationState: conversation.state,
    ...(collector
      ? {
          activeCollector: {
            kind: collector.kind,
            intent: collector.intent,
            stepIndex: collector.stepIndex,
          },
        }
      : {}),
    ...(pendingApproval
      ? {
          pendingApproval: {
            // This control endpoint may run after source withdrawal and without
            // a new model budget. Never echo a derived action title or filename.
            requestedActionSummary: "An action is waiting for approval.",
            ...(pendingApproval.expiresAt
              ? { expiresAt: pendingApproval.expiresAt.toISOString() }
              : {}),
          },
        }
      : {}),
    ...(activeHandoff
      ? { activeHandoff: { status: activeHandoff.status } }
      : {}),
    ...(input.audienceIdentityId
      ? {
          serviceEntitlement: {
            available: remainingUnits > 0,
            remainingUnits,
          },
        }
      : {}),
  };
}

export async function deferGenerationRunForHuman(input: {
  runId: string;
  outboxId: string;
  leaseAttempt: number;
}) {
  return runConversationWriteTransaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.runId}))`;
    await fenceGenerationWorkLease(tx, input);
    const current = await tx.generationRun.findUnique({
      where: { id: input.runId },
    });
    if (!current) throw new Error("Generation run not found.");
    if (
      current.status === GenerationRunStatus.COMPLETED ||
      current.status === GenerationRunStatus.CANCELED
    ) {
      return current;
    }

    await releaseConversationEntitlementByGenerationRunId(
      {
        generationRunId: input.runId,
        reason: "generation_deferred_for_human",
      },
      tx as unknown as ServiceEntitlementClient,
    );
    const walletReservation = readGenerationWalletReservation(
      current.runtimePolicySnapshot,
    );
    let releasedSnapshot: Prisma.InputJsonObject | null = null;
    if (
      walletReservation
    ) {
      await releaseConversationWalletUsage(
        {
          usageChargeId: walletReservation.usageChargeId,
          expectedGenerationRunId: current.id,
          reason: "generation_deferred_to_human",
          idempotencyKey: `generation:${current.id}:release`,
        },
        tx as unknown as UsageChargeClient,
      );
      releasedSnapshot = markGenerationWalletReleased(
        current.runtimePolicySnapshot,
        new Date(),
      );
    }
    const run = await tx.generationRun.update({
      where: { id: input.runId },
      data: {
        status: GenerationRunStatus.WAITING_HUMAN,
        ...(releasedSnapshot
          ? { runtimePolicySnapshot: releasedSnapshot }
          : {}),
      },
    });
    const completedOutbox = await tx.outboxEvent.updateMany({
      where: {
        id: input.outboxId,
        aggregateType: "generation_run",
        aggregateId: run.id,
        eventType: generationRequests,
        status: "PROCESSING",
        attemptCount: input.leaseAttempt,
      },
      data: { status: "PROCESSED", processedAt: new Date() },
    });
    if (completedOutbox.count !== 1) {
      throw new GenerationWorkLeaseLostError(
        input.outboxId,
        input.leaseAttempt,
      );
    }
    return run;
  });
}

async function finalizeAcceptedGenerationDeliveryInTransaction(tx: Prisma.TransactionClient, input: {
  runId: string;
  outboxId: string;
  conversationId: string;
  messageId: string;
  attemptNumber: number;
  externalMessageId: string | null;
}) {
  const acceptedAt = new Date();
  const message = await tx.message.updateMany({
    where: {
      id: input.messageId, conversationId: input.conversationId,
      deliveryStatus: { in: ["QUEUED", "PROCESSING", "FAILED", "SENT"] },
      OR: [{ externalMessageId: null }, { externalMessageId: input.externalMessageId }],
    },
    data: { deliveryStatus: "SENT", externalMessageId: input.externalMessageId, failureCode: null, failureReason: null },
  });
  const outbox = await tx.outboxEvent.updateMany({
    where: { id: input.outboxId, status: "PROCESSING", attemptCount: input.attemptNumber },
    data: { status: "PROCESSED", processedAt: acceptedAt, lastError: null },
  });
  if (message.count !== 1 || outbox.count !== 1) {
    throw new Error("Accepted generation delivery lost its original state.");
  }
  await transitionMessageDeliveryAttemptInTransaction(tx, {
    messageId: input.messageId, conversationId: input.conversationId, attemptNumber: input.attemptNumber,
    idempotencyKey: `generation-message:${input.messageId}:attempt:${input.attemptNumber}`,
    expectedStatuses: ["QUEUED", "PROCESSING", "FAILED", "PROVIDER_ACCEPTED"],
    status: "CONFIRMED", attemptPhase: "COMPLETED", leaseToken: null,
    externalMessageId: input.externalMessageId, completedAt: acceptedAt,
  });
  await finalizeGenerationDeliveryBillingInTransaction(tx, {
    generationRunId: input.runId, outputMessageId: input.messageId, deliveredAt: acceptedAt,
  });
}

export async function markGenerationDeliveryComplete(input: {
  runId: string;
  outboxId: string;
  leaseAttempt: number;
  outputMessageId: string;
  deliveryAdmission: GenerationMessageDeliveryAdmission;
  externalMessageId?: string;
}) {
  const outcome = await runConversationWriteTransaction(async (tx) => {
    const deliveryConversationId = await resolveMessageConversationId(
      tx,
      input.outputMessageId,
    );
    const run = await tx.generationRun.findUnique({
      where: { id: input.runId },
      select: {
        id: true,
        conversationId: true,
        outputMessageId: true,
        contextSnapshot: true,
        runtimePolicySnapshot: true,
        provider: true,
        costCents: true,
        conversation: {
          select: { representativeId: true, contactId: true, sourceChannel: true },
        },
      },
    });
    const publishToWeb = run?.conversation.sourceChannel === "web"
      && run.outputMessageId === input.outputMessageId
      && run.conversationId === deliveryConversationId;
    if (publishToWeb) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${deliveryConversationId}))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.runId}))`;
    }
    if (publishToWeb && v2Binding(run?.contextSnapshot)
      && !await currentV2Delivery(tx, input.runId, deliveryConversationId, input.outputMessageId)) {
      await stopV2Run(tx, deliveryConversationId, input.runId, "v2_delivery_revoked", "system");
      return "source_revoked" as const;
    }
    const currentDelivery = await validateGenerationMessageDeliveryCompletionInTransaction(
      tx,
      { ...input, conversationId: deliveryConversationId },
      publishToWeb,
    );
    if (currentDelivery !== true) return currentDelivery;
    if (!run) throw new Error("Generation run not found during delivery completion.");
    if (run.outputMessageId !== input.outputMessageId) {
      throw new Error("Output message does not belong to the generation run.");
    }
    if (run.conversationId !== deliveryConversationId) {
      throw new Error("Output message does not belong to the generation conversation.");
    }
    const deliveredAt = new Date();
    if (publishToWeb) {
      await persistGenerationDeliveryResultInTransaction(tx, input);
    }
    await finalizeGenerationDeliveryBillingInTransaction(tx, {
      generationRunId: run.id,
      outputMessageId: input.outputMessageId,
      deliveredAt,
    });
    const deliveredMessage = await tx.message.updateMany({
      where: {
        id: input.outputMessageId,
        deliveryStatus: MessageDeliveryStatus.PROCESSING,
        ...(publishToWeb ? { redactedAt: null } : {}),
      },
      data: {
        deliveryStatus: MessageDeliveryStatus.SENT,
        ...(input.externalMessageId ? { externalMessageId: input.externalMessageId } : {}),
        failureCode: null,
        failureReason: null,
      },
    });
    if (deliveredMessage.count !== 1) {
      throw new GenerationWorkLeaseLostError(
        input.outboxId,
        input.leaseAttempt,
      );
    }
    await transitionMessageDeliveryAttemptInTransaction(tx, {
      messageId: input.outputMessageId,
      conversationId: run.conversationId,
      attemptNumber: input.leaseAttempt,
      idempotencyKey:
        `generation-message:${input.outputMessageId}:attempt:${input.leaseAttempt}`,
      expectedStatuses: [
        MessageDeliveryAttemptStatus.PROCESSING,
        MessageDeliveryAttemptStatus.PROVIDER_ACCEPTED,
      ],
      status: MessageDeliveryAttemptStatus.CONFIRMED,
      attemptPhase: MessageDeliveryAttemptPhase.COMPLETED,
      leaseToken: null,
      externalMessageId: input.externalMessageId ?? null,
      completedAt: deliveredAt,
    });
    const completedOutbox = await tx.outboxEvent.updateMany({
      where: {
        id: input.outboxId,
        aggregateType: "generation_run",
        aggregateId: input.runId,
        eventType: generationRequests,
        status: "PROCESSING",
        attemptCount: input.leaseAttempt,
      },
      data: { status: "PROCESSED", processedAt: deliveredAt, lastError: null },
    });
    if (completedOutbox.count !== 1) {
      throw new GenerationWorkLeaseLostError(
        input.outboxId,
        input.leaseAttempt,
      );
    }
    await tx.eventAudit.upsert({
      where: { id: deterministicConversationAuditId("delivery", input.runId) },
      update: {},
      create: {
        id: deterministicConversationAuditId("delivery", input.runId),
        representativeId: run.conversation.representativeId,
        contactId: run.conversation.contactId,
        conversationId: run.conversationId,
        type: "MESSAGE_ANSWERED",
        payload: {
          generationRunId: input.runId,
          outputMessageId: input.outputMessageId,
          deliveryStatus: "sent",
          ...(input.externalMessageId
            ? { externalMessageId: input.externalMessageId }
            : {}),
        },
      },
    });
    for (const material of readDeliveredMaterialsFromTurnTrace(run.contextSnapshot)) {
      await tx.eventAudit.upsert({
        where: {
          id: deterministicConversationAuditId(
            "material",
            `${input.runId}:${material.id}`,
          ),
        },
        update: {},
        create: {
          id: deterministicConversationAuditId(
            "material",
            `${input.runId}:${material.id}`,
          ),
          representativeId: run.conversation.representativeId,
          contactId: run.conversation.contactId,
          conversationId: run.conversationId,
          type: "MATERIAL_SENT",
          payload: {
            generationRunId: input.runId,
            outputMessageId: input.outputMessageId,
            materialId: material.id,
            title: material.title,
            url: material.url,
          },
        },
      });
    }
    return true;
  });
  if (outcome === "source_revoked") throw new GenerationMemoryDeliveryBlockedError();
  if (!outcome) throw new GenerationPlanDeliverySupersededError();
}

type GenerationMessageDeliveryCoordinates = {
  conversationId: string;
  runId: string;
  outboxId: string;
  leaseAttempt: number;
  outputMessageId: string;
};

export type GenerationMessageDeliveryFenceInput =
  GenerationMessageDeliveryCoordinates & {
    deliveryAdmission: GenerationMessageDeliveryAdmission;
  };

type GenerationDeliveryKind = "answer" | "business_receipt" | "context_limit_notice" | "other_notice";

type GenerationMatrixDeliveryTarget = { roomId: string; senderUserId: string };

function readGenerationDeliveryKind(content: Prisma.JsonValue | null | undefined): GenerationDeliveryKind | undefined {
  const kind = isJsonRecord(content) ? content.generationDeliveryKind : undefined;
  switch (kind) {
    case "answer":
    case "business_receipt":
    case "context_limit_notice":
    case "other_notice":
      return kind;
    default:
      return undefined;
  }
}

async function persistGenerationDeliveryResultInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    runId: string;
    outputMessageId: string;
    leaseAttempt: number;
    deliveryText?: string;
    sourceVerificationNotice?: boolean;
    providerTarget?: GenerationMatrixDeliveryTarget;
  },
) {
  const message = await tx.message.findUnique({
    where: { id: input.outputMessageId },
    select: { content: true, text: true, redactedAt: true, conversation: { select: { sourceChannel: true } } },
  });
  if (!message || message.redactedAt || !message.text) {
    throw new Error("Generation delivery text is unavailable.");
  }
  const channel = message.conversation?.sourceChannel;
  if ((channel === "matrix" || channel === "telegram")
    && isJsonRecord(message.content) && message.content.citationProtocol === "reference-v1") {
    if (input.sourceVerificationNotice) {
      if (input.deliveryText !== privateChannelSourceVerificationUnavailableStatement) throw new AgentContextAuthorizationError();
    } else {
      const numberedText = await renderNumberedPrivateChannelCitationsInTransaction(tx, {
        generationRunId: input.runId, outputMessageId: input.outputMessageId, text: message.text,
      });
      if (numberedText === null) throw new AgentContextAuthorizationError();
      const expected = hasIncompletePublicKnowledge(message.content) ? `${publicKnowledgeIncompleteMessage}\n\n${numberedText}` : numberedText;
      if (numberedText !== message.text && input.deliveryText !== expected) throw new AgentContextAuthorizationError();
    }
  }
  const kind = input.sourceVerificationNotice
    ? "source_verification_notice"
    : readGenerationDeliveryKind(message.content) ?? "answer";
  const updated = await tx.message.updateMany({
    where: { id: input.outputMessageId, redactedAt: null, text: message.text },
    data: {
      content: {
        ...(isJsonRecord(message.content) ? message.content : {}),
        generationDeliveryResult: {
          version: 1,
          attemptNumber: input.leaseAttempt,
          kind,
          bodyHash: citationBodyHash(input.deliveryText ?? message.text),
          originalBodyHash: citationBodyHash(message.text),
          ...(input.providerTarget ? { matrixTarget: input.providerTarget } : {}),
        },
      },
    },
  });
  if (updated.count !== 1) {
    throw new Error("Generation delivery text changed before admission.");
  }
}

async function admitGenerationMessageProviderCallInTransaction(
  tx: Prisma.TransactionClient,
  input: GenerationMessageDeliveryFenceInput,
) {
  const attempt = await tx.messageDeliveryAttempt.findUnique({
    where: {
      messageId_attemptNumber: {
        messageId: input.outputMessageId,
        attemptNumber: input.deliveryAdmission.attemptNumber,
      },
    },
    select: {
      status: true,
      attemptPhase: true,
      leaseToken: true,
      leaseExpiresAt: true,
      deliveryOutboxId: true,
      deliveryLeaseAttempt: true,
      failureCode: true,
    },
  });
  if (
    attempt?.status === MessageDeliveryAttemptStatus.CANCELED
    && attempt.attemptPhase
      === MessageDeliveryAttemptPhase.CANCELED_BEFORE_START
    && attempt.failureCode === GENERATION_PLAN_DELIVERY_SUPERSEDED_ERROR
  ) {
    return false;
  }
  if (
    !attempt
    || attempt.leaseToken !== input.deliveryAdmission.leaseToken
    || attempt.deliveryOutboxId !== input.outboxId
    || attempt.deliveryLeaseAttempt !== input.leaseAttempt
    || attempt.leaseExpiresAt === null
    || attempt.leaseExpiresAt.getTime() <= Date.now()
    || attempt.status !== MessageDeliveryAttemptStatus.PROCESSING
    || attempt.attemptPhase !== MessageDeliveryAttemptPhase.CALL_PREPARED
  ) {
    if (
      attempt?.status === MessageDeliveryAttemptStatus.CANCELED
      || attempt?.status
        === MessageDeliveryAttemptStatus.RECONCILIATION_REQUIRED
    ) {
      return false;
    }
    throw new GenerationWorkLeaseLostError(
      input.outboxId,
      input.leaseAttempt,
    );
  }

  await fenceGenerationWorkLease(tx, input);
  const callStartedAt = new Date();
  const admitted = await tx.messageDeliveryAttempt.updateMany({
    where: {
      messageId: input.outputMessageId,
      attemptNumber: input.deliveryAdmission.attemptNumber,
      leaseToken: input.deliveryAdmission.leaseToken,
      deliveryOutboxId: input.outboxId,
      deliveryLeaseAttempt: input.leaseAttempt,
      status: MessageDeliveryAttemptStatus.PROCESSING,
      attemptPhase: MessageDeliveryAttemptPhase.CALL_PREPARED,
    },
    data: {
      attemptPhase: MessageDeliveryAttemptPhase.CALL_STARTED,
      providerCallStartedAt: callStartedAt,
    },
  });
  if (admitted.count !== 1) {
    throw new GenerationWorkLeaseLostError(
      input.outboxId,
      input.leaseAttempt,
    );
  }
  return true;
}

export async function admitGenerationMessageProviderDelivery(
  input: GenerationMessageDeliveryFenceInput & {
    deliveryText?: string;
    sourceVerificationNotice?: boolean;
    providerTarget?: GenerationMatrixDeliveryTarget;
  },
) {
  const admitted = await runConversationWriteTransaction(async (tx) => {
    const accepted = await admitGenerationMessageProviderCallInTransaction(tx, input);
    if (accepted && input.deliveryText !== undefined) {
      await persistGenerationDeliveryResultInTransaction(tx, input);
    }
    return accepted;
  });
  if (!admitted) throw new GenerationPlanDeliverySupersededError();
  return true;
}

async function validateGenerationMessageProviderAdmissionInTransaction(
  tx: Prisma.TransactionClient,
  input: GenerationMessageDeliveryFenceInput,
) {
  const attempt = await tx.messageDeliveryAttempt.findUnique({
    where: {
      messageId_attemptNumber: {
        messageId: input.outputMessageId,
        attemptNumber: input.deliveryAdmission.attemptNumber,
      },
    },
    select: {
      status: true,
      attemptPhase: true,
      leaseToken: true,
      deliveryOutboxId: true,
      deliveryLeaseAttempt: true,
    },
  });
  if (
    !attempt
    || attempt.leaseToken !== input.deliveryAdmission.leaseToken
    || attempt.deliveryOutboxId !== input.outboxId
    || attempt.deliveryLeaseAttempt !== input.leaseAttempt
  ) {
    throw new GenerationWorkLeaseLostError(
      input.outboxId,
      input.leaseAttempt,
    );
  }
  if (
    attempt.status === MessageDeliveryAttemptStatus.CANCELED
    || attempt.status === MessageDeliveryAttemptStatus.RECONCILIATION_REQUIRED
  ) return false;
  if (
    attempt.status !== MessageDeliveryAttemptStatus.PROCESSING
    || attempt.attemptPhase !== MessageDeliveryAttemptPhase.CALL_STARTED
  ) {
    throw new GenerationWorkLeaseLostError(
      input.outboxId,
      input.leaseAttempt,
    );
  }
  await fenceGenerationWorkLease(tx, input);
  return true;
}

async function markGenerationMessageProviderResponseReceivedInTransaction(
  tx: Prisma.TransactionClient,
  input: GenerationMessageDeliveryFenceInput,
  externalMessageId?: string,
) {
  const receivedAt = new Date();
  const received = await tx.messageDeliveryAttempt.updateMany({
    where: {
      messageId: input.outputMessageId,
      attemptNumber: input.deliveryAdmission.attemptNumber,
      leaseToken: input.deliveryAdmission.leaseToken,
      status: MessageDeliveryAttemptStatus.PROCESSING,
      attemptPhase: MessageDeliveryAttemptPhase.CALL_STARTED,
    },
    data: {
      attemptPhase: MessageDeliveryAttemptPhase.RESPONSE_RECEIVED,
      responseReceivedAt: receivedAt,
      ...(externalMessageId === undefined ? {} : { externalMessageId }),
    },
  });
  if (received.count !== 1) {
    throw new GenerationWorkLeaseLostError(
      input.outboxId,
      input.leaseAttempt,
    );
  }
}

async function validateGenerationMessageDeliveryCompletionInTransaction(
  tx: Prisma.TransactionClient,
  input: GenerationMessageDeliveryFenceInput,
  publishToWeb: boolean,
) {
  const attempt = await tx.messageDeliveryAttempt.findUnique({
    where: {
      messageId_attemptNumber: {
        messageId: input.outputMessageId,
        attemptNumber: input.deliveryAdmission.attemptNumber,
      },
    },
    select: {
      status: true,
      attemptPhase: true,
      leaseToken: true,
      deliveryOutboxId: true,
      deliveryLeaseAttempt: true,
    },
  });
  if (
    !attempt
    || attempt.leaseToken !== input.deliveryAdmission.leaseToken
    || attempt.deliveryOutboxId !== input.outboxId
    || attempt.deliveryLeaseAttempt !== input.leaseAttempt
  ) {
    throw new GenerationWorkLeaseLostError(
      input.outboxId,
      input.leaseAttempt,
    );
  }
  const awaitingCall = attempt.status === MessageDeliveryAttemptStatus.PROCESSING
    && attempt.attemptPhase === MessageDeliveryAttemptPhase.CALL_PREPARED;
  const callAccepted = (
    attempt.status === MessageDeliveryAttemptStatus.PROVIDER_ACCEPTED
    && attempt.attemptPhase
      === MessageDeliveryAttemptPhase.PROVIDER_ACCEPTED
  ) || (
    attempt.status === MessageDeliveryAttemptStatus.PROCESSING
    && attempt.attemptPhase
      === MessageDeliveryAttemptPhase.RESPONSE_RECEIVED
  );
  if (!awaitingCall || publishToWeb) await fenceGenerationWorkLease(tx, input);
  // The SENT commit publishes Web replies. A source may be withdrawn
  // after preparation and must still be valid in this transaction.
  if (publishToWeb && (awaitingCall || callAccepted)
    && !await revalidateGenerationMessageMemoryDeliveryInTransaction(tx, input)) return "source_revoked";
  if (awaitingCall) {
    const admitted = await admitGenerationMessageProviderCallInTransaction(tx, input);
    if (!admitted) return false;
    await markGenerationMessageProviderResponseReceivedInTransaction(tx, input);
    return true;
  }
  return callAccepted;
}

async function revalidateGenerationMessageMemoryDeliveryInTransaction(
  tx: Prisma.TransactionClient,
  input: GenerationMessageDeliveryCoordinates,
) {
  const message = await tx.message.findFirst({
    where: {
      id: input.outputMessageId,
      conversationId: input.conversationId,
    },
    select: { content: true, text: true, redactedAt: true, conversation: { select: { sourceChannel: true } } },
  });
  const available = message && !message.redactedAt;
  if (available && isSourceIndependentDeliveryAuthorized(
    message?.content,
    input.runId,
  )) return true;
  const grant = message?.conversation.sourceChannel === "web" && isJsonRecord(message.content)
    ? webPublicKnowledgeDeliveryProofSchema.safeParse(message.content.webPublicKnowledgeDeliveryProof).data
    : undefined;
  const authorizedWebKnowledge = grant?.generationRunId === input.runId
    && grant.conversationId === input.conversationId && grant.outputMessageId === input.outputMessageId
    && grant.bodyHash === citationBodyHash(message?.text ?? "") ? grant.grant : undefined;
  const contextAuthorized = available && await revalidateAgentContextDeliveryInTransaction(tx, { ...input, authorizedWebKnowledge });
  const memoryDelivery = contextAuthorized ? await revalidateMemoryUseDeliverySourcesInTransaction(
    tx,
    {
      generationRunId: input.runId,
      conversationId: input.conversationId,
      outputMessageId: input.outputMessageId,
    }, undefined, authorizedWebKnowledge,
  ) : { authorized: false as const };
  if (memoryDelivery.authorized) return true;

  const canceledAt = new Date();
  const canceled = await tx.message.updateMany({
    where: {
      id: input.outputMessageId,
      conversationId: input.conversationId,
      senderType: MessageSenderType.REPRESENTATIVE,
      deliveryStatus: {
        in: [
          MessageDeliveryStatus.QUEUED,
          MessageDeliveryStatus.PROCESSING,
          MessageDeliveryStatus.FAILED,
        ],
      },
    },
    data: {
      deliveryStatus: MessageDeliveryStatus.CANCELED,
      failureCode: GENERATION_MEMORY_DELIVERY_BLOCKED_ERROR,
      failureReason:
        "Delivery canceled because an injected source is no longer authorized.",
    },
  });
  const deadLettered = await tx.outboxEvent.updateMany({
    where: {
      id: input.outboxId,
      aggregateType: "generation_run",
      aggregateId: input.runId,
      eventType: generationRequests,
      status: "PROCESSING",
      attemptCount: input.leaseAttempt,
    },
    data: {
      status: "DEAD_LETTER",
      processedAt: canceledAt,
      lastError: GENERATION_MEMORY_DELIVERY_BLOCKED_ERROR,
    },
  });
  if (canceled.count !== 1 || deadLettered.count !== 1) {
    throw new GenerationWorkLeaseLostError(
      input.outboxId,
      input.leaseAttempt,
    );
  }
  await transitionMessageDeliveryAttemptInTransaction(tx, {
    messageId: input.outputMessageId,
    conversationId: input.conversationId,
    attemptNumber: input.leaseAttempt,
    idempotencyKey:
      `generation-message:${input.outputMessageId}:attempt:${input.leaseAttempt}`,
    expectedStatuses: [
      MessageDeliveryAttemptStatus.QUEUED,
      MessageDeliveryAttemptStatus.PROCESSING,
    ],
    status: MessageDeliveryAttemptStatus.CANCELED,
    failureCode: GENERATION_MEMORY_DELIVERY_BLOCKED_ERROR,
    failureReason:
      "Delivery canceled because an injected source is no longer authorized.",
    completedAt: canceledAt,
  });
  await releasePendingGenerationDeliveryBillingInTransaction(tx, {
    generationRunId: input.runId,
    reason: GENERATION_MEMORY_DELIVERY_BLOCKED_ERROR,
    releasedAt: canceledAt,
  });
  return false;
}

/**
 * Holds the contact + representative + channel memory coordinate fence across
 * the final provider side effect. Forget/delete uses the same advisory lock,
 * so either deletion commits first and this delivery is canceled, or the
 * provider side effect completes before deletion is allowed to commit.
 */
export async function withGenerationMessageProviderDeliveryFence<T>(
  tx: Prisma.TransactionClient,
  input: GenerationMessageDeliveryFenceInput,
  operation: () => Promise<T>,
  externalMessageIdFromResponse?: (value: T) => string,
): Promise<
  | { executed: true; value: T }
  | {
      executed: false;
      reason:
        | "memory_delivery_source_revoked"
        | "turn_plan_superseded_before_delivery";
    }
> {
  const admitted = await validateGenerationMessageProviderAdmissionInTransaction(
    tx,
    input,
  );
  if (!admitted) {
    return {
      executed: false,
      reason: "turn_plan_superseded_before_delivery",
    };
  }
  const authorized =
    await revalidateGenerationMessageMemoryDeliveryInTransaction(tx, input);
  if (!authorized) {
    return {
      executed: false,
      reason: "memory_delivery_source_revoked",
    };
  }
  const value = await operation();
  await markGenerationMessageProviderResponseReceivedInTransaction(
    tx,
    input,
    externalMessageIdFromResponse?.(value),
  );
  return { executed: true, value };
}

export async function prepareGenerationMessageChannelDelivery(input: {
  conversationId: string;
  runId: string;
  outboxId: string;
  leaseAttempt: number;
  outputMessageId: string;
}) {
  const outcome = await runConversationWriteTransaction(async (tx) => {
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))
    `;
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${input.runId}))
    `;
    await fenceGenerationWorkLease(tx, input);
    const conversation = await tx.conversation.findUnique({
      where: { id: input.conversationId },
      select: { state: true },
    });
    if (!conversation) throw new Error("Conversation not found.");
    const run = await tx.generationRun.findUnique({
      where: { id: input.runId },
      select: {
        conversationId: true,
        contextSnapshot: true,
        outputMessageId: true,
        outputMessage: {
          select: { content: true },
        },
      },
    });
    if (
      !run
      || run.conversationId !== input.conversationId
      || run.outputMessageId !== input.outputMessageId
    ) {
      throw new GenerationWorkLeaseLostError(
        input.outboxId,
        input.leaseAttempt,
      );
    }
    const memoryDeliveryAuthorized =
      await revalidateGenerationMessageMemoryDeliveryInTransaction(tx, input);
    if (!memoryDeliveryAuthorized) {
      return { blocked: true as const };
    }
    const technicalResult = !!v2Binding(run.contextSnapshot);
    if (technicalResult && !await currentV2Delivery(tx, input.runId, input.conversationId, input.outputMessageId)) {
      await stopV2Run(tx, input.conversationId, input.runId, "v2_delivery_revoked", "system");
      return { blocked: true as const };
    }
    const allowNeedsHumanDelivery =
      isNeedsHumanDeliveryAuthorized(
        run.outputMessage?.content,
        input.runId,
      );
    if (!technicalResult && (conversation.state === "HUMAN_ACTIVE"
      || (conversation.state === "NEEDS_HUMAN" && !allowNeedsHumanDelivery))) {
      throw new ConversationAiDeliveryControlError();
    }
    const prepared = await tx.message.updateMany({
      where: {
        id: input.outputMessageId,
        deliveryStatus: {
          in: [
            MessageDeliveryStatus.QUEUED,
            MessageDeliveryStatus.PROCESSING,
            MessageDeliveryStatus.FAILED,
          ],
        },
      },
      data: {
        deliveryStatus: MessageDeliveryStatus.PROCESSING,
        failureCode: null,
        failureReason: null,
      },
    });
    if (prepared.count !== 1) {
      throw new GenerationWorkLeaseLostError(
        input.outboxId,
        input.leaseAttempt,
      );
    }
    const deliveryLeaseToken = randomUUID();
    await transitionMessageDeliveryAttemptInTransaction(tx, {
      messageId: input.outputMessageId,
      conversationId: input.conversationId,
      attemptNumber: input.leaseAttempt,
      idempotencyKey:
        `generation-message:${input.outputMessageId}:attempt:${input.leaseAttempt}`,
      deliveryOutboxId: input.outboxId,
      deliveryLeaseAttempt: input.leaseAttempt,
      leaseToken: deliveryLeaseToken,
      expectedStatuses: [
        MessageDeliveryAttemptStatus.QUEUED,
        MessageDeliveryAttemptStatus.FAILED,
        MessageDeliveryAttemptStatus.PROCESSING,
      ],
      status: MessageDeliveryAttemptStatus.PROCESSING,
      attemptPhase: MessageDeliveryAttemptPhase.CALL_PREPARED,
      leaseExpiresAt: new Date(
        Date.now() + GENERATION_WORK_LEASE_DURATION_MS,
      ),
    });
    const renewed = await tx.outboxEvent.updateMany({
      where: {
        id: input.outboxId,
        status: "PROCESSING",
        attemptCount: input.leaseAttempt,
      },
      data: {
        availableAt: new Date(
          Date.now() + GENERATION_WORK_LEASE_DURATION_MS,
        ),
      },
    });
    if (renewed.count !== 1) {
      throw new GenerationWorkLeaseLostError(
        input.outboxId,
        input.leaseAttempt,
      );
    }
    return {
      blocked: false as const,
      preparation: {
        conversationState: conversation.state,
        allowNeedsHumanDelivery,
        ...(technicalResult ? { technicalResult: true } : {}),
        publicKnowledgeIncomplete: hasIncompletePublicKnowledge(run.outputMessage?.content),
        leaseExpiresAt: new Date(
          Date.now() + GENERATION_WORK_LEASE_DURATION_MS,
        ),
        deliveryAdmission: {
          attemptNumber: input.leaseAttempt,
          leaseToken: deliveryLeaseToken,
        } satisfies GenerationMessageDeliveryAdmission,
      },
    };
  });
  if (outcome.blocked) {
    // Throw only after the transaction commits the cancel/dead-letter writes.
    // Throwing inside the transaction would roll back the delivery fence.
    throw new GenerationMemoryDeliveryBlockedError();
  }
  return outcome.preparation;
}

function generationDeliveryMayHaveReachedProvider(phase: MessageDeliveryAttemptPhase) {
  return phase === MessageDeliveryAttemptPhase.CALL_STARTED
    || phase === MessageDeliveryAttemptPhase.RESPONSE_RECEIVED
    || phase === MessageDeliveryAttemptPhase.OUTCOME_UNKNOWN
    || phase === MessageDeliveryAttemptPhase.RECONCILIATION_REQUIRED;
}

function readGenerationProviderAcceptance(attempt: {
  status: MessageDeliveryAttemptStatus;
  attemptPhase: MessageDeliveryAttemptPhase;
  externalMessageId: string | null;
  providerCallStartedAt: Date | null;
  responseReceivedAt: Date | null;
} | null): string | null {
  if (!attempt?.externalMessageId) return null;
  if (attempt.status === "PROVIDER_ACCEPTED" && attempt.attemptPhase === "PROVIDER_ACCEPTED") return attempt.externalMessageId;
  if (attempt.status === "PROCESSING" && attempt.attemptPhase === "RESPONSE_RECEIVED"
    && attempt.providerCallStartedAt && attempt.responseReceivedAt && attempt.responseReceivedAt >= attempt.providerCallStartedAt) {
    return attempt.externalMessageId;
  }
  return null;
}

function channelRetryAt(input: {
  leaseAttempt: number;
  providerRejected?: boolean;
  providerRetryAfterMs?: number;
}, deadLetter: boolean) {
  const backoffMs = Math.min(60_000, 2 ** input.leaseAttempt * 1_000);
  const scheduledAt = Date.now();
  const delay = input.providerRetryAfterMs;
  if (!deadLetter && input.providerRejected && typeof delay === "number"
    && Number.isSafeInteger(delay) && delay > backoffMs) {
    const retryAt = new Date(scheduledAt + delay);
    if (Number.isFinite(retryAt.getTime())) return retryAt;
  }
  return new Date(scheduledAt + backoffMs);
}

export async function retryGenerationDelivery(input: {
  runId: string;
  outboxId: string;
  leaseAttempt: number;
  outputMessageId?: string;
  errorMessage: string;
  blockedToolProtocol?: true;
  providerOutcomeUnknown?: boolean;
  providerRejected?: boolean;
  providerRequestNotSent?: boolean;
  providerRetryAfterMs?: number;
  providerOutcomeCode?:
    | "telegram_provider_outcome_unknown"
    | "matrix_provider_outcome_unknown";
}) {
  await runConversationWriteTransaction(async (tx) => {
    const failedAt = new Date();
    await fenceGenerationWorkLease(tx, input);
    const attempt = input.outputMessageId ? await tx.messageDeliveryAttempt.findUnique({
      where: {
        messageId_attemptNumber: {
          messageId: input.outputMessageId,
          attemptNumber: input.leaseAttempt,
        },
      },
      select: { status: true, attemptPhase: true, externalMessageId: true, providerCallStartedAt: true, responseReceivedAt: true },
    }) : null;
    // A provider receipt already made it to the database. Reclaim will
    // finalize the original message without dispatching it again.
    if (attempt?.status === MessageDeliveryAttemptStatus.PROVIDER_ACCEPTED || readGenerationProviderAcceptance(attempt)) return;
    const providerRequestNotSent = input.providerRequestNotSent === true
      && attempt?.attemptPhase === MessageDeliveryAttemptPhase.CALL_STARTED;
    const providerOutcomeUnknown = input.providerOutcomeUnknown === true
      || Boolean(attempt && (
        attempt.externalMessageId
        || attempt.attemptPhase === MessageDeliveryAttemptPhase.OUTCOME_UNKNOWN
        || attempt.attemptPhase === MessageDeliveryAttemptPhase.RECONCILIATION_REQUIRED
        || (!providerRequestNotSent && !input.providerRejected && generationDeliveryMayHaveReachedProvider(attempt.attemptPhase))
      ));
    const deadLetter = input.blockedToolProtocol === true || providerOutcomeUnknown || input.leaseAttempt >= GENERATION_WORK_MAX_ATTEMPTS;
    const failureCode = providerOutcomeUnknown
      ? input.providerOutcomeCode ?? (input.providerOutcomeUnknown
        ? "telegram_provider_outcome_unknown"
        : "provider_outcome_unknown_after_dispatch")
      : input.blockedToolProtocol ? "tool_protocol_output_blocked"
      : deadLetter
        ? "generation_delivery_attempts_exhausted"
        : "channel_delivery_failed";
    if (input.outputMessageId) {
      const failedMessage = await tx.message.updateMany({
        where: {
          id: input.outputMessageId,
          deliveryStatus: {
            in: [
              MessageDeliveryStatus.QUEUED,
              MessageDeliveryStatus.PROCESSING,
              MessageDeliveryStatus.FAILED,
            ],
          },
        },
        data: {
          deliveryStatus: MessageDeliveryStatus.FAILED,
          failureCode,
          failureReason: input.errorMessage,
        },
      });
      if (failedMessage.count !== 1) {
        throw new GenerationWorkLeaseLostError(
          input.outboxId,
          input.leaseAttempt,
        );
      }
      await transitionMessageDeliveryAttemptInTransaction(tx, {
        messageId: input.outputMessageId,
        conversationId: await resolveMessageConversationId(
          tx,
          input.outputMessageId,
        ),
        attemptNumber: input.leaseAttempt,
        idempotencyKey:
          `generation-message:${input.outputMessageId}:attempt:${input.leaseAttempt}`,
        expectedStatuses: [
          MessageDeliveryAttemptStatus.QUEUED,
          MessageDeliveryAttemptStatus.PROCESSING,
          MessageDeliveryAttemptStatus.FAILED,
        ],
        status: providerOutcomeUnknown
          ? MessageDeliveryAttemptStatus.RECONCILIATION_REQUIRED
          : deadLetter
            ? MessageDeliveryAttemptStatus.DEAD_LETTER
            : MessageDeliveryAttemptStatus.FAILED,
        attemptPhase: providerOutcomeUnknown
          ? MessageDeliveryAttemptPhase.OUTCOME_UNKNOWN
          : MessageDeliveryAttemptPhase.FAILED_CONFIRMED,
        failureCode,
        failureReason: input.errorMessage,
      });
    }
    const availableAt = channelRetryAt(input, deadLetter);
    const failedOutbox = await tx.outboxEvent.updateMany({
      where: {
        id: input.outboxId,
        aggregateType: "generation_run",
        aggregateId: input.runId,
        eventType: generationRequests,
        status: "PROCESSING",
        attemptCount: input.leaseAttempt,
      },
      data: {
        status: deadLetter ? "DEAD_LETTER" : "FAILED",
        processedAt: deadLetter ? failedAt : null,
        lastError: failureCode,
        availableAt,
      },
    });
    if (failedOutbox.count !== 1) {
      throw new GenerationWorkLeaseLostError(
        input.outboxId,
        input.leaseAttempt,
      );
    }
    if (deadLetter) {
      await releasePendingGenerationDeliveryBillingInTransaction(tx, {
        generationRunId: input.runId,
        reason: failureCode,
        releasedAt: failedAt,
      });
    }
  });
}

export type ConversationMessageDeliveryKind =
  | "system_notification"
  | "representative_result";

async function transitionMessageDeliveryAttemptInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    messageId: string;
    conversationId: string;
    attemptNumber: number;
    idempotencyKey: string;
    expectedStatuses: MessageDeliveryAttemptStatus[];
    status: MessageDeliveryAttemptStatus;
    attemptPhase?: MessageDeliveryAttemptPhase;
    channelBindingId?: string | null;
    transport?: ChannelTransport | null;
    sourceProvider?: ChannelSourceProvider | null;
    connectionId?: string | null;
    leaseExpiresAt?: Date | null;
    availableAt?: Date;
    externalMessageId?: string | null;
    failureCode?: string | null;
    failureReason?: string | null;
    completedAt?: Date | null;
    deliveryOutboxId?: string | null;
    deliveryLeaseAttempt?: number | null;
    leaseToken?: string | null;
  },
) {
  const now = new Date();
  await tx.messageDeliveryAttempt.upsert({
    where: { idempotencyKey: input.idempotencyKey },
    create: {
      messageId: input.messageId,
      conversationId: input.conversationId,
      channelBindingId: input.channelBindingId ?? null,
      attemptNumber: input.attemptNumber,
      status: MessageDeliveryAttemptStatus.QUEUED,
      attemptPhase: MessageDeliveryAttemptPhase.CREATED,
      transport: input.transport ?? null,
      sourceProvider: input.sourceProvider ?? null,
      connectionId: input.connectionId ?? null,
      deliveryOutboxId: input.deliveryOutboxId ?? null,
      deliveryLeaseAttempt: input.deliveryLeaseAttempt ?? null,
      leaseToken: input.leaseToken ?? null,
      idempotencyKey: input.idempotencyKey,
      availableAt: input.availableAt ?? now,
    },
    update: {},
  });
  const transitioned = await tx.messageDeliveryAttempt.updateMany({
    where: {
      messageId: input.messageId,
      attemptNumber: input.attemptNumber,
      status: { in: input.expectedStatuses },
    },
    data: {
      status: input.status,
      attemptPhase: input.attemptPhase ?? resolveMessageDeliveryAttemptPhase(
        input.status,
      ),
      ...(input.channelBindingId !== undefined
        ? { channelBindingId: input.channelBindingId }
        : {}),
      ...(input.transport !== undefined ? { transport: input.transport } : {}),
      ...(input.sourceProvider !== undefined
        ? { sourceProvider: input.sourceProvider }
        : {}),
      ...(input.connectionId !== undefined
        ? { connectionId: input.connectionId }
        : {}),
      ...(input.deliveryOutboxId !== undefined
        ? { deliveryOutboxId: input.deliveryOutboxId }
        : {}),
      ...(input.deliveryLeaseAttempt !== undefined
        ? { deliveryLeaseAttempt: input.deliveryLeaseAttempt }
        : {}),
      ...(input.leaseToken !== undefined
        ? { leaseToken: input.leaseToken }
        : {}),
      leaseExpiresAt: input.leaseExpiresAt ?? null,
      ...(input.availableAt ? { availableAt: input.availableAt } : {}),
      ...(input.externalMessageId !== undefined
        ? { externalMessageId: input.externalMessageId }
        : {}),
      failureCode: input.failureCode ?? null,
      failureReason: input.failureReason ?? null,
      ...(input.status === MessageDeliveryAttemptStatus.PROCESSING
        ? { startedAt: now, completedAt: null }
        : input.status === MessageDeliveryAttemptStatus.QUEUED
          ? { completedAt: null }
          : { completedAt: input.completedAt ?? now }),
    },
  });
  if (transitioned.count !== 1) {
    throw new Error("Message delivery attempt lost its state transition fence.");
  }
}

function resolveMessageDeliveryAttemptPhase(
  status: MessageDeliveryAttemptStatus,
): MessageDeliveryAttemptPhase {
  switch (status) {
    case MessageDeliveryAttemptStatus.QUEUED:
      return MessageDeliveryAttemptPhase.CLAIMED;
    case MessageDeliveryAttemptStatus.PROCESSING:
      return MessageDeliveryAttemptPhase.CALL_PREPARED;
    case MessageDeliveryAttemptStatus.PROVIDER_ACCEPTED:
      return MessageDeliveryAttemptPhase.PROVIDER_ACCEPTED;
    case MessageDeliveryAttemptStatus.CONFIRMED:
      return MessageDeliveryAttemptPhase.COMPLETED;
    case MessageDeliveryAttemptStatus.FAILED:
    case MessageDeliveryAttemptStatus.DEAD_LETTER:
      return MessageDeliveryAttemptPhase.FAILED_CONFIRMED;
    case MessageDeliveryAttemptStatus.CANCELED:
      return MessageDeliveryAttemptPhase.CANCELED_BEFORE_START;
    case MessageDeliveryAttemptStatus.RECONCILIATION_REQUIRED:
      return MessageDeliveryAttemptPhase.RECONCILIATION_REQUIRED;
  }
}

async function recordProviderAcceptanceInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    messageId: string;
    conversationId: string;
    attemptNumber: number;
    idempotencyKey: string;
    externalMessageId: string;
    deliveryAdmission?: GenerationMessageDeliveryAdmission;
  },
) {
  await tx.messageDeliveryAttempt.upsert({
    where: { idempotencyKey: input.idempotencyKey },
    create: {
      messageId: input.messageId,
      conversationId: input.conversationId,
      attemptNumber: input.attemptNumber,
      status: MessageDeliveryAttemptStatus.QUEUED,
      idempotencyKey: input.idempotencyKey,
    },
    update: {},
  });
  const acceptedAt = new Date();
  const acceptedAttempt = await tx.messageDeliveryAttempt.updateMany({
    where: {
      messageId: input.messageId,
      attemptNumber: input.attemptNumber,
      ...(input.deliveryAdmission
        ? {
            leaseToken: input.deliveryAdmission.leaseToken,
          }
        : {}),
      ...(input.deliveryAdmission
        ? {
            status: MessageDeliveryAttemptStatus.PROCESSING,
            attemptPhase: {
              in: [
                MessageDeliveryAttemptPhase.CALL_STARTED,
                MessageDeliveryAttemptPhase.RESPONSE_RECEIVED,
              ],
            },
            OR: [{ externalMessageId: null }, { externalMessageId: input.externalMessageId }],
          }
        : { status: MessageDeliveryAttemptStatus.PROCESSING }),
    },
    data: {
      status: MessageDeliveryAttemptStatus.PROVIDER_ACCEPTED,
      attemptPhase: MessageDeliveryAttemptPhase.PROVIDER_ACCEPTED,
      externalMessageId: input.externalMessageId,
      leaseExpiresAt: null,
      completedAt: acceptedAt,
      failureCode: null,
      failureReason: null,
    },
  });
  if (acceptedAttempt.count !== 1) {
    const existing = await tx.messageDeliveryAttempt.findUnique({
      where: {
        messageId_attemptNumber: {
          messageId: input.messageId,
          attemptNumber: input.attemptNumber,
        },
      },
      select: { status: true, externalMessageId: true },
    });
    if (
      !existing
      || (
        existing.status !== MessageDeliveryAttemptStatus.PROVIDER_ACCEPTED
        && existing.status !== MessageDeliveryAttemptStatus.CONFIRMED
      )
      || existing.externalMessageId !== input.externalMessageId
    ) {
      throw new Error("Provider acceptance conflicts with the delivery attempt state.");
    }
  }
  const acceptedMessage = await tx.message.updateMany({
    where: {
      id: input.messageId,
      conversationId: input.conversationId,
      OR: [
        { externalMessageId: null },
        { externalMessageId: input.externalMessageId },
      ],
    },
    data: {
      externalMessageId: input.externalMessageId,
      failureCode: null,
      failureReason: null,
    },
  });
  if (acceptedMessage.count !== 1) {
    throw new Error("Provider acceptance conflicts with the persisted message evidence.");
  }
  return true;
}

export async function recordGenerationMessageProviderAcceptance(input: {
  runId: string;
  outboxId: string;
  leaseAttempt: number;
  outputMessageId: string;
  externalMessageId: string;
  deliveryAdmission: GenerationMessageDeliveryAdmission;
}) {
  return prisma.$transaction(async (tx) => {
    const [outbox, run] = await Promise.all([
      tx.outboxEvent.findUnique({
        where: { id: input.outboxId },
        select: { aggregateType: true, aggregateId: true, eventType: true },
      }),
      tx.generationRun.findUnique({
        where: { id: input.runId },
        select: { conversationId: true, outputMessageId: true },
      }),
    ]);
    if (
      !outbox
      || outbox.aggregateType !== "generation_run"
      || outbox.aggregateId !== input.runId
      || !generationRequests.in.includes(outbox.eventType)
      || !run
      || run.outputMessageId !== input.outputMessageId
    ) {
      throw new Error("Generation provider acceptance does not match its delivery context.");
    }
    return recordProviderAcceptanceInTransaction(tx, {
      messageId: input.outputMessageId,
      conversationId: run.conversationId,
      attemptNumber: input.leaseAttempt,
      idempotencyKey:
        `generation-message:${input.outputMessageId}:attempt:${input.leaseAttempt}`,
      externalMessageId: input.externalMessageId,
      deliveryAdmission: input.deliveryAdmission,
    });
  });
}

export async function recordConversationMessageProviderAcceptance(input: {
  outboxId: string;
  leaseAttempt: number;
  messageId: string;
  externalMessageId: string;
}) {
  return prisma.$transaction(async (tx) => {
    const outbox = await tx.outboxEvent.findUnique({
      where: { id: input.outboxId },
      select: {
        aggregateType: true,
        aggregateId: true,
        eventType: true,
        conversationId: true,
      },
    });
    if (
      !outbox?.conversationId
      || outbox.aggregateType !== "conversation_message"
      || outbox.aggregateId !== input.messageId
      || outbox.eventType !== "conversation.message.requested"
    ) {
      throw new Error("Conversation provider acceptance does not match its delivery context.");
    }
    return recordProviderAcceptanceInTransaction(tx, {
      messageId: input.messageId,
      conversationId: outbox.conversationId,
      attemptNumber: input.leaseAttempt,
      idempotencyKey:
        `conversation-message:${input.messageId}:attempt:${input.leaseAttempt}`,
      externalMessageId: input.externalMessageId,
    });
  });
}

export async function recordOperatorMessageProviderAcceptance(input: {
  outboxId: string;
  leaseAttempt: number;
  messageId: string;
  externalMessageId: string;
}) {
  return prisma.$transaction(async (tx) => {
    const outbox = await tx.outboxEvent.findUnique({
      where: { id: input.outboxId },
      select: {
        aggregateType: true,
        aggregateId: true,
        eventType: true,
        conversationId: true,
      },
    });
    if (
      !outbox?.conversationId
      || outbox.aggregateType !== "operator_message"
      || outbox.aggregateId !== input.messageId
      || outbox.eventType !== "operator.message.requested"
    ) {
      throw new Error("Operator provider acceptance does not match its delivery context.");
    }
    return recordProviderAcceptanceInTransaction(tx, {
      messageId: input.messageId,
      conversationId: outbox.conversationId,
      attemptNumber: input.leaseAttempt,
      idempotencyKey:
        `operator-message:${input.messageId}:attempt:${input.leaseAttempt}`,
      externalMessageId: input.externalMessageId,
    });
  });
}

async function resolveMessageConversationId(
  tx: Prisma.TransactionClient,
  messageId: string,
) {
  const message = await tx.message.findUnique({
    where: { id: messageId },
    select: { conversationId: true },
  });
  if (!message) throw new Error("Message delivery attempt has no message.");
  return message.conversationId;
}

async function terminalizeConversationMessageDeliveryInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    outboxId: string;
    attemptNumber: number;
    messageId: string;
    outboxStatuses: ReliableEventStatus[];
    messageStatus: MessageDeliveryStatus;
    attemptStatus:
      | typeof MessageDeliveryAttemptStatus.CANCELED
      | typeof MessageDeliveryAttemptStatus.DEAD_LETTER;
    failureCode: string;
    failureReason: string;
  },
) {
  const terminalAt = new Date();
  const terminalOutbox = await tx.outboxEvent.updateMany({
    where: {
      id: input.outboxId,
      aggregateType: "conversation_message",
      aggregateId: input.messageId,
      eventType: "conversation.message.requested",
      status: { in: input.outboxStatuses },
      attemptCount: input.attemptNumber,
    },
    data: {
      status: "DEAD_LETTER",
      processedAt: terminalAt,
      lastError: input.failureCode,
    },
  });
  if (terminalOutbox.count !== 1) {
    throw new Error("Conversation message delivery lost its outbox terminal fence.");
  }
  const terminalMessage = await tx.message.updateMany({
    where: {
      id: input.messageId,
      deliveryStatus: {
        in: [
          MessageDeliveryStatus.QUEUED,
          MessageDeliveryStatus.PROCESSING,
          MessageDeliveryStatus.FAILED,
        ],
      },
    },
    data: {
      deliveryStatus: input.messageStatus,
      failureCode: input.failureCode,
      failureReason: input.failureReason,
    },
  });
  if (terminalMessage.count !== 1) {
    throw new Error("Conversation message delivery lost its message terminal fence.");
  }
  await transitionMessageDeliveryAttemptInTransaction(tx, {
    messageId: input.messageId,
    conversationId: await resolveMessageConversationId(tx, input.messageId),
    attemptNumber: input.attemptNumber,
    idempotencyKey:
      `conversation-message:${input.messageId}:attempt:${input.attemptNumber}`,
    expectedStatuses: [
      MessageDeliveryAttemptStatus.QUEUED,
      MessageDeliveryAttemptStatus.PROCESSING,
      MessageDeliveryAttemptStatus.FAILED,
    ],
    status: input.attemptStatus,
    failureCode: input.failureCode,
    failureReason: input.failureReason,
    completedAt: terminalAt,
  });
}

async function terminalizeGenerationMessageDeliveryInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    outboxId: string;
    attemptNumber: number;
    runId: string;
    messageId: string;
    conversationId: string;
    messageStatus: MessageDeliveryStatus;
    attemptStatus:
      | typeof MessageDeliveryAttemptStatus.CANCELED
      | typeof MessageDeliveryAttemptStatus.DEAD_LETTER
      | typeof MessageDeliveryAttemptStatus.RECONCILIATION_REQUIRED;
    failureCode: string;
    failureReason: string;
  },
) {
  const terminalAt = new Date();
  const terminalOutbox = await tx.outboxEvent.updateMany({
    where: {
      id: input.outboxId,
      aggregateType: "generation_run",
      aggregateId: input.runId,
      eventType: generationRequests,
      status: "PROCESSING",
      attemptCount: input.attemptNumber,
    },
    data: {
      status: "DEAD_LETTER",
      processedAt: terminalAt,
      lastError: input.failureCode,
    },
  });
  if (terminalOutbox.count !== 1) {
    throw new Error("Generation delivery lost its outbox terminal fence.");
  }
  const terminalMessage = await tx.message.updateMany({
    where: {
      id: input.messageId,
      deliveryStatus: {
        in: [
          MessageDeliveryStatus.QUEUED,
          MessageDeliveryStatus.PROCESSING,
          MessageDeliveryStatus.FAILED,
        ],
      },
    },
    data: {
      deliveryStatus: input.messageStatus,
      failureCode: input.failureCode,
      failureReason: input.failureReason,
    },
  });
  if (terminalMessage.count !== 1) {
    throw new Error("Generation delivery lost its message terminal fence.");
  }
  await transitionMessageDeliveryAttemptInTransaction(tx, {
    messageId: input.messageId,
    conversationId: input.conversationId,
    attemptNumber: input.attemptNumber,
    idempotencyKey:
      `generation-message:${input.messageId}:attempt:${input.attemptNumber}`,
    expectedStatuses: [
      MessageDeliveryAttemptStatus.QUEUED,
      MessageDeliveryAttemptStatus.PROCESSING,
      MessageDeliveryAttemptStatus.FAILED,
    ],
    status: input.attemptStatus,
    failureCode: input.failureCode,
    failureReason: input.failureReason,
    completedAt: terminalAt,
  });
  await releasePendingGenerationDeliveryBillingInTransaction(tx, {
    generationRunId: input.runId,
    reason: input.failureCode,
    releasedAt: terminalAt,
  });
}

async function terminalizeOperatorMessageDeliveryInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    outboxId: string;
    attemptNumber: number;
    messageId: string;
    messageStatus: MessageDeliveryStatus;
    attemptStatus:
      | typeof MessageDeliveryAttemptStatus.CANCELED
      | typeof MessageDeliveryAttemptStatus.DEAD_LETTER;
    failureCode: string;
    failureReason: string;
  },
) {
  const terminalAt = new Date();
  const terminalOutbox = await tx.outboxEvent.updateMany({
    where: {
      id: input.outboxId,
      aggregateType: "operator_message",
      aggregateId: input.messageId,
      eventType: "operator.message.requested",
      status: "PROCESSING",
      attemptCount: input.attemptNumber,
    },
    data: {
      status: "DEAD_LETTER",
      processedAt: terminalAt,
      lastError: input.failureCode,
    },
  });
  if (terminalOutbox.count !== 1) {
    throw new Error("Operator delivery lost its outbox terminal fence.");
  }
  const terminalMessage = await tx.message.updateMany({
    where: {
      id: input.messageId,
      deliveryStatus: {
        in: [
          MessageDeliveryStatus.QUEUED,
          MessageDeliveryStatus.PROCESSING,
          MessageDeliveryStatus.FAILED,
        ],
      },
    },
    data: {
      deliveryStatus: input.messageStatus,
      failureCode: input.failureCode,
      failureReason: input.failureReason,
    },
  });
  if (terminalMessage.count !== 1) {
    throw new Error("Operator delivery lost its message terminal fence.");
  }
  await transitionMessageDeliveryAttemptInTransaction(tx, {
    messageId: input.messageId,
    conversationId: await resolveMessageConversationId(tx, input.messageId),
    attemptNumber: input.attemptNumber,
    idempotencyKey:
      `operator-message:${input.messageId}:attempt:${input.attemptNumber}`,
    expectedStatuses: [
      MessageDeliveryAttemptStatus.QUEUED,
      MessageDeliveryAttemptStatus.PROCESSING,
      MessageDeliveryAttemptStatus.FAILED,
    ],
    status: input.attemptStatus,
    failureCode: input.failureCode,
    failureReason: input.failureReason,
    completedAt: terminalAt,
  });
}

export async function enqueueConversationMessageDeliveryInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    conversationId: string;
    messageId: string;
    deliveryKind: ConversationMessageDeliveryKind;
  },
) {
  const message = await tx.message.findUnique({
    where: { id: input.messageId },
    select: {
      id: true,
      conversationId: true,
      senderType: true,
      deliveryStatus: true,
      externalMessageId: true,
    },
  });
  if (!message || message.conversationId !== input.conversationId) {
    throw new Error("Conversation delivery message does not belong to its conversation.");
  }
  if (
    message.deliveryStatus === MessageDeliveryStatus.SENT
    || message.externalMessageId
  ) {
    return null;
  }
  const conversation = await tx.conversation.findUnique({
    where: { id: input.conversationId },
    select: {
      sourceChannel: true,
      channelBindings: {
        include: {
          representativeBinding: {
            select: { endpointLifecycleRevision: true },
          },
        },
      },
    },
  });
  if (!conversation) throw new Error("Conversation not found for message delivery.");

  const channel = normalizeChannel(conversation.sourceChannel);
  const preferredKind = mapChannelKind(channel);
  const binding = conversation.channelBindings.find(
    (candidate) => candidate.kind === preferredKind,
  ) ?? conversation.channelBindings[0] ?? null;
  if (channel !== "web" && !binding) {
    throw new Error("Private-channel conversation has no delivery binding.");
  }
  await tx.message.update({
    where: { id: message.id },
    data: {
      ...(binding ? { channelBindingId: binding.id } : {}),
      ...(
        binding
        && binding.kind !== RepresentativeChannelKind.WEB
        && binding.representativeBinding
        && binding.representativeBinding.endpointLifecycleRevision > 0
          ? {
              channelLifecycleRevision:
                binding.representativeBinding.endpointLifecycleRevision,
            }
          : {}
      ),
      deliveryStatus: MessageDeliveryStatus.QUEUED,
      failureCode: null,
      failureReason: null,
    },
  });
  const outbox = await tx.outboxEvent.upsert({
    where: {
      idempotencyKey: `conversation.message.requested:${message.id}`,
    },
    create: {
      conversationId: input.conversationId,
      aggregateType: "conversation_message",
      aggregateId: message.id,
      eventType: "conversation.message.requested",
      ...(binding?.transport ? { transport: binding.transport } : {}),
      ...(binding?.sourceProvider
        ? { sourceProvider: binding.sourceProvider }
        : {}),
      ...(binding?.connectionId ? { connectionId: binding.connectionId } : {}),
      payload: {
        version: 1,
        messageId: message.id,
        conversationId: input.conversationId,
        channel,
        senderType: message.senderType,
        deliveryKind: input.deliveryKind,
      },
      idempotencyKey: `conversation.message.requested:${message.id}`,
    },
    update: {},
  });
  await tx.messageDeliveryAttempt.upsert({
    where: {
      idempotencyKey: `conversation-message:${message.id}:attempt:1`,
    },
    create: {
      messageId: message.id,
      conversationId: input.conversationId,
      channelBindingId: binding?.id ?? null,
      attemptNumber: 1,
      status: MessageDeliveryAttemptStatus.QUEUED,
      transport: binding?.transport ?? null,
      sourceProvider: binding?.sourceProvider ?? null,
      connectionId: binding?.connectionId ?? null,
      idempotencyKey: `conversation-message:${message.id}:attempt:1`,
    },
    update: {},
  });
  return outbox;
}

async function cancelObsoleteFollowUp(
  tx: Prisma.TransactionClient,
  input: { outboxId: string; leaseAttempt: number; messageId: string },
) {
  await terminalizeConversationMessageDeliveryInTransaction(tx, {
    outboxId: input.outboxId,
    attemptNumber: input.leaseAttempt,
    messageId: input.messageId,
    outboxStatuses: ["PROCESSING"],
    messageStatus: MessageDeliveryStatus.CANCELED,
    attemptStatus: MessageDeliveryAttemptStatus.CANCELED,
    failureCode: "service_request_notification_obsolete",
    failureReason: "The request notification is no longer current.",
  });
}

// The caller holds the expired outbox row lock. A saved provider receipt is
// terminal evidence even on the last allowed attempt. Reconcile against the
// original dispatch snapshots, never a newly assigned live channel.
async function reconcileQueuedMessageReceipt(
  tx: Prisma.TransactionClient,
  candidate: { id: string; aggregateId: string; attemptCount: number },
  kind: "operator" | "conversation",
) {
  const now = new Date();
  const matched = await tx.$executeRaw`
    UPDATE "Message" m
    SET "deliveryStatus" = 'SENT', "failureCode" = NULL, "failureReason" = NULL, "updatedAt" = ${now}
    FROM "OutboxEvent" o JOIN "MessageDeliveryAttempt" a
      ON a."messageId" = o."aggregateId" AND a."attemptNumber" = o."attemptCount"
    WHERE o.id = ${candidate.id} AND o.status = 'PROCESSING' AND o."attemptCount" = ${candidate.attemptCount}
      AND o."aggregateType" = ${kind + "_message"} AND o."eventType" = ${kind + ".message.requested"}
      AND a."idempotencyKey" = ${`${kind}-message:${candidate.aggregateId}:attempt:${candidate.attemptCount}`}
      AND m.id = o."aggregateId" AND m."deliveryStatus" = 'PROCESSING'
      AND m."conversationId" = o."conversationId" AND a."conversationId" = m."conversationId"
      AND a."channelBindingId" = m."channelBindingId"
      AND a."transport" IS NOT DISTINCT FROM o."transport"
      AND a."sourceProvider" IS NOT DISTINCT FROM o."sourceProvider"
      AND a."connectionId" IS NOT DISTINCT FROM o."connectionId"
      AND a.status = 'PROVIDER_ACCEPTED' AND a."failureCode" IS NULL
      AND a."externalMessageId" = m."externalMessageId" AND btrim(a."externalMessageId") <> ''
  `;
  if (matched !== 1) {
    // Keep both records for investigation. Conflicting evidence authorizes
    // neither a resend nor marking the message as successfully delivered.
    await tx.message.updateMany({
      where: { id: candidate.aggregateId, deliveryStatus: "PROCESSING" },
      data: { deliveryStatus: "FAILED", failureCode: "channel_receipt_mismatch",
        failureReason: "The stored receipt does not match its delivery attempt." },
    });
  }
  await tx.outboxEvent.update({
    where: { id: candidate.id },
    data: { status: matched === 1 ? "PROCESSED" : "DEAD_LETTER", processedAt: now,
      lastError: matched === 1 ? null : "channel_receipt_mismatch" },
  });
}

export type ClaimedConversationMessageDeliveryWorkItem = {
  followUpRequestId?: string;
  outboxId: string;
  leaseAttempt: number;
  messageId: string;
  conversationId: string;
  text: string;
  senderType: string;
  senderName: string;
  deliveryKind: ConversationMessageDeliveryKind;
  channel: "web" | "matrix" | "telegram";
  externalConversationId?: string;
  telegramConnectionId?: string;
  matrixSenderUserId?: string;
  matrixEndpointLifecycleRevision?: number;
};

export async function claimNextConversationMessageDeliveryWorkItem(
  options: {
    telegramWorkerEnabled?: boolean;
    processingLeaseMs?: number;
  } = {},
): Promise<ClaimedConversationMessageDeliveryWorkItem | null> {
  return prisma.$transaction(async (tx) => {
    const candidates = await tx.$queryRaw<Array<{
      id: string;
      aggregateId: string;
      status: string;
      attemptCount: number;
    }>>`
      SELECT "id", "aggregateId", "status", "attemptCount"
      FROM "OutboxEvent"
      WHERE "status" IN ('PENDING', 'FAILED', 'PROCESSING')
        AND "eventType" = 'conversation.message.requested'
        AND "availableAt" <= NOW()
      ORDER BY "createdAt" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    `;
    const candidate = candidates[0];
    if (!candidate) return null;
    if (candidate.status === "PROCESSING" && candidate.attemptCount > 0) {
      const uncertainAttempt = await tx.messageDeliveryAttempt.findUnique({
        where: {
          messageId_attemptNumber: {
            messageId: candidate.aggregateId,
            attemptNumber: candidate.attemptCount,
          },
        },
        select: { status: true },
      });
      if (uncertainAttempt?.status === MessageDeliveryAttemptStatus.PROVIDER_ACCEPTED) {
        await reconcileQueuedMessageReceipt(tx, candidate, "conversation");
        return null;
      }
      if (uncertainAttempt?.status === MessageDeliveryAttemptStatus.PROCESSING) {
        await terminalizeConversationMessageDeliveryInTransaction(tx, {
          outboxId: candidate.id,
          attemptNumber: candidate.attemptCount,
          messageId: candidate.aggregateId,
          outboxStatuses: ["PROCESSING"],
          messageStatus: MessageDeliveryStatus.FAILED,
          attemptStatus: MessageDeliveryAttemptStatus.DEAD_LETTER,
          failureCode: "provider_outcome_unknown_after_lease_expiry",
          failureReason:
            "Delivery lease expired after provider execution may have started; automatic retry is disabled.",
        });
        return null;
      }
    }
    if ((candidate.attemptCount ?? 0) >= 5) {
      await terminalizeConversationMessageDeliveryInTransaction(tx, {
        outboxId: candidate.id,
        attemptNumber: candidate.attemptCount,
        messageId: candidate.aggregateId,
        outboxStatuses: ["PENDING", "FAILED", "PROCESSING"],
        messageStatus: MessageDeliveryStatus.FAILED,
        attemptStatus: MessageDeliveryAttemptStatus.DEAD_LETTER,
        failureCode: "conversation_message_delivery_attempts_exhausted",
        failureReason:
          "Conversation message delivery exhausted its retry budget.",
      });
      return null;
    }
    const outbox = await tx.outboxEvent.update({
      where: { id: candidate.id },
      data: {
        status: "PROCESSING",
        attemptCount: { increment: 1 },
        availableAt: new Date(
          Date.now()
          + Math.max(
            conversationOutboxProcessingLeaseMs,
            options.processingLeaseMs ?? conversationOutboxProcessingLeaseMs,
          ),
        ),
        processedAt: null,
        lastError: null,
      },
    });
    const payload = isJsonRecord(outbox.payload) ? outbox.payload : {};
    const deliveryKindValue = payload["deliveryKind"];
    const deliveryKind: ConversationMessageDeliveryKind =
      deliveryKindValue === "system_notification"
      || deliveryKindValue === "representative_result"
        ? deliveryKindValue
        : "system_notification";
    const message = await tx.message.findUnique({
      where: { id: outbox.aggregateId },
      include: {
        channelBinding: {
          include: {
            representativeBinding: {
              select: {
                connectionId: true,
                externalUserId: true,
                telegramBotConnectionId: true,
                endpointAssignmentRevision: true,
                endpointLifecycleRevision: true,
                telegramBotConnection: {
                  select: { id: true, botId: true, status: true },
                },
              },
            },
          },
        },
        conversation: {
          include: {
            representative: { select: { id: true } },
          },
        },
      },
    });
    if (!message) {
      const missingMessageOutbox = await tx.outboxEvent.updateMany({
        where: {
          id: outbox.id,
          aggregateType: "conversation_message",
          aggregateId: outbox.aggregateId,
          eventType: "conversation.message.requested",
          status: "PROCESSING",
          attemptCount: outbox.attemptCount,
        },
        data: {
          status: "DEAD_LETTER",
          processedAt: new Date(),
          lastError: "conversation_message_missing",
        },
      });
      if (missingMessageOutbox.count !== 1) {
        throw new Error("Missing conversation message lost its outbox terminal fence.");
      }
      return null;
    }
    if (!message.text) {
      await terminalizeConversationMessageDeliveryInTransaction(tx, {
        outboxId: outbox.id,
        attemptNumber: outbox.attemptCount,
        messageId: message.id,
        outboxStatuses: ["PROCESSING"],
        messageStatus: MessageDeliveryStatus.FAILED,
        attemptStatus: MessageDeliveryAttemptStatus.DEAD_LETTER,
        failureCode: "conversation_message_text_missing",
        failureReason: "Conversation message has no deliverable text.",
      });
      return null;
    }
    if (
      message.deliveryStatus === MessageDeliveryStatus.SENT
      || message.externalMessageId
    ) {
      const replayedMessage = await tx.message.updateMany({
        where: {
          id: message.id,
          deliveryStatus: {
            in: [
              MessageDeliveryStatus.QUEUED,
              MessageDeliveryStatus.PROCESSING,
              MessageDeliveryStatus.FAILED,
              MessageDeliveryStatus.SENT,
            ],
          },
        },
        data: {
          deliveryStatus: MessageDeliveryStatus.SENT,
          failureCode: null,
          failureReason: null,
        },
      });
      if (replayedMessage.count !== 1) {
        throw new Error("Delivered conversation message lost its replay fence.");
      }
      const replayedOutbox = await tx.outboxEvent.updateMany({
        where: {
          id: outbox.id,
          aggregateType: "conversation_message",
          aggregateId: message.id,
          eventType: "conversation.message.requested",
          status: "PROCESSING",
          attemptCount: outbox.attemptCount,
        },
        data: {
          status: "PROCESSED",
          processedAt: new Date(),
          lastError: null,
        },
      });
      if (replayedOutbox.count !== 1) {
        throw new Error("Delivered conversation message lost its outbox replay fence.");
      }
      await transitionMessageDeliveryAttemptInTransaction(tx, {
        messageId: message.id,
        conversationId: message.conversationId,
        attemptNumber: outbox.attemptCount,
        idempotencyKey:
          `conversation-message:${message.id}:attempt:${outbox.attemptCount}`,
        expectedStatuses: [
          MessageDeliveryAttemptStatus.QUEUED,
          MessageDeliveryAttemptStatus.PROCESSING,
          MessageDeliveryAttemptStatus.FAILED,
        ],
        status: MessageDeliveryAttemptStatus.PROVIDER_ACCEPTED,
        externalMessageId: message.externalMessageId ?? null,
      });
      return null;
    }
    // A Web request event may be claimed before its notification is flushed.
    // Private-channel reminders have a separate message linked by messageId.
    let followUpRequestId: string | undefined;
    if (deliveryKind === "system_notification" && message.senderType === "SYSTEM") {
      const interaction = readRequestInteraction(message.content);
      const notification = await tx.serviceRequestNotification.findUnique({
        where: interaction?.type === "request" && interaction.requestId
          ? { requestId: interaction.requestId } : { messageId: message.id },
        select: { requestId: true, conversationId: true },
      });
      if (notification) {
        const request = await lockNotificationRequest(tx, notification.requestId, message.conversationId);
        const kind = notificationKind(request);
        if (kind === "canceled" || notification.conversationId !== message.conversationId
          || message.redactedAt || (message.retentionExpiresAt && message.retentionExpiresAt <= new Date())) {
          await cancelObsoleteFollowUp(tx, {
            outboxId: outbox.id, leaseAttempt: outbox.attemptCount, messageId: message.id,
          });
          return null;
        }
        if (kind === "follow_up") followUpRequestId = notification.requestId;
      }
    }
    const binding = message.channelBinding;
    const channel = binding
      ? binding.kind === RepresentativeChannelKind.MATRIX
        ? "matrix"
        : binding.kind === RepresentativeChannelKind.TELEGRAM
          ? "telegram"
          : "web"
      : normalizeChannel(message.conversation.sourceChannel);
    if (channel !== "web" && !binding) {
      await terminalizeConversationMessageDeliveryInTransaction(tx, {
        outboxId: outbox.id,
        attemptNumber: outbox.attemptCount,
        messageId: message.id,
        outboxStatuses: ["PROCESSING"],
        messageStatus: MessageDeliveryStatus.FAILED,
        attemptStatus: MessageDeliveryAttemptStatus.DEAD_LETTER,
        failureCode: "conversation_message_channel_missing",
        failureReason: "Conversation message has no private-channel binding.",
      });
      return null;
    }
    if (channel === "telegram" && binding) {
      const availability = resolveTelegramDeliveryEndpointAvailability({
        conversationConnectionId: binding.connectionId,
        representativeConnectionId:
          binding.representativeBinding?.connectionId,
        conversationRepresentativeAssignmentRevision:
          binding.representativeAssignmentRevision,
        representativeAssignmentRevision:
          binding.representativeBinding?.endpointAssignmentRevision,
        ...(outbox.connectionId?.trim()
          ? { expectedConnectionId: outbox.connectionId }
          : {}),
        representativeTelegramBotConnectionId:
          binding.representativeBinding?.telegramBotConnectionId,
        representativeTelegramBot:
          binding.representativeBinding?.telegramBotConnection,
      });
      if (!availability.available) {
        await terminalizeConversationMessageDeliveryInTransaction(tx, {
          outboxId: outbox.id,
          attemptNumber: outbox.attemptCount,
          messageId: message.id,
          outboxStatuses: ["PROCESSING"],
          messageStatus: MessageDeliveryStatus.CANCELED,
          attemptStatus: MessageDeliveryAttemptStatus.CANCELED,
          failureCode: availability.code,
          failureReason:
            "Telegram delivery was canceled because this conversation belongs to a previously assigned Bot.",
        });
        return null;
      }
      if (options.telegramWorkerEnabled === false) {
        await tx.outboxEvent.update({
          where: { id: outbox.id },
          data: {
            status: "PENDING",
            attemptCount: { decrement: 1 },
            availableAt: new Date(Date.now() + telegramWorkerOwnershipRetryMs),
            lastError: "telegram_worker_not_delivery_owner",
          },
        });
        return null;
      }
    }
    if (channel === "matrix" && binding) {
      const availability = resolveMatrixDeliveryEndpointAvailability({
        conversationRepresentativeMatrixUserId:
          readMatrixRepresentativeUserId(binding.metadata),
        representativeMatrixUserId:
          binding.representativeBinding?.externalUserId,
        conversationRepresentativeAssignmentRevision:
          binding.representativeAssignmentRevision,
        representativeAssignmentRevision:
          binding.representativeBinding?.endpointAssignmentRevision,
      });
      const currentLifecycleRevision =
        binding.representativeBinding?.endpointLifecycleRevision;
      const lifecycleCurrent =
        Number.isSafeInteger(message.channelLifecycleRevision)
        && (message.channelLifecycleRevision ?? 0) > 0
        && Number.isSafeInteger(currentLifecycleRevision)
        && (currentLifecycleRevision ?? 0) > 0
        && message.channelLifecycleRevision === currentLifecycleRevision;
      if (!availability.available || !lifecycleCurrent) {
        const failureCode = availability.available
          ? "matrix_channel_lifecycle_reactivated"
          : availability.code;
        await terminalizeConversationMessageDeliveryInTransaction(tx, {
          outboxId: outbox.id,
          attemptNumber: outbox.attemptCount,
          messageId: message.id,
          outboxStatuses: ["PROCESSING"],
          messageStatus: MessageDeliveryStatus.CANCELED,
          attemptStatus: MessageDeliveryAttemptStatus.CANCELED,
          failureCode,
          failureReason:
            "Matrix delivery was canceled because its identity or lifecycle binding changed.",
        });
        return null;
      }
    }
    const matrixTransportUser = channel === "matrix"
      ? await tx.matrixVirtualUserBinding.findFirst({
          where: {
            representativeId: message.conversation.representative.id,
            kind: "REPRESENTATIVE",
            enabled: true,
          },
          select: { matrixUserId: true },
        })
      : null;
    const prepared = await tx.message.updateMany({
      where: {
        id: message.id,
        deliveryStatus: {
          in: [
            MessageDeliveryStatus.QUEUED,
            MessageDeliveryStatus.FAILED,
            MessageDeliveryStatus.PROCESSING,
          ],
        },
      },
      data: {
        deliveryStatus: MessageDeliveryStatus.PROCESSING,
        failureCode: null,
        failureReason: null,
      },
    });
    if (prepared.count !== 1) {
      await tx.outboxEvent.update({
        where: { id: outbox.id },
        data: {
          status: "PENDING",
          attemptCount: { decrement: 1 },
          availableAt: new Date(),
          lastError: "conversation_message_delivery_not_claimable",
        },
      });
      return null;
    }
    await transitionMessageDeliveryAttemptInTransaction(tx, {
      messageId: message.id,
      conversationId: message.conversationId,
      attemptNumber: outbox.attemptCount,
      idempotencyKey:
        `conversation-message:${message.id}:attempt:${outbox.attemptCount}`,
      expectedStatuses: [
        MessageDeliveryAttemptStatus.QUEUED,
        MessageDeliveryAttemptStatus.FAILED,
        MessageDeliveryAttemptStatus.PROCESSING,
      ],
      status: MessageDeliveryAttemptStatus.PROCESSING,
      channelBindingId: binding?.id ?? null,
      transport: outbox.transport ?? null,
      sourceProvider: outbox.sourceProvider ?? null,
      connectionId: outbox.connectionId ?? null,
      leaseExpiresAt: outbox.availableAt,
    });
    return {
      outboxId: outbox.id,
      leaseAttempt: outbox.attemptCount,
      messageId: message.id,
      conversationId: message.conversationId,
      text: message.text,
      senderType: message.senderType,
      senderName: message.senderDisplayName || "Delegate",
      ...(followUpRequestId ? { followUpRequestId } : {}),
      deliveryKind,
      channel,
      ...(binding && channel !== "web"
        ? { externalConversationId: binding.externalConversationId }
        : {}),
      ...(channel === "telegram" && binding?.representativeBinding?.connectionId
        ? { telegramConnectionId: binding.representativeBinding.connectionId }
        : {}),
      ...(matrixTransportUser
        ? {
            matrixSenderUserId: matrixTransportUser.matrixUserId,
            matrixEndpointLifecycleRevision: message.channelLifecycleRevision!,
          }
        : {}),
    };
  });
}

export class FollowUpDispatchSkippedError extends Error {
  readonly code = "follow_up_dispatch_skipped";
}

export type FollowUpLease = {
  outboxId: string;
  leaseAttempt: number;
  messageId: string;
  followUpRequestId?: string;
};

async function followUpStillPending(
  tx: Prisma.TransactionClient,
  input: FollowUpLease,
  atProviderBoundary = false,
) {
  if (!input.followUpRequestId) return true;
  // Lock in claim order. Lost leases and accepted messages must never be
  // canceled by a delayed worker, even if the question has since been answered.
  const [message] = await tx.$queryRaw<Array<{ conversationId: string; expired: boolean }>>`
    SELECT m."conversationId",
      (m."redactedAt" IS NOT NULL OR m."retentionExpiresAt" <= clock_timestamp()) AS expired
    FROM "OutboxEvent" o JOIN "Message" m ON m.id = o."aggregateId"
    WHERE o.id = ${input.outboxId} AND m.id = ${input.messageId}
      AND o."eventType" = 'conversation.message.requested' AND o.status = 'PROCESSING'
      AND o."attemptCount" = ${input.leaseAttempt} AND o."availableAt" > clock_timestamp()
      AND m."deliveryStatus" = 'PROCESSING' AND m."externalMessageId" IS NULL
    FOR UPDATE OF o, m
  `;
  if (!message) return false;
  // The channel fence spans the HTTP request. Take the last committed request
  // state after locking the lease, without blocking visitor answers during I/O.
  // For Web and early checks we still serialize the decision with the answer.
  const request = atProviderBoundary
    ? (await tx.serviceRequest.findFirst({
        where: { id: input.followUpRequestId, conversationId: message.conversationId },
        select: { direction: true, status: true },
      })) ?? undefined
    : await lockNotificationRequest(tx, input.followUpRequestId, message.conversationId);
  if (!message.expired && notificationKind(request) === "follow_up") return true;
  await cancelObsoleteFollowUp(tx, input);
  return false;
}

export async function checkFollowUpBeforeDispatch(input: FollowUpLease, channelTx?: Prisma.TransactionClient) {
  if (channelTx) return followUpStillPending(channelTx, input, true);
  return prisma.$transaction(tx => followUpStillPending(tx, input));
}

export async function completeConversationMessageDelivery(input: FollowUpLease & {
  externalMessageId?: string;
}) {
  return prisma.$transaction(async (tx) => {
    // The Web visibility transition is the delivery itself. For external
    // channels a provider receipt has precedence over later request changes.
    if (!input.externalMessageId && !await followUpStillPending(tx, input)) return false;
    const deliveredAt = new Date();
    const completedOutbox = await tx.outboxEvent.updateMany({
      where: {
        id: input.outboxId,
        aggregateType: "conversation_message",
        aggregateId: input.messageId,
        eventType: "conversation.message.requested",
        status: "PROCESSING",
        attemptCount: input.leaseAttempt,
      },
      data: {
        status: "PROCESSED",
        processedAt: deliveredAt,
        lastError: null,
      },
    });
    if (completedOutbox.count !== 1) return false;
    const completedMessage = await tx.message.updateMany({
      where: {
        id: input.messageId,
        deliveryStatus: MessageDeliveryStatus.PROCESSING,
      },
      data: {
        deliveryStatus: MessageDeliveryStatus.SENT,
        ...(input.externalMessageId
          ? { externalMessageId: input.externalMessageId }
          : {}),
        failureCode: null,
        failureReason: null,
      },
    });
    if (completedMessage.count !== 1) {
      throw new Error("Conversation message delivery lost its message fence.");
    }
    await transitionMessageDeliveryAttemptInTransaction(tx, {
      messageId: input.messageId,
      conversationId: await resolveMessageConversationId(tx, input.messageId),
      attemptNumber: input.leaseAttempt,
      idempotencyKey:
        `conversation-message:${input.messageId}:attempt:${input.leaseAttempt}`,
      expectedStatuses: [
        MessageDeliveryAttemptStatus.PROCESSING,
        MessageDeliveryAttemptStatus.PROVIDER_ACCEPTED,
      ],
      status: MessageDeliveryAttemptStatus.PROVIDER_ACCEPTED,
      externalMessageId: input.externalMessageId ?? null,
      completedAt: deliveredAt,
    });
    return true;
  });
}

export async function deferConversationMessageDelivery(input: {
  outboxId: string;
  leaseAttempt: number;
  messageId: string;
  reason: string;
  retryAfterMs?: number;
}) {
  return prisma.$transaction(async (tx) => {
    const availableAt = new Date(
      Date.now()
      + Math.max(
        telegramWorkerOwnershipRetryMs,
        input.retryAfterMs ?? telegramWorkerOwnershipRetryMs,
      ),
    );
    const deferred = await tx.outboxEvent.updateMany({
      where: {
        id: input.outboxId,
        aggregateType: "conversation_message",
        aggregateId: input.messageId,
        eventType: "conversation.message.requested",
        status: "PROCESSING",
        attemptCount: input.leaseAttempt,
      },
      data: {
        status: "PENDING",
        attemptCount: { decrement: 1 },
        availableAt,
        processedAt: null,
        lastError: input.reason,
      },
    });
    if (deferred.count !== 1) return false;
    const deferredMessage = await tx.message.updateMany({
      where: {
        id: input.messageId,
        deliveryStatus: MessageDeliveryStatus.PROCESSING,
      },
      data: {
        deliveryStatus: MessageDeliveryStatus.QUEUED,
        failureCode: null,
        failureReason: null,
      },
    });
    if (deferredMessage.count !== 1) {
      throw new Error("Conversation message delivery lost its defer fence.");
    }
    await transitionMessageDeliveryAttemptInTransaction(tx, {
      messageId: input.messageId,
      conversationId: await resolveMessageConversationId(tx, input.messageId),
      attemptNumber: input.leaseAttempt,
      idempotencyKey:
        `conversation-message:${input.messageId}:attempt:${input.leaseAttempt}`,
      expectedStatuses: [MessageDeliveryAttemptStatus.PROCESSING],
      status: MessageDeliveryAttemptStatus.QUEUED,
      availableAt,
      failureCode: input.reason,
      failureReason: input.reason,
    });
    return true;
  });
}

export async function retryConversationMessageDelivery(input: {
  outboxId: string;
  leaseAttempt: number;
  messageId: string;
  errorMessage: string;
  providerRejected?: boolean;
  providerRetryAfterMs?: number;
  blockedToolProtocol?: true;
  providerOutcomeUnknown?: boolean;
  providerOutcomeCode?:
    | "telegram_provider_outcome_unknown"
    | "matrix_provider_outcome_unknown";
}) {
  return prisma.$transaction(async (tx) => {
    const deadLetter = input.blockedToolProtocol === true || input.providerOutcomeUnknown === true || input.leaseAttempt >= 5;
    const failureCode = input.providerOutcomeUnknown
      ? input.providerOutcomeCode ?? "telegram_provider_outcome_unknown"
      : input.blockedToolProtocol ? "tool_protocol_output_blocked"
      : deadLetter
        ? "conversation_message_delivery_attempts_exhausted"
        : "conversation_message_delivery_failed";
    const failedAt = new Date();
    const failedOutbox = await tx.outboxEvent.updateMany({
      where: {
        id: input.outboxId,
        aggregateType: "conversation_message",
        aggregateId: input.messageId,
        eventType: "conversation.message.requested",
        status: "PROCESSING",
        attemptCount: input.leaseAttempt,
      },
      data: {
        status: deadLetter ? "DEAD_LETTER" : "FAILED",
        processedAt: deadLetter ? failedAt : null,
        lastError: failureCode,
        availableAt: channelRetryAt(input, deadLetter),
      },
    });
    if (failedOutbox.count !== 1) return false;
    const failedMessage = await tx.message.updateMany({
      where: {
        id: input.messageId,
        deliveryStatus: MessageDeliveryStatus.PROCESSING,
      },
      data: {
        deliveryStatus: MessageDeliveryStatus.FAILED,
        failureCode,
        failureReason: input.errorMessage,
      },
    });
    if (failedMessage.count !== 1) {
      throw new Error("Conversation message delivery lost its retry fence.");
    }
    await transitionMessageDeliveryAttemptInTransaction(tx, {
      messageId: input.messageId,
      conversationId: await resolveMessageConversationId(tx, input.messageId),
      attemptNumber: input.leaseAttempt,
      idempotencyKey:
        `conversation-message:${input.messageId}:attempt:${input.leaseAttempt}`,
      expectedStatuses: [MessageDeliveryAttemptStatus.PROCESSING],
      status: deadLetter
        ? MessageDeliveryAttemptStatus.DEAD_LETTER
        : MessageDeliveryAttemptStatus.FAILED,
      failureCode,
      failureReason: input.errorMessage,
    });
    return true;
  });
}

export type ClaimedOperatorMessageWorkItem = {
  outboxId: string;
  leaseAttempt: number;
  messageId: string;
  conversationId: string;
  text: string;
  operatorName: string;
  channel: "matrix" | "telegram";
  externalConversationId: string;
  telegramConnectionId?: string;
  matrixSenderUserId?: string;
  matrixEndpointLifecycleRevision?: number;
};

export async function claimNextOperatorMessageWorkItem(
  options: {
    telegramWorkerEnabled?: boolean;
    processingLeaseMs?: number;
  } = {},
): Promise<ClaimedOperatorMessageWorkItem | null> {
  return prisma.$transaction(async (tx) => {
    const candidates = await tx.$queryRaw<Array<{
      id: string;
      aggregateId: string;
      status: string;
      attemptCount: number;
    }>>`
      SELECT "id", "aggregateId", "status", "attemptCount"
      FROM "OutboxEvent"
      WHERE "status" IN ('PENDING', 'FAILED', 'PROCESSING')
        AND "eventType" = 'operator.message.requested'
        AND "availableAt" <= NOW()
      ORDER BY "createdAt" ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    `;
    const candidate = candidates[0];
    const outboxId = candidate?.id;
    if (!outboxId) return null;
    if (candidate.status === "PROCESSING" && candidate.attemptCount > 0) {
      const uncertainAttempt = await tx.messageDeliveryAttempt.findUnique({
        where: {
          messageId_attemptNumber: {
            messageId: candidate.aggregateId,
            attemptNumber: candidate.attemptCount,
          },
        },
        select: { status: true },
      });
      if (uncertainAttempt?.status === MessageDeliveryAttemptStatus.PROVIDER_ACCEPTED) {
        await reconcileQueuedMessageReceipt(tx, candidate, "operator");
        return null;
      }
      if (uncertainAttempt?.status === MessageDeliveryAttemptStatus.PROCESSING) {
        await terminalizeOperatorMessageDeliveryInTransaction(tx, {
          outboxId,
          attemptNumber: candidate.attemptCount,
          messageId: candidate.aggregateId,
          messageStatus: MessageDeliveryStatus.FAILED,
          attemptStatus: MessageDeliveryAttemptStatus.DEAD_LETTER,
          failureCode: "provider_outcome_unknown_after_lease_expiry",
          failureReason:
            "Delivery lease expired after provider execution may have started; automatic retry is disabled.",
        });
        return null;
      }
    }
    if ((candidate.attemptCount ?? 0) >= 5) {
      await tx.message.updateMany({
        where: { id: candidate.aggregateId },
        data: {
          deliveryStatus: MessageDeliveryStatus.FAILED,
          failureCode: "operator_channel_delivery_attempts_exhausted",
          failureReason: "Operator message delivery exhausted its retry budget.",
        },
      });
      await tx.outboxEvent.update({
        where: { id: outboxId },
        data: {
          status: "DEAD_LETTER",
          lastError: "conversation_outbox_attempts_exhausted",
        },
      });
      return null;
    }
    const outbox = await tx.outboxEvent.update({
      where: { id: outboxId },
      data: {
        status: "PROCESSING",
        attemptCount: { increment: 1 },
        availableAt: new Date(
          Date.now()
          + Math.max(
            conversationOutboxProcessingLeaseMs,
            options.processingLeaseMs ?? conversationOutboxProcessingLeaseMs,
          ),
        ),
        processedAt: null,
        lastError: null,
      },
    });
    const message = await tx.message.findUnique({
      where: { id: outbox.aggregateId },
      include: {
        channelBinding: {
          include: {
            representativeBinding: {
              select: {
                connectionId: true,
                externalUserId: true,
                telegramBotConnectionId: true,
                endpointAssignmentRevision: true,
                endpointLifecycleRevision: true,
                telegramBotConnection: {
                  select: {
                    id: true,
                    botId: true,
                    status: true,
                  },
                },
              },
            },
          },
        },
        conversation: {
          include: {
            representative: {
              select: {
                id: true,
                ownerId: true,
              },
            },
          },
        },
      },
    });
    if (!message?.channelBinding || !message.text) {
      await tx.outboxEvent.update({
        where: { id: outbox.id },
        data: { status: "DEAD_LETTER", lastError: "operator_message_or_channel_missing" },
      });
      return null;
    }
    if (message.externalMessageId) {
      const acceptedAt = new Date();
      const acceptedMessage = await tx.message.updateMany({
        where: {
          id: message.id,
          deliveryStatus: {
            in: [
              MessageDeliveryStatus.QUEUED,
              MessageDeliveryStatus.PROCESSING,
              MessageDeliveryStatus.FAILED,
              MessageDeliveryStatus.SENT,
            ],
          },
        },
        data: {
          deliveryStatus: MessageDeliveryStatus.SENT,
          failureCode: null,
          failureReason: null,
        },
      });
      if (acceptedMessage.count !== 1) {
        throw new Error("Accepted operator message lost its message fence.");
      }
      const acceptedOutbox = await tx.outboxEvent.updateMany({
        where: {
          id: outbox.id,
          aggregateType: "operator_message",
          aggregateId: message.id,
          eventType: "operator.message.requested",
          status: "PROCESSING",
          attemptCount: outbox.attemptCount,
        },
        data: {
          status: "PROCESSED",
          processedAt: acceptedAt,
          lastError: null,
        },
      });
      if (acceptedOutbox.count !== 1) {
        throw new Error("Accepted operator message lost its outbox fence.");
      }
      await transitionMessageDeliveryAttemptInTransaction(tx, {
        messageId: message.id,
        conversationId: message.conversationId,
        attemptNumber: outbox.attemptCount,
        idempotencyKey:
          `operator-message:${message.id}:attempt:${outbox.attemptCount}`,
        expectedStatuses: [
          MessageDeliveryAttemptStatus.QUEUED,
          MessageDeliveryAttemptStatus.PROCESSING,
          MessageDeliveryAttemptStatus.FAILED,
        ],
        status: MessageDeliveryAttemptStatus.PROVIDER_ACCEPTED,
        externalMessageId: message.externalMessageId,
        completedAt: acceptedAt,
      });
      return null;
    }
    const channel = message.channelBinding.kind === RepresentativeChannelKind.MATRIX
      ? "matrix"
      : message.channelBinding.kind === RepresentativeChannelKind.TELEGRAM
        ? "telegram"
        : null;
    if (!channel) {
      await tx.outboxEvent.update({
        where: { id: outbox.id },
        data: { status: "DEAD_LETTER", lastError: "unsupported_operator_channel" },
      });
      return null;
    }
    if (channel === "telegram") {
      const endpointAvailability =
        resolveTelegramDeliveryEndpointAvailability({
          conversationConnectionId: message.channelBinding.connectionId,
          representativeConnectionId:
            message.channelBinding.representativeBinding?.connectionId,
          conversationRepresentativeAssignmentRevision:
            message.channelBinding.representativeAssignmentRevision,
          representativeAssignmentRevision:
            message.channelBinding.representativeBinding
              ?.endpointAssignmentRevision,
          ...(outbox.connectionId?.trim()
            ? { expectedConnectionId: outbox.connectionId }
            : {}),
          representativeTelegramBotConnectionId:
            message.channelBinding.representativeBinding
              ?.telegramBotConnectionId,
          representativeTelegramBot:
            message.channelBinding.representativeBinding
              ?.telegramBotConnection,
        });
      if (!endpointAvailability.available) {
        await tx.message.update({
          where: { id: message.id },
          data: {
            deliveryStatus: MessageDeliveryStatus.CANCELED,
            failureCode: endpointAvailability.code,
            failureReason:
              "Telegram delivery was canceled because this conversation belongs to a previously assigned Bot.",
          },
        });
        await tx.outboxEvent.update({
          where: { id: outbox.id },
          data: {
            status: "DEAD_LETTER",
            lastError: endpointAvailability.code,
          },
        });
        return null;
      }
    }
    if (channel === "matrix") {
      const endpointAvailability =
        resolveMatrixDeliveryEndpointAvailability({
          conversationRepresentativeMatrixUserId:
            readMatrixRepresentativeUserId(message.channelBinding.metadata),
          representativeMatrixUserId:
            message.channelBinding.representativeBinding?.externalUserId,
          conversationRepresentativeAssignmentRevision:
            message.channelBinding.representativeAssignmentRevision,
          representativeAssignmentRevision:
            message.channelBinding.representativeBinding
              ?.endpointAssignmentRevision,
        });
      if (!endpointAvailability.available) {
        await tx.message.update({
          where: { id: message.id },
          data: {
            deliveryStatus: MessageDeliveryStatus.CANCELED,
            failureCode: endpointAvailability.code,
            failureReason:
              "Matrix delivery was canceled because this room belongs to a previously assigned representative identity.",
          },
        });
        await tx.outboxEvent.update({
          where: { id: outbox.id },
          data: {
            status: "DEAD_LETTER",
            lastError: endpointAvailability.code,
          },
        });
        return null;
      }
      const currentLifecycleRevision =
        message.channelBinding.representativeBinding
          ?.endpointLifecycleRevision;
      if (
        !Number.isSafeInteger(message.channelLifecycleRevision)
        || (message.channelLifecycleRevision ?? 0) <= 0
        || !Number.isSafeInteger(currentLifecycleRevision)
        || (currentLifecycleRevision ?? 0) <= 0
        || message.channelLifecycleRevision !== currentLifecycleRevision
      ) {
        const failureCode = "matrix_channel_lifecycle_reactivated";
        await tx.message.update({
          where: { id: message.id },
          data: {
            deliveryStatus: MessageDeliveryStatus.CANCELED,
            failureCode,
            failureReason:
              "Matrix delivery was canceled because it belongs to an earlier channel activation.",
          },
        });
        await tx.outboxEvent.update({
          where: { id: outbox.id },
          data: {
            status: "DEAD_LETTER",
            lastError: failureCode,
          },
        });
        return null;
      }
    }
    if (channel === "telegram" && options.telegramWorkerEnabled === false) {
      await tx.outboxEvent.update({
        where: { id: outbox.id },
        data: {
          status: "PENDING",
          attemptCount: { decrement: 1 },
          availableAt: new Date(Date.now() + telegramWorkerOwnershipRetryMs),
          lastError: "telegram_worker_not_delivery_owner",
        },
      });
      return null;
    }
    // Matrix MVP rooms are exact two-member rooms. Human replies retain
    // Message.senderType=OPERATOR in Delegate, but use the already joined
    // representative MXID for transport; a third Operator MXID would isolate
    // the room.
    const matrixTransportUser = channel === "matrix"
      ? await tx.matrixVirtualUserBinding.findFirst({
          where: {
            representativeId: message.conversation.representative.id,
            kind: "REPRESENTATIVE",
            enabled: true,
          },
          select: { matrixUserId: true },
        })
      : null;
    const telegramConnectionId =
      channel === "telegram"
        ? message.channelBinding.representativeBinding?.connectionId || null
        : null;
    // Complete, defer and retry all require the message to hold the same
    // processing lease as the outbox and attempt before any provider call.
    const prepared = await tx.message.updateMany({
      where: {
        id: message.id,
        externalMessageId: null,
        deliveryStatus: {
          in: [MessageDeliveryStatus.QUEUED, MessageDeliveryStatus.FAILED],
        },
      },
      data: {
        deliveryStatus: MessageDeliveryStatus.PROCESSING,
        failureCode: null,
        failureReason: null,
      },
    });
    if (prepared.count !== 1) {
      await tx.outboxEvent.update({
        where: { id: outbox.id },
        data: {
          status: "DEAD_LETTER",
          lastError: "operator_message_delivery_not_claimable",
        },
      });
      return null;
    }
    await transitionMessageDeliveryAttemptInTransaction(tx, {
      messageId: message.id,
      conversationId: message.conversationId,
      attemptNumber: outbox.attemptCount,
      idempotencyKey:
        `operator-message:${message.id}:attempt:${outbox.attemptCount}`,
      expectedStatuses: [
        MessageDeliveryAttemptStatus.QUEUED,
        MessageDeliveryAttemptStatus.FAILED,
        MessageDeliveryAttemptStatus.PROCESSING,
      ],
      status: MessageDeliveryAttemptStatus.PROCESSING,
      channelBindingId: message.channelBinding.id,
      transport: outbox.transport ?? null,
      sourceProvider: outbox.sourceProvider ?? null,
      connectionId: outbox.connectionId ?? null,
      leaseExpiresAt: outbox.availableAt,
    });
    return {
      outboxId: outbox.id,
      leaseAttempt: outbox.attemptCount,
      messageId: message.id,
      conversationId: message.conversationId,
      text: message.text,
      operatorName: message.senderDisplayName || "Operator",
      channel,
      externalConversationId: message.channelBinding.externalConversationId,
      ...(telegramConnectionId
        ? { telegramConnectionId }
        : {}),
      ...(matrixTransportUser
        ? {
            matrixSenderUserId: matrixTransportUser.matrixUserId,
            matrixEndpointLifecycleRevision:
              message.channelLifecycleRevision!,
          }
        : {}),
    };
  });
}

export async function completeOperatorMessageDelivery(input: {
  outboxId: string;
  leaseAttempt: number;
  messageId: string;
  externalMessageId?: string;
}) {
  return prisma.$transaction(async (tx) => {
    const completedAt = new Date();
    const completedOutbox = await tx.outboxEvent.updateMany({
      where: {
        id: input.outboxId,
        aggregateType: "operator_message",
        aggregateId: input.messageId,
        eventType: "operator.message.requested",
        status: "PROCESSING",
        attemptCount: input.leaseAttempt,
      },
      data: {
        status: "PROCESSED",
        processedAt: completedAt,
        lastError: null,
      },
    });
    if (completedOutbox.count !== 1) return false;
    const completedMessage = await tx.message.updateMany({
      where: {
        id: input.messageId,
        deliveryStatus: MessageDeliveryStatus.PROCESSING,
      },
      data: {
        deliveryStatus: MessageDeliveryStatus.SENT,
        ...(input.externalMessageId ? { externalMessageId: input.externalMessageId } : {}),
        failureCode: null,
        failureReason: null,
      },
    });
    if (completedMessage.count !== 1) {
      throw new Error("Operator message lost its completion fence.");
    }
    await transitionMessageDeliveryAttemptInTransaction(tx, {
      messageId: input.messageId,
      conversationId: await resolveMessageConversationId(tx, input.messageId),
      attemptNumber: input.leaseAttempt,
      idempotencyKey:
        `operator-message:${input.messageId}:attempt:${input.leaseAttempt}`,
      expectedStatuses: [
        MessageDeliveryAttemptStatus.PROCESSING,
        MessageDeliveryAttemptStatus.PROVIDER_ACCEPTED,
      ],
      status: MessageDeliveryAttemptStatus.PROVIDER_ACCEPTED,
      externalMessageId: input.externalMessageId ?? null,
      completedAt,
    });
    return true;
  });
}

export async function deferOperatorMessageDelivery(input: {
  outboxId: string;
  leaseAttempt: number;
  messageId: string;
  reason: string;
  retryAfterMs?: number;
}) {
  const retryAfterMs = Math.max(
    telegramWorkerOwnershipRetryMs,
    input.retryAfterMs ?? telegramWorkerOwnershipRetryMs,
  );
  return prisma.$transaction(async (tx) => {
    const deferred = await tx.outboxEvent.updateMany({
      where: {
        id: input.outboxId,
        status: "PROCESSING",
        attemptCount: input.leaseAttempt,
      },
      data: {
        status: "PENDING",
        attemptCount: { decrement: 1 },
        availableAt: new Date(Date.now() + retryAfterMs),
        processedAt: null,
        lastError: input.reason,
      },
    });
    if (deferred.count === 0) return false;
    const deferredMessage = await tx.message.updateMany({
      where: {
        id: input.messageId,
        deliveryStatus: MessageDeliveryStatus.PROCESSING,
      },
      data: {
        deliveryStatus: MessageDeliveryStatus.QUEUED,
        failureCode: null,
        failureReason: null,
      },
    });
    if (deferredMessage.count !== 1) {
      throw new Error("Operator message lost its defer fence.");
    }
    await transitionMessageDeliveryAttemptInTransaction(tx, {
      messageId: input.messageId,
      conversationId: await resolveMessageConversationId(tx, input.messageId),
      attemptNumber: input.leaseAttempt,
      idempotencyKey:
        `operator-message:${input.messageId}:attempt:${input.leaseAttempt}`,
      expectedStatuses: [MessageDeliveryAttemptStatus.PROCESSING],
      status: MessageDeliveryAttemptStatus.QUEUED,
      availableAt: new Date(Date.now() + retryAfterMs),
      failureCode: input.reason,
      failureReason: input.reason,
    });
    return true;
  });
}

export async function retryOperatorMessageDelivery(input: {
  outboxId: string;
  leaseAttempt: number;
  messageId: string;
  errorMessage: string;
  providerOutcomeUnknown?: boolean;
  providerRejected?: boolean;
  providerRetryAfterMs?: number;
  providerOutcomeCode?:
    | "telegram_provider_outcome_unknown"
    | "matrix_provider_outcome_unknown";
}) {
  return prisma.$transaction(async (tx) => {
    const deadLetter = input.providerOutcomeUnknown === true || input.leaseAttempt >= 5;
    const failureCode = input.providerOutcomeUnknown
      ? input.providerOutcomeCode ?? "telegram_provider_outcome_unknown"
      : deadLetter
        ? "operator_channel_delivery_attempts_exhausted"
        : "operator_channel_delivery_failed";
    const failedAt = new Date();
    const failedOutbox = await tx.outboxEvent.updateMany({
      where: {
        id: input.outboxId,
        aggregateType: "operator_message",
        aggregateId: input.messageId,
        eventType: "operator.message.requested",
        status: "PROCESSING",
        attemptCount: input.leaseAttempt,
      },
      data: {
        status: deadLetter ? "DEAD_LETTER" : "FAILED",
        processedAt: deadLetter ? failedAt : null,
        lastError: failureCode,
        availableAt: channelRetryAt(input, deadLetter),
      },
    });
    if (failedOutbox.count !== 1) return false;
    const failedMessage = await tx.message.updateMany({
      where: {
        id: input.messageId,
        deliveryStatus: MessageDeliveryStatus.PROCESSING,
      },
      data: {
        deliveryStatus: MessageDeliveryStatus.FAILED,
        failureCode,
        failureReason: input.errorMessage,
      },
    });
    if (failedMessage.count !== 1) {
      throw new Error("Operator message lost its retry fence.");
    }
    await transitionMessageDeliveryAttemptInTransaction(tx, {
      messageId: input.messageId,
      conversationId: await resolveMessageConversationId(tx, input.messageId),
      attemptNumber: input.leaseAttempt,
      idempotencyKey:
        `operator-message:${input.messageId}:attempt:${input.leaseAttempt}`,
      expectedStatuses: [MessageDeliveryAttemptStatus.PROCESSING],
      status: deadLetter
        ? MessageDeliveryAttemptStatus.DEAD_LETTER
        : MessageDeliveryAttemptStatus.FAILED,
      failureCode,
      failureReason: input.errorMessage,
      completedAt: failedAt,
    });
    return true;
  });
}

export async function failGenerationRun(input: {
  /** Non-retryable retired protocols must never replay old effects. */
  retryable?: boolean;
  conversationId: string;
  runId: string;
  outboxId: string;
  leaseAttempt: number;
  errorCode: string;
  errorMessage: string;
}) {
  const now = new Date();
  return runConversationWriteTransaction(async (tx) => {
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))
    `;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.runId}))`;
    await fenceGenerationWorkLease(tx, input);
    const terminalFailure = input.retryable === false || input.leaseAttempt >= GENERATION_WORK_MAX_ATTEMPTS;
    if (terminalFailure) {
      await releaseConversationEntitlementByGenerationRunId(
        {
          generationRunId: input.runId,
          reason: input.errorCode,
        },
        tx as unknown as ServiceEntitlementClient,
      );
    }
    const run = await tx.generationRun.update({
      where: { id: input.runId },
      data: {
        status: GenerationRunStatus.FAILED,
        errorCode: input.errorCode,
        errorMessage: input.errorMessage,
        completedAt: now,
      },
    });
    if (run.conversationId !== input.conversationId) {
      throw new Error("Generation run does not belong to the conversation.");
    }
    if (terminalFailure) {
      const memoryUseRun = await tx.memoryUseRun.findFirst({
        where: {
          generationRunId: run.id,
          status: "STARTED",
        },
        select: { id: true },
      });
      if (memoryUseRun) {
        await failMemoryUseRunInTransaction(
          tx,
          memoryUseRun.id,
          "memory_generation_failed",
          now,
        );
      }
    }
    await tx.message.update({
      where: { id: run.inputMessageId },
      data: {
        deliveryStatus: MessageDeliveryStatus.FAILED,
        failureCode: input.errorCode,
        failureReason: input.errorMessage,
      },
    });
    await tx.conversation.updateMany({
      where: {
        id: run.conversationId,
        state: { notIn: ["HUMAN_ACTIVE", "NEEDS_HUMAN"] },
      },
      data: { state: "FAILED" },
    });
    const failedOutbox = await tx.outboxEvent.updateMany({
      where: {
        id: input.outboxId,
        aggregateType: "generation_run",
        aggregateId: run.id,
        eventType: generationRequests,
        status: "PROCESSING",
        attemptCount: input.leaseAttempt,
      },
      data: {
        status: terminalFailure ? "DEAD_LETTER" : "FAILED",
        lastError: input.errorMessage,
        availableAt: new Date(now.getTime() + 2_000),
      },
    });
    if (failedOutbox.count !== 1) {
      throw new GenerationWorkLeaseLostError(
        input.outboxId,
        input.leaseAttempt,
      );
    }
    const walletReservation = readGenerationWalletReservation(
      run.runtimePolicySnapshot,
    );
    if (
      walletReservation
      && terminalFailure
    ) {
      await releaseConversationWalletUsage(
        {
          usageChargeId: walletReservation.usageChargeId,
          expectedGenerationRunId: run.id,
          failed: true,
          reason: input.errorCode,
          idempotencyKey: `generation:${run.id}:release`,
        },
        tx as unknown as UsageChargeClient,
      );
    }
    return run;
  });
}

type PublicTaskControlPrincipal = {
  representativeSlug: string;
  audienceIdentityId: string;
  audienceId: string;
};

function publicTaskConversationWhere(input: PublicTaskControlPrincipal): Prisma.ConversationWhereInput {
  return {
    representative: { slug: input.representativeSlug },
    audienceIdentityId: input.audienceIdentityId,
    audienceIdentity: { status: { in: ["ANONYMOUS", "REGISTERED"] }, mergedIntoId: null },
    sourceChannel: "web",
    channelThreadId: buildWebConversationThreadId(input.audienceId),
  };
}

/** Task management can outlive new-service admission. Never load answer bodies. */
export async function getPublicGenerationRunControlSnapshot(input: PublicTaskControlPrincipal & { runId: string }) {
  const run = await prisma.generationRun.findFirst({
    where: { id: input.runId, conversation: publicTaskConversationWhere(input) },
    select: { id: true, status: true, updatedAt: true },
  });
  return run ? { id: run.id, status: run.status.toLowerCase(), updatedAt: run.updatedAt.toISOString(), statusOnly: true as const } : null;
}

export async function controlPublicAudienceTask(input: PublicTaskControlPrincipal & { kind: "status" | "cancel"; runId?: string }) {
  const scope = publicTaskConversationWhere(input);
  const conversation = await prisma.conversation.findFirst({ where: scope, select: { id: true, representativeId: true } });
  const absent = { outcome: "not_found", text: "当前会话没有可访问的对应任务。", tasks: [] as Array<{ id: string; status: string }> };
  if (!conversation) return absent;
  await enforcePublicChatPrincipalAdmission({ representativeId: conversation.representativeId, audienceIdentityId: input.audienceIdentityId, operation: "task_control" });
  return runConversationWriteTransaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${conversation.id}))`;
    const current = await tx.conversation.findFirst({ where: { ...scope, id: conversation.id }, select: { id: true } });
    if (!current) return absent;
    const candidates = await tx.generationRun.findMany({
      where: {
        conversationId: current.id,
        ...(input.runId ? { id: input.runId } : input.kind === "cancel" ? { OR: [{ status: { in: cancellableGenerationStatuses } }, v2UnsentResult] } : {}),
      },
      select: { id: true, status: true }, orderBy: { createdAt: "desc" }, take: input.kind === "status" ? 5 : 2,
    });
    const tasks = candidates.map(run => ({ id: run.id, status: run.status.toLowerCase() }));
    if (!tasks.length) return absent;
    if (input.kind === "status") {
      const description = tasks.map(task => `任务 ${task.id}：${task.status}`).join("\n");
      const retained = input.runId && tasks[0]?.status === "completed"
        ? await readClosedV2TaskResult(tx, current.id, input.runId) : null;
      return { outcome: "status", text: retained ? description + "\n" + retained.text : description, tasks,
        ...(retained?.attachments.length ? { attachments: retained.attachments } : {}) };
    }
    if (tasks.length > 1) return { outcome: "needs_target", text: `当前有多个任务，请用 /cancel 任务编号 明确要停止哪一项：${tasks.map(task => task.id).join("、")}`, tasks };
    const targetId = tasks[0]!.id;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${targetId}))`;
    const run = await tx.generationRun.findFirst({ where: { id: targetId, conversationId: current.id }, select: { id: true, status: true, contextSnapshot: true, runtimePolicySnapshot: true } });
    if (!run) return absent;
    if (run.status === GenerationRunStatus.WAITING_HUMAN) return { outcome: "needs_handoff_control", text: "该任务已进入人工服务，请明确是否取消人工排队或结束人工服务。", tasks };
    if (v2Binding(run.contextSnapshot)) {
      const changed = await stopV2Run(tx, current.id, run.id, "v2_stop_requested", "audience");
      const updated = await tx.generationRun.findUniqueOrThrow({ where: { id: run.id }, select: { status: true } });
      tasks[0]!.status = updated.status.toLowerCase();
      return { outcome: changed ? "cancel_requested" : "unchanged",
        text: changed ? "已记录停止请求。未发送的结果不再发送，已派发的操作仍需核对回执。" : "没有可重复停止的操作。", tasks };
    }
    if (!cancellableGenerationStatuses.includes(run.status)) return { outcome: "unchanged", text: `任务当前为 ${run.status.toLowerCase()}；取消请求不能撤销已经发生的操作。`, tasks: [{ id: run.id, status: run.status.toLowerCase() }] };
    const now = new Date();
    const approvals = await tx.approvalRequest.findMany({ where: { generationRunId: run.id, status: "PENDING" }, select: { id: true } });
    if (approvals.length) {
      const rejected = await tx.approvalRequest.updateMany({ where: { id: { in: approvals.map(approval => approval.id) }, status: "PENDING" }, data: { status: "REJECTED", resolvedAt: now, resolvedBy: "audience", decisionNote: "The audience requested cancellation of this task." } });
      if (rejected.count !== approvals.length) throw new Error("public_task_control_conflict");
    }
    const reservation = readGenerationWalletReservation(run.runtimePolicySnapshot);
    const releasedSnapshot = reservation ? markGenerationWalletReleased(run.runtimePolicySnapshot, now) : null;
    const canceled = await tx.generationRun.updateMany({ where: { id: run.id, conversationId: current.id, status: run.status }, data: {
      status: GenerationRunStatus.CANCELED, canceledAt: now, errorCode: "audience_cancel_requested",
      errorMessage: "Cancellation requested; effects already dispatched may still complete.",
      ...(releasedSnapshot ? { runtimePolicySnapshot: releasedSnapshot } : {}),
    } });
    if (canceled.count !== 1) throw new Error("public_task_control_conflict");
    await tx.toolExecution.updateMany({ where: { session: { generationRunId: run.id }, status: { in: ["QUEUED", "BLOCKED"] } }, data: { status: "CANCELED", finishedAt: now } });
    await tx.outboxEvent.updateMany({ where: { aggregateType: "generation_run", aggregateId: run.id, status: { in: ["PENDING", "PROCESSING", "FAILED"] } }, data: { status: "PROCESSED", processedAt: now, lastError: "audience_cancel_requested" } });
    await cancelStartedMemoryUseForGeneration(tx, run.id, "memory_generation_canceled", now);
    await releaseConversationEntitlementByGenerationRunId({ generationRunId: run.id, reason: "audience_cancel_requested" }, tx as unknown as ServiceEntitlementClient);
    if (reservation) await releaseConversationWalletUsage({ usageChargeId: reservation.usageChargeId, expectedGenerationRunId: run.id, reason: "audience_cancel_requested", idempotencyKey: `generation:${run.id}:release` }, tx as unknown as UsageChargeClient);
    return { outcome: "cancel_requested", text: "已记录停止请求；尚未派发的工作已停止。正在派发或已提交的外部操作不一定能撤销，仍需以实际回执为准。", tasks: [{ id: run.id, status: "canceled" }] };
  });
}

// Legacy citation titles and excerpts also accompany the message itself.
// Revalidate the entire page in one statement, independently of range lookups.
async function publicCitationAccess(
  representativeId: string,
  citations: Array<{ knowledgeAssetId: string | null }>,
) {
  const ids = [...new Set(citations.flatMap(c => c.knowledgeAssetId ? [c.knowledgeAssetId] : []))];
  const bindings = ids.length ? await prisma.$queryRaw<Array<{ assetId: string }>>`
    SELECT binding."assetId"
    FROM "KnowledgeAssetRepresentative" binding
    JOIN "KnowledgeAsset" asset ON asset.id = binding."assetId"
    JOIN "Representative" rep ON rep.id = binding."representativeId"
    WHERE rep.id = ${representativeId} AND binding."assetId" = ANY(${ids}::text[])
      AND binding.enabled AND binding."reviewStatus" = 'APPROVED'
      AND asset."ownerId" = rep."ownerId" AND asset."archivedAt" IS NULL AND asset.status <> 'ARCHIVED'
      AND asset.visibility::text IN (${Prisma.join(publishedAssetVisibilities)})
  ` : [];
  const allowed = new Set(bindings.map(row => row.assetId));
  return (citation: { knowledgeAssetId: string | null }) =>
    citation.knowledgeAssetId == null || allowed.has(citation.knowledgeAssetId);
}

const latestPublicCorrection = {
  where: { kind: "correction" }, select: { after: true }, orderBy: { sequence: "desc" }, take: 1,
} as const;

function publicFeedbackText(text: string) {
  return containsToolProtocol(text) ? TOOL_PROTOCOL_FAILURE_TEXT : text;
}

function publicCorrectionNotice(record: Parameters<typeof feedbackRecord>[0]) {
  const notice = feedbackRecord(record);
  return { ...notice, before: publicFeedbackText(notice.before), after: publicFeedbackText(notice.after),
    note: publicFeedbackText(notice.note) };
}

// A correction replaces the delivered reply, including its evidence and files.
// The original remains intact for delivery state checks and the Owner's audit.
function publicReply<T extends Parameters<typeof readableMessage>[0] & {
  text: string | null; content: unknown; inboxFeedback: Array<{ after: string }>;
}>(original: T) {
  const correction = readableMessage(original) && ["SENT", "EDITED"].includes(original.deliveryStatus)
    ? original.inboxFeedback?.[0] : undefined;
  const blocked = containsToolProtocol(original.text ?? "");
  const correctedText = correction && publicFeedbackText(correction.after);
  const message = blocked || correction
    ? { ...original, text: correctedText ?? TOOL_PROTOCOL_FAILURE_TEXT, content: null,
        citations: [], citationRanges: [], attachments: [] }
    : original;
  return { message, blocked, correctedText };
}

export async function getPublicGenerationRunSnapshot(input: {
  representativeSlug: string;
  runId: string;
  audienceIdentityId: string;
  audienceId: string;
  allowDraftPreview?: boolean;
}) {
  const run = await prisma.generationRun.findFirst({
    where: {
      id: input.runId,
      conversation: {
        representative: { slug: input.representativeSlug },
        audienceIdentityId: input.audienceIdentityId,
        sourceChannel: "web",
        channelThreadId: buildWebConversationThreadId(input.audienceId),
      },
    },
    include: {
      conversation: {
        select: {
          representativeId: true,
          outboxEvents: {
            where: {
              aggregateType: "generation_run",
              aggregateId: input.runId,
              eventType: generationRequests,
            },
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { status: true, processedAt: true, attemptCount: true },
          },
        },
      },
      outputMessage: {
        select: {
          id: true,
          text: true,
          content: true,
          citationRanges: publicCitationRangeProjection,
          ...visibilityFields,
          inboxFeedback: latestPublicCorrection,
          createdAt: true,
          citations: {
            select: {
              knowledgeAssetId: true,
              title: true,
              excerpt: true,
              memoryUseItem: { select: { id: true, sourceKind: true } },
            },
          },
          attachments: {
            select: { id: true, fileName: true, mimeType: true, sizeBytes: true, externalUrl: true },
          },
        },
      },
    },
  });
  if (!run) return null;

  const presentationRun = run;
  const originalOutput = presentationRun.outputMessage;
  const reply = originalOutput && publicReply(originalOutput);
  const outputMessage = reply?.message;
  const blockedOutput = reply?.blocked || reply?.correctedText !== undefined;
  const memoryDeliveryBlocked =
    outputMessage?.failureCode === GENERATION_MEMORY_DELIVERY_BLOCKED_ERROR;
  const generationOutbox = run.conversation.outboxEvents[0];
  const outputAwaitingDelivery = Boolean(originalOutput && isUnpublishedGenerationOutput(originalOutput));
  const deliveryCanceled = outputAwaitingDelivery && outputMessage?.deliveryStatus === MessageDeliveryStatus.CANCELED;
  const retryPending = presentationRun.status === GenerationRunStatus.FAILED
    && Boolean(
      generationOutbox
      && generationOutbox.processedAt === null
      && ["PENDING", "PROCESSING", "FAILED"].includes(generationOutbox.status),
    );
  let status = presentationRun.status.toLowerCase();
  if (memoryDeliveryBlocked || deliveryCanceled) status = "canceled";
  else if (outputAwaitingDelivery && generationOutbox?.status === "DEAD_LETTER") status = "failed";
  else if (outputAwaitingDelivery || retryPending) status = "processing";
  const statusOnly = Boolean(outputMessage?.redactedAt || (outputMessage?.retentionExpiresAt && outputMessage.retentionExpiresAt <= new Date()));
  const showRunDetails = !statusOnly && !memoryDeliveryBlocked && !retryPending && !outputAwaitingDelivery;
  const visibleOutput = outputMessage && !statusOnly && !memoryDeliveryBlocked && !outputAwaitingDelivery;

  const citations = visibleOutput
    ? outputMessage.citations.filter(await publicCitationAccess(run.conversation.representativeId, outputMessage.citations))
    : [];
  const runtimeOutcome = readConversationGenerationRuntimeOutcome(
    presentationRun.contextSnapshot,
  );
  const sourceDisclosure = visibleOutput && !blockedOutput
    ? resolvePublicWebAnswerSourceDisclosure({
        modelGenerated: runtimeOutcome?.mode === "model",
        hasAuthorizedCitation: citations.length > 0,
        ...(runtimeOutcome?.verifiedToolEvidence
          ? { hasVerifiedToolEvidence: true }
          : {}),
        sameConversationRecall: isSameConversationRecallMessage(
          outputMessage.content,
        ),
        unverifiedToolFallback: isUnverifiedToolFallbackMessage(
          outputMessage.content,
          outputMessage.text,
        ),
      })
    : null;
  let piStream = readGenerationPiStream(run.contextSnapshot);
  const progressSnapshot = isJsonRecord(run.contextSnapshot) && isJsonRecord(run.contextSnapshot.piProgress) ? run.contextSnapshot.piProgress : undefined;
  if (presentationRun.status !== GenerationRunStatus.PROCESSING || !showRunDetails) piStream = null;
  if (isJsonRecord(run.contextSnapshot) && run.contextSnapshot.piExecutionProtocol === "goal_v2" && !piStream?.phase) piStream = null;
  if (piStream?.phase) {
    const snapshot = isJsonRecord(run.contextSnapshot) ? run.contextSnapshot : {};
    if (!input.allowDraftPreview || snapshot.piExecutionProtocol !== "goal_v2" || !isJsonRecord(snapshot.agentContextAuthorization)
      || piStream.leaseAttempt !== generationOutbox?.attemptCount) piStream = null;
    else if (piStream.text) {
      try {
        // Preview is a disclosure boundary too; check the existing complete
        // source manifest for the requesting audience before returning bytes.
        const { assertAgentContextForExecution } = await import("./agent-context-authorization");
        await assertAgentContextForExecution(run.id);
      } catch { piStream = null; }
    }
  }

  return {
    id: run.id,
    status,
    ...(statusOnly ? { statusOnly: true as const } : {}),
    ...(showRunDetails && presentationRun.errorCode
      ? { errorCode: presentationRun.errorCode }
      : {}),
    ...(showRunDetails && presentationRun.errorMessage
      ? { errorMessage: presentationRun.errorMessage }
      : {}),
    ...(piStream ? { stream: piStream } : {}),
    ...(showRunDetails && presentationRun.status === GenerationRunStatus.PROCESSING
      && progressSnapshot?.leaseAttempt === generationOutbox?.attemptCount
      && readPublicAgentProgress(progressSnapshot) ? { progress: readPublicAgentProgress(progressSnapshot) } : {}),
    ...(visibleOutput
      ? {
          message: {
            id: outputMessage.id,
            text: reply?.correctedText ?? renderPublicConversationMessageText(outputMessage),
            ...(reply?.correctedText !== undefined ? { corrected: true as const } : {}),
            status: outputMessage.deliveryStatus.toLowerCase(),
            createdAt: outputMessage.createdAt.toISOString(),
            ...(projectPublicCitationRanges(outputMessage) ? { citationRanges: projectPublicCitationRanges(outputMessage) } : {}),
            ...(sourceDisclosure ? { sourceDisclosure } : {}),
            ...(hasIncompletePublicKnowledge(outputMessage.content) ? { publicKnowledgeIncomplete: true as const } : {}),
            serviceRequest: readRequestInteraction(outputMessage.content),
            suggestedActions: readPublicSuggestedActions(outputMessage.content),
            sources: readPublicAnswerSources(outputMessage.content),
            execution: readPublicExecution(outputMessage.content),
            citations: citations.map((citation) => ({
              title: citation.title,
              kind: citation.memoryUseItem?.sourceKind === "PUBLIC_KNOWLEDGE" ? "knowledge" as const
                : citation.memoryUseItem?.sourceKind ? "memory" as const : "authorized" as const,
              ...(citation.excerpt ? { excerpt: citation.excerpt } : {}),
            })),
            ...(citations.some(
              (citation) => Boolean(citation.memoryUseItem),
            )
              ? {
                  displayAck: {
                    runId: presentationRun.id,
                    outputMessageId: outputMessage.id,
                  },
                }
              : {}),
            attachments: outputMessage.attachments.map((attachment) => ({
              id: attachment.id,
              fileName: attachment.fileName,
              ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
              ...(typeof attachment.sizeBytes === "number" ? { sizeBytes: attachment.sizeBytes } : {}),
              ...(attachment.externalUrl ? { url: attachment.externalUrl } : {}),
            })),
          },
        }
      : {}),
  };
}

function readGenerationPiStream(value: unknown): {
  sequence: number;
  text: string;
  updatedAt: string;
  phase?: "generating" | "verifying" | "revising" | "withheld";
  leaseAttempt?: number;
} | null {
  if (!isJsonRecord(value) || !isJsonRecord(value.piStream)) return null;
  const stream = value.piStream;
  if (
    (stream.version !== 1 && stream.version !== 2)
    || typeof stream.sequence !== "number"
    || !Number.isSafeInteger(stream.sequence)
    || stream.sequence < 1
    || typeof stream.text !== "string"
    || typeof stream.updatedAt !== "string"
  ) return null;
  if (stream.version === 2 && (!['generating', 'verifying', 'revising', 'withheld'].includes(String(stream.phase))
    || !Number.isSafeInteger(stream.leaseAttempt) || Number(stream.leaseAttempt) < 1)) return null;
  return {
    sequence: stream.sequence,
    text: containsToolProtocolPrefix(stream.text) || (stream.version === 2 && ["withheld", "revising"].includes(String(stream.phase))) ? "" : stream.text.slice(-32_000),
    updatedAt: stream.updatedAt,
    ...(stream.version === 2 ? { phase: stream.phase as "generating" | "verifying" | "revising" | "withheld", leaseAttempt: Number(stream.leaseAttempt) } : {}),
  };
}

function replyFileUrl(slug: string, runId: string) {
  return `/reps/${encodeURIComponent(slug)}/chat/runs/${encodeURIComponent(runId)}/download`;
}

// Render only the immutable, delivered answer. No independent copy survives withdrawal.
export async function getPublicReplyFile(input: {
  representativeSlug: string; runId: string; audienceId: string; audienceIdentityId: string;
}) {
  const externalUrl = replyFileUrl(input.representativeSlug, input.runId);
  const message = await prisma.message.findFirst({
    where: {
      outputForGenerationRuns: { some: { id: input.runId, status: "COMPLETED" } },
      conversation: {
        representative: { slug: input.representativeSlug }, sourceChannel: "web",
        audienceIdentityId: input.audienceIdentityId,
        channelThreadId: buildWebConversationThreadId(input.audienceId),
      },
      senderType: "REPRESENTATIVE", deliveryStatus: "SENT", redactedAt: null, failureCode: null,
      OR: [{ retentionExpiresAt: null }, { retentionExpiresAt: { gt: new Date() } }],
      inboxFeedback: { none: { kind: "correction" } },
    },
    select: { text: true, attachments: { where: { externalUrl, objectKey: null },
      select: { fileName: true, checksum: true } } },
  });
  const file = message?.attachments[0];
  if (!message?.text || containsToolProtocol(message.text) || !file || !["result.md", "result.txt"].includes(file.fileName)
    || createHash("sha256").update(message.text).digest("hex") !== file.checksum) return null;
  return { text: message.text, fileName: file.fileName };
}

export async function getPublicConversationHistory(input: {
  representativeSlug: string;
  audienceIdentityId: string;
  audienceId: string;
  limit?: number;
}) {
  const conversation = await prisma.conversation.findFirst({
    where: {
      representative: { slug: input.representativeSlug },
      audienceIdentityId: input.audienceIdentityId,
      sourceChannel: "web",
      channelThreadId: buildWebConversationThreadId(input.audienceId),
    },
    include: {
      messages: {
        where: {
          redactedAt: null,
          OR: [
            { senderType: { not: MessageSenderType.REPRESENTATIVE } },
            { failureCode: null },
            {
              failureCode: {
                not: GENERATION_MEMORY_DELIVERY_BLOCKED_ERROR,
              },
            },
          ],
        },
        include: {
          inboxFeedback: latestPublicCorrection,
          feedbackNotice:{select:{...feedbackFields,message:{select:visibilityFields}}},
          citationRanges: publicCitationRangeProjection,
          citations: {
            select: {
              knowledgeAssetId: true,
              title: true,
              excerpt: true,
              memoryUseItem: {
                select: {
                  sourceKind: true,
                  useRun: { select: { generationRunId: true } },
                },
              },
            },
          },
          attachments: {
            select: { id: true, fileName: true, mimeType: true, sizeBytes: true, externalUrl: true },
          },
          outputForGenerationRuns: {
            where: { status: GenerationRunStatus.COMPLETED },
            select: {
              contextSnapshot: true,
              inputMessage: {
                select: { clientMessageId: true },
              },
            },
            orderBy: { completedAt: "desc" },
            take: 1,
          },
        },
        // Fetch the newest window. Ordering ascending before `take` returns
        // the oldest messages forever once a long-lived conversation crosses
        // the history limit, which makes newly accepted messages disappear
        // from the visitor page while remaining visible to the Owner Inbox.
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: Math.max(1, Math.min(200, input.limit || 100)),
      },
      handoffRequests: {
        where: { audienceIdentityId: input.audienceIdentityId, reason: "web_direct",
          status: { in: [HandoffStatus.OPEN, HandoffStatus.REVIEWING, HandoffStatus.ACCEPTED] } },
        select: { id: true },
        take: 1,
      },
      assignments: {
        where: { status: ConversationAssignmentStatus.ACTIVE },
        orderBy: { assignedAt: "desc" },
        take: 1,
      },
      episodes: { orderBy: { sequence: "desc" }, take: 1 },
      generationRuns: {
        orderBy: { createdAt: "desc" },
        take: 1,
      },
    },
    orderBy: { lastMessageAt: "desc" },
  });
  if (!conversation) {
    return {
      state: "new",
      humanActive: false,
      freeRepliesUsed: 0,
      messages: [],
    };
  }
  const interactions = conversation.messages.map(message => readRequestInteraction(message.content));
  // Intake has no preparation row until the agent asks a question or drafts.
  // Bind progress to the actual input, never to an unrelated reply in this thread.
  const latest = conversation.generationRuns?.[0];
  const lastTurn = conversation.messages.findIndex((message, i) =>
    Boolean(interactions[i]) || (message.senderType !== MessageSenderType.SYSTEM && message.senderType !== MessageSenderType.TOOL));
  const intake = interactions[lastTurn]?.type === "intake" && conversation.messages[lastTurn]?.senderType === MessageSenderType.AUDIENCE
    ? conversation.messages[lastTurn] : undefined;
  let intakeState: "pending" | "failed" | "held" | "approval" | undefined;
  if (intake) {
    const human = conversation.assignments.length > 0 || [conversation.state, conversation.episodes[0]?.status]
      .some(state => state === "HUMAN_ACTIVE" || state === "NEEDS_HUMAN");
    if (human) intakeState = "held";
    else if (latest?.inputMessageId === intake.id) {
      switch (latest.status) {
        case "QUEUED":
        case "PROCESSING": intakeState = "pending"; break;
        case "WAITING_APPROVAL": intakeState = "approval"; break;
        case "WAITING_HUMAN": intakeState = "held"; break;
        case "CANCELED": intakeState = "failed"; break;
        case "FAILED": {
          // A worker attempt can fail while its event still has retries left.
          const retry = await prisma.outboxEvent.findFirst({
            where: { conversationId: conversation.id, aggregateType: "generation_run", aggregateId: latest.id, eventType: "generation.requested",
              OR: [{ status: "PROCESSING" }, { status: { in: ["PENDING", "FAILED"] }, attemptCount: { lt: GENERATION_WORK_MAX_ATTEMPTS } }] },
            select: { id: true },
          });
          intakeState = retry ? "pending" : "failed";
          break;
        }
      }
    }
  }
  const preparationIds = [...new Set(interactions.flatMap(i => i?.preparationId ? [i.preparationId] : []))];
  const requestIds = [...new Set(interactions.flatMap(i => i?.requestId ? [i.requestId] : []))];
  const [preparations, requests, canDisplayCitation] = await Promise.all([
    preparationIds.length ? prisma.serviceRequestPreparation.findMany({ where: { id: { in: preparationIds }, conversationId: conversation.id, actorRole: "visitor", audienceIdentityId: input.audienceIdentityId }, select: { id: true, status: true, revision: true } }) : Promise.resolve([]),
    requestIds.length ? prisma.serviceRequest.findMany({ where: { id: { in: requestIds }, conversationId: conversation.id, audienceIdentityId: input.audienceIdentityId }, select: { id: true, direction: true, parentId: true } }) : Promise.resolve([]),
    publicCitationAccess(conversation.representativeId, conversation.messages.flatMap(message => message.citations)),
  ]);
  const preparationById = new Map(preparations.map(p => [p.id, p]));
  const requestById = new Map(requests.map(r => [r.id, r]));
  return {
    state: conversation.state.toLowerCase(),
    humanActive: Boolean(conversation.assignments[0]),
    ...(conversation.handoffRequests?.[0] && { handoffId: conversation.handoffRequests[0].id }),
    freeRepliesUsed: conversation.freeRepliesUsed,
    messages: [...conversation.messages]
      .reverse()
      .filter((message) => {
        if (message.retentionExpiresAt && message.retentionExpiresAt <= new Date()) return false;
        if (message.senderType === MessageSenderType.REPRESENTATIVE) {
          return message.failureCode !== GENERATION_MEMORY_DELIVERY_BLOCKED_ERROR
            && !isUnpublishedGenerationOutput(message);
        }
        // A visitor's own submission is local history immediately. A question
        // from the owner becomes chat history only after Web delivery.
        if (message.senderType === MessageSenderType.SYSTEM) {
          const event = readRequestInteraction(message.content);
          if (event?.type === "request") {
            const request = requestById.get(event.requestId ?? "");
            if (!request) return false;
            if (request.direction === "owner_to_visitor") {
              return ["SENT", "EDITED"].includes(message.deliveryStatus) && readableMessage(message);
            }
          }
        }
        return true;
      })
      .map((original) => {
      const reply = original.senderType === MessageSenderType.REPRESENTATIVE ? publicReply(original) : undefined;
      const message = reply?.message ?? original;
      const blockedOutput = reply?.blocked;
      const correction = reply?.correctedText !== undefined;
      const notice = blockedOutput ? null : message.feedbackNotice;
      const interaction = message.redactedAt ? null : readRequestInteraction(message.content);
      const citations = message.citations.filter(canDisplayCitation);
      const displayRunId = citations.find(
        (citation) => Boolean(citation.memoryUseItem),
      )?.memoryUseItem?.useRun.generationRunId;
      const generation = message.outputForGenerationRuns[0];
      const runtimeOutcome = readConversationGenerationRuntimeOutcome(
        generation?.contextSnapshot,
      );
      const sourceDisclosure = !blockedOutput && message.senderType === MessageSenderType.REPRESENTATIVE
        ? resolvePublicWebAnswerSourceDisclosure({
          modelGenerated: runtimeOutcome?.mode === "model",
          hasAuthorizedCitation: citations.length > 0,
          ...(runtimeOutcome?.verifiedToolEvidence
            ? { hasVerifiedToolEvidence: true }
            : {}),
          sameConversationRecall: isSameConversationRecallMessage(
            message.content,
          ),
          unverifiedToolFallback: isUnverifiedToolFallbackMessage(
            message.content,
            message.text,
          ),
        })
        : null;
      return {
        id: message.id,
        role: message.senderType === MessageSenderType.AUDIENCE ? ("user" as const) : ("assistant" as const),
        senderType: normalizeSenderType(message.senderType),
        ...(message.senderDisplayName ? { senderDisplayName: message.senderDisplayName } : {}),
        text: reply?.correctedText ?? requestInteractionDisplayText(
          message.senderType === MessageSenderType.AUDIENCE ? stripPublicSkillSelectionPrefix(renderPublicConversationMessageText(message)) : renderPublicConversationMessageText(message),
          interaction, preparationById.get(interaction?.preparationId ?? ""), requestById.get(interaction?.requestId ?? ""),
        ),
        ...(correction ? {corrected:true} : {}),
        ...(notice?.kind==="correction" && readableMessage(notice.message) && readableMessage(message)?{correctionNotice:publicCorrectionNotice(notice)}:{}),
        ...(!correction && projectPublicCitationRanges(message) ? { citationRanges: projectPublicCitationRanges(message) } : {}),
        status: message.deliveryStatus.toLowerCase(),
        createdAt: message.createdAt.toISOString(),
        ...(generation?.inputMessage.clientMessageId
          ? {
              generationInputClientMessageId:
                generation.inputMessage.clientMessageId,
            }
          : {}),
        ...(!correction && sourceDisclosure ? { sourceDisclosure } : {}),
        ...(!correction && hasIncompletePublicKnowledge(message.content) ? { publicKnowledgeIncomplete: true as const } : {}),
        ...(interaction && !correction ? { serviceRequest: interaction } : {}),
        ...(intakeState && message.id === intake?.id && !correction ? { intakeState } : {}),
        suggestedActions: correction || message.redactedAt ? [] : readPublicSuggestedActions(message.content),
        sources: correction ? [] : readPublicAnswerSources(message.content),
        execution: correction || message.redactedAt ? [] : readPublicExecution(message.content),
        citations: correction ? [] : citations.map((citation) => ({
          title: citation.title,
          kind: citation.memoryUseItem?.sourceKind === "PUBLIC_KNOWLEDGE" ? "knowledge" as const
            : citation.memoryUseItem?.sourceKind ? "memory" as const : "authorized" as const,
          ...(citation.excerpt ? { excerpt: citation.excerpt } : {}),
        })),
        ...(!correction && displayRunId
          ? {
              displayAck: {
                runId: displayRunId,
                outputMessageId: message.id,
              },
            }
          : {}),
        attachments: message.attachments.map((attachment) => ({
          id: attachment.id,
          fileName: attachment.fileName,
          ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
          ...(typeof attachment.sizeBytes === "number" ? { sizeBytes: attachment.sizeBytes } : {}),
          ...(attachment.externalUrl ? { url: attachment.externalUrl } : {}),
        })),
      };
      }),
  };
}

function hasIncompletePublicKnowledge(content: unknown) {
  return isJsonRecord(content) && content.publicKnowledgeIncomplete === true;
}

function isUnpublishedGenerationOutput(message: { content: unknown; deliveryStatus: MessageDeliveryStatus }) {
  return message.deliveryStatus !== MessageDeliveryStatus.SENT
    && isJsonRecord(message.content)
    && (message.content.requiresGenerationDelivery === true || message.content.citationProtocol === "reference-v1"
      || message.content.kind === "compute_approval_result");
}

export function renderPublicConversationMessageText(message: {
  senderType?: MessageSenderType;
  text?: string | null;
  content?: unknown;
  attachments?: Array<{ fileName: string }>;
}) {
  if ((!message.senderType || message.senderType === MessageSenderType.REPRESENTATIVE) && containsToolProtocol(message.text ?? "")) {
    return TOOL_PROTOCOL_FAILURE_TEXT;
  }
  if (isJsonRecord(message.content) && message.content.citationProtocol === "reference-v1") return message.text ?? "";
  const text = stripLegacyUnverifiedToolFallbackPrefix(message.text || "");
  const publicText = text
    .replace(
      /\n{1,2}(?:知识依据：[^\n]*(?:\n知识依据：[^\n]*)*)/gu,
      "",
    )
    .replace(
      /根据授权资料\s*[\[【][^\]】\n]{1,160}[\]】][，,]?\s*/gu,
      "",
    )
    .replace(
      /\n{1,2}(?:(?:实际|预计)?消耗|actual credits?|estimated credits?)\s*[：:]?\s*\d+\s*credits?\b/giu,
      "",
    )
    .trim();
  const content = message.content && typeof message.content === "object" && !Array.isArray(message.content)
    ? message.content as Record<string, unknown>
    : null;
  const hasInternalPath = /\/(?:workspace|tmp)(?:\/|\b)/i.test(publicText);
  if (!hasInternalPath) return publicText;

  const attachmentLines = message.attachments?.length
    ? message.attachments.map((attachment) => `已生成文件：${attachment.fileName.split("/").pop() || "result.txt"}`).join("\n")
    : "没有生成可展示的结果文件。";
  if (content?.kind === "compute_approval_result") {
    const outcome = content.outcome;
    if (outcome === "completed") return `审批已通过，委托任务执行完成。\n\n${attachmentLines}`;
    if (outcome === "rejected") return "委托任务未获批准，因此没有执行。";
    if (outcome === "expired") return "委托任务审批已超时，任务未执行。如仍需要，请重新提交请求。";
    if (outcome === "policy_denied") return "审批后安全策略复核未通过，任务没有执行。";
    return `审批已通过，但委托任务执行失败。\n\n${attachmentLines}`;
  }
  if (content?.kind === "compute_approval_pending") {
    return publicText.replace(/操作：[\s\S]*?(?=\n\n风险：)/, "操作：执行已提交的委托任务");
  }
  if (content?.intent === "compute") {
    return `委托任务执行结果。\n\n${attachmentLines}`;
  }
  return publicText;
}

/**
 * Durably records Matrix provider arrivals before the bridge performs any
 * remote room validation or disclosure delivery. This is persistence-only:
 * business ingestion remains in ingestMatrixApplicationServiceTransaction.
 */
export async function persistMatrixApplicationServiceProviderArrivals(input: {
  transactionId: string;
  events: MatrixApplicationServiceEvent[];
}): Promise<void> {
  await persistMatrixApplicationServiceEvents(input);
}

async function persistMatrixApplicationServiceEvents(input: {
  transactionId: string;
  events: MatrixApplicationServiceEvent[];
}): Promise<PersistedMatrixApplicationServiceEvent[]> {
  const persistedEvents: PersistedMatrixApplicationServiceEvent[] = [];
  const matrixConnectionId = resolveMatrixApplicationServiceConnectionId();
  const directInviteTargetByRoomId = new Map<string, string>();
  for (const event of input.events) {
    const roomId = event.room_id?.trim();
    const managedMatrixUserId = event.state_key?.trim();
    if (
      roomId
      && managedMatrixUserId
      && isExplicitMatrixDirectInvite(event)
      && !directInviteTargetByRoomId.has(roomId)
    ) {
      directInviteTargetByRoomId.set(roomId, managedMatrixUserId);
    }
  }
  const arrivalFenceByRoomId = new Map<
    string,
    Promise<MatrixProviderArrivalFence | null>
  >();

  // Matrix homeservers retry transactions, so the immutable provider event id
  // is both the durable arrival identity and the idempotency key.
  for (const event of input.events) {
    const eventId = event.event_id?.trim();
    const eventType = event.type?.trim();
    if (!eventId || !eventType) continue;
    const sanitizedEvent = sanitizeMatrixApplicationServiceEvent(event);
    const roomId = event.room_id?.trim();
    let arrivalFence: MatrixProviderArrivalFence | null = null;
    if (roomId) {
      let pendingFence = arrivalFenceByRoomId.get(roomId);
      if (!pendingFence) {
        pendingFence = resolveMatrixProviderArrivalFence({
          roomId,
          managedMatrixUserId:
            directInviteTargetByRoomId.get(roomId) ?? null,
        });
        arrivalFenceByRoomId.set(roomId, pendingFence);
      }
      arrivalFence = await pendingFence;
    }
    const arrivalPayload = buildMatrixProviderArrivalPayload(
      sanitizedEvent.event,
      arrivalFence,
    );

    const inbox = await prisma.channelEventInbox.upsert({
      where: {
        kind_connectionId_externalEventId: {
          kind: RepresentativeChannelKind.MATRIX,
          connectionId: matrixConnectionId,
          externalEventId: eventId,
        },
      },
      create: {
        kind: RepresentativeChannelKind.MATRIX,
        transport: ChannelTransport.MATRIX,
        sourceProvider: ChannelSourceProvider.MATRIX,
        connectionId: matrixConnectionId,
        originKey: `matrix:${matrixConnectionId}:${eventId}`,
        transactionId: input.transactionId,
        externalEventId: eventId,
        eventType,
        payload: arrivalPayload,
        privateCredentialHash: sanitizedEvent.privateCredentialHash,
        status: "PENDING",
        attemptCount: 0,
      },
      // The first payload is canonical. A replay with the same Matrix event id
      // must not replace the forensic record or repeat side effects.
      update: {},
      select: {
        id: true,
        status: true,
        attemptCount: true,
        eventType: true,
        payload: true,
        privateCredentialHash: true,
        lastError: true,
      },
    });

    const persistedPayload = isJsonRecord(inbox.payload)
      ? inbox.payload
      : arrivalPayload;
    // Only the envelope on the immutable first payload is trusted. A replay
    // cannot add a fence to a legacy row or replace the arrival lifecycle with
    // the endpoint's current lifecycle.
    const persistedArrivalFence = readMatrixProviderArrivalFence(
      persistedPayload[matrixProviderArrivalFencePayloadKey],
    );
    const sanitizedPersistedEvent = sanitizeMatrixApplicationServiceEvent(
      persistedPayload as MatrixApplicationServiceEvent,
    ).event;
    const canonicalPersistedPayload = buildMatrixProviderArrivalPayload(
      sanitizedPersistedEvent,
      persistedArrivalFence,
    );
    if (
      JSON.stringify(canonicalPersistedPayload)
      !== JSON.stringify(persistedPayload)
    ) {
      await prisma.channelEventInbox.update({
        where: { id: inbox.id },
        data: {
          payload: canonicalPersistedPayload,
        },
      });
    }

    persistedEvents.push({
      eventId,
      eventType: inbox.eventType,
      event: sanitizedPersistedEvent,
      inboxId: inbox.id,
      inboxStatus: inbox.status,
      attemptCount: inbox.attemptCount,
      lastError: inbox.lastError,
      privateCredentialHash: inbox.privateCredentialHash ?? null,
      arrivalFence: persistedArrivalFence,
    });
  }
  return persistedEvents;
}

/**
 * Loads the immutable provider payload and admits content only when its first
 * durable arrival happened in the exact lifecycle that is still active.
 * Encryption plus leave/ban membership state is deliberately exempt because
 * it can only tighten room safety. Invite/join/knock state can grant access,
 * so it must prove the same lifecycle as ordinary content.
 */
export async function admitCurrentMatrixApplicationServiceProviderEvents(
  events: MatrixApplicationServiceEvent[],
): Promise<MatrixProviderArrivalAdmissionResult> {
  const matrixConnectionId = resolveMatrixApplicationServiceConnectionId();
  const eventIds = [...new Set(events.flatMap((event) => {
    const eventId = event.event_id?.trim();
    return eventId ? [eventId] : [];
  }))];
  if (eventIds.length === 0) return { events: [], ignored: [] };

  const rows = await prisma.channelEventInbox.findMany({
    where: {
      kind: RepresentativeChannelKind.MATRIX,
      connectionId: matrixConnectionId,
      externalEventId: { in: eventIds },
    },
    select: {
      id: true,
      externalEventId: true,
      eventType: true,
      payload: true,
      status: true,
    },
  });
  const rowByEventId = new Map(
    rows.map((row) => [row.externalEventId, row]),
  );
  const bindingByRoomId = new Map<
    string,
    Promise<Awaited<ReturnType<typeof loadCurrentMatrixArrivalBinding>>>
  >();
  const admittedEvents: MatrixApplicationServiceEvent[] = [];
  const ignored: MatrixProviderArrivalAdmissionResult["ignored"] = [];

  for (const incomingEvent of events) {
    const eventId = incomingEvent.event_id?.trim();
    if (!eventId) continue;
    const row = rowByEventId.get(eventId);
    if (!row || !isJsonRecord(row.payload)) continue;
    const canonicalEvent = sanitizeMatrixApplicationServiceEvent(
      row.payload as MatrixApplicationServiceEvent,
    ).event;
    if (
      row.eventType === "m.room.encryption"
      || isMatrixSafetyTighteningMembershipEvent(canonicalEvent)
    ) {
      admittedEvents.push(canonicalEvent);
      continue;
    }

    const arrivalFence = readMatrixProviderArrivalFence(
      row.payload[matrixProviderArrivalFencePayloadKey],
    );
    const roomId = canonicalEvent.room_id?.trim();
    let currentBinding = null;
    if (roomId) {
      let pendingBinding = bindingByRoomId.get(roomId);
      if (!pendingBinding) {
        pendingBinding = loadCurrentMatrixArrivalBinding(roomId);
        bindingByRoomId.set(roomId, pendingBinding);
      }
      currentBinding = await pendingBinding;
    }
    let matchesCurrentLifecycle = Boolean(
      currentBinding
      && matrixProviderArrivalFenceMatches({
        arrivalFence,
        representativeBindingId:
          currentBinding.representativeBindingId,
        representativeAssignmentRevision:
          currentBinding.representativeAssignmentRevision,
        currentBinding: currentBinding.representativeBinding,
      }),
    );
    if (
      !matchesCurrentLifecycle
      && !currentBinding
      && arrivalFence
      && isExplicitMatrixDirectInvite(canonicalEvent)
    ) {
      const currentEndpointBinding =
        await loadCurrentMatrixArrivalEndpointBinding(
          arrivalFence.representativeBindingId,
        );
      matchesCurrentLifecycle = matrixProviderArrivalFenceMatches({
        arrivalFence,
        representativeBindingId: arrivalFence.representativeBindingId,
        representativeAssignmentRevision:
          arrivalFence.endpointAssignmentRevision,
        currentBinding: currentEndpointBinding,
      });
    }
    if (matchesCurrentLifecycle) {
      admittedEvents.push(canonicalEvent);
      continue;
    }

    if (row.status !== "PROCESSED") {
      await markMatrixInboxProcessed(row.id);
    }
    ignored.push({
      eventId,
      reason: arrivalFence
        ? "matrix_provider_arrival_lifecycle_stale"
        : "matrix_provider_arrival_fence_missing",
    });
  }

  return { events: admittedEvents, ignored };
}

export async function ingestMatrixApplicationServiceTransaction(input: {
  transactionId: string;
  events: MatrixApplicationServiceEvent[];
}) {
  const results: MatrixApplicationServiceIngestResult[] = [];
  const persistedEvents = await persistMatrixApplicationServiceEvents(input);

  // An encryption state event and a direct invite can be delivered in the
  // same transaction. Refuse to create the room even when the invite happens
  // to appear first in the array; ordering must not weaken the MVP boundary.
  const encryptedRoomIds = new Set(
    persistedEvents.flatMap(({ eventType, event }) =>
      eventType === "m.room.encryption" && event.room_id?.trim()
        ? [event.room_id.trim()]
        : [],
    ),
  );
  const persistedEventOrder = new Map(
    persistedEvents.map(({ eventId }, index) => [eventId, index]),
  );
  const securityEvents = persistedEvents.filter(
    ({ eventType }) =>
      eventType === "m.room.encryption" || eventType === "m.room.member",
  );
  const contentEvents = persistedEvents.filter(
    ({ eventType }) =>
      eventType !== "m.room.encryption" && eventType !== "m.room.member",
  );

  // Matrix state events define whether a room is still safe to use. A
  // homeserver may place an earlier message/redaction before a later
  // encryption or membership event in the same transaction, so apply all
  // security state first and only then process room content.
  for (const persisted of [...securityEvents, ...contentEvents]) {
    const {
      eventId,
      eventType,
      event,
      inboxId,
      inboxStatus,
      attemptCount,
      lastError,
      privateCredentialHash,
      arrivalFence,
    } = persisted;
    if (inboxStatus === "PROCESSED") {
      results.push({ eventId, status: "duplicate" });
      continue;
    }
    if (inboxStatus === "DEAD_LETTER") {
      if (isMatrixMemorySafetyControlEvent(eventType, event)) {
        await prisma.channelEventInbox.update({
          where: { id: inboxId },
          data: {
            status: "FAILED",
            attemptCount: 0,
            processedAt: null,
            availableAt: new Date(Date.now() + matrixEventRetryDelayMs),
            lastError: "matrix_memory_control_reopened",
          },
        });
        results.push({
          eventId,
          status: "failed",
          reason: "matrix_memory_control_reopened",
        });
        continue;
      }
      results.push({
        eventId,
        status: "ignored",
        reason: "matrix_event_dead_lettered",
      });
      continue;
    }
    if (attemptCount >= matrixEventMaximumAttempts) {
      if (isMatrixMemorySafetyControlEvent(eventType, event)) {
        await prisma.channelEventInbox.update({
          where: { id: inboxId },
          data: {
            status: "FAILED",
            attemptCount: 0,
            processedAt: null,
            availableAt: new Date(Date.now() + matrixEventRetryDelayMs),
            lastError: lastError || "matrix_memory_control_retrying",
          },
        });
        results.push({
          eventId,
          status: "failed",
          reason: "matrix_memory_control_retrying",
        });
        continue;
      }
      await prisma.channelEventInbox.update({
        where: { id: inboxId },
        data: {
          status: "DEAD_LETTER",
          processedAt: new Date(),
          lastError: lastError || "matrix_event_attempts_exhausted",
        },
      });
      results.push({
        eventId,
        status: "ignored",
        reason: "matrix_event_attempts_exhausted",
      });
      continue;
    }

    const claimedAt = new Date();
    const claim = await prisma.channelEventInbox.updateMany({
      where: {
        id: inboxId,
        OR: [
          {
            status: { in: ["PENDING", "FAILED"] },
            availableAt: { lte: claimedAt },
          },
          {
            status: "PROCESSING",
            availableAt: { lte: claimedAt },
          },
        ],
      },
      data: {
        status: "PROCESSING",
        attemptCount: { increment: 1 },
        availableAt: new Date(claimedAt.getTime() + matrixEventProcessingLeaseMs),
        processedAt: null,
        lastError: null,
      },
    });
    if (claim.count === 0) {
      const current = await prisma.channelEventInbox.findUnique({
        where: { id: inboxId },
        select: { status: true, lastError: true },
      });
      if (current?.status === "PROCESSED") {
        results.push({ eventId, status: "duplicate" });
      } else if (current?.status === "DEAD_LETTER") {
        results.push({
          eventId,
          status: "ignored",
          reason: "matrix_event_dead_lettered",
        });
      } else {
        results.push({
          eventId,
          status: "failed",
          reason: current?.lastError
            || lastError
            || (current?.status === "PROCESSING"
              ? "matrix_event_already_processing"
              : "matrix_event_retry_not_ready"),
        });
      }
      continue;
    }

    try {
      const roomId = event.room_id?.trim();
      if (
        !roomId
        || ![
          "m.room.message",
          "m.room.redaction",
          "m.room.member",
          "m.room.encryption",
        ].includes(eventType)
      ) {
        await markMatrixInboxProcessed(inboxId);
        results.push({
          eventId,
          status: "ignored",
          reason: !roomId ? "matrix_room_id_missing" : "matrix_event_type_unsupported",
        });
        continue;
      }

      if (eventType === "m.room.encryption") {
        await isolateMatrixConversationRoom({
          roomId,
          reason: "matrix_room_encrypted",
          eventId,
          ...(event.sender?.trim() ? { observedMemberId: event.sender.trim() } : {}),
        });
        await markMatrixInboxProcessed(inboxId);
        results.push({ eventId, status: "ignored", reason: "matrix_room_encrypted" });
        continue;
      }

      if (eventType === "m.room.member") {
        const membership = typeof event.content?.membership === "string"
          ? event.content.membership
          : "";
        const managedMatrixUserId = event.state_key?.trim();
        const audienceMatrixUserId = event.sender?.trim();
        const managedTarget = managedMatrixUserId
          ? await prisma.matrixVirtualUserBinding.findUnique({
              where: { matrixUserId: managedMatrixUserId },
              select: {
                representativeId: true,
                matrixUserId: true,
                enabled: true,
              },
            })
          : null;
        const isDirectInvite = isExplicitMatrixDirectInvite(event);
        if (
          membership === "invite"
          && managedTarget?.enabled
          && managedTarget.representativeId
          && audienceMatrixUserId
          && audienceMatrixUserId !== managedTarget.matrixUserId
          && isDirectInvite
        ) {
          if (!arrivalFence) {
            await markMatrixInboxProcessed(inboxId);
            results.push({
              eventId,
              status: "ignored",
              reason: "matrix_provider_arrival_fence_missing",
            });
            continue;
          }
          if (encryptedRoomIds.has(roomId)) {
            await markMatrixInboxProcessed(inboxId);
            results.push({ eventId, status: "ignored", reason: "matrix_room_encrypted" });
            continue;
          }
          const provisioned = await provisionMatrixDirectConversation({
            representativeId: managedTarget.representativeId,
            roomId,
            audienceMatrixUserId,
            representativeMatrixUserId: managedTarget.matrixUserId,
            expectedEndpointLifecycleRevision:
              arrivalFence.endpointLifecycleRevision,
            directInvite: true,
          });
          await markMatrixInboxProcessed(inboxId);
          results.push(
            provisioned.status === "isolated_conflict"
              ? {
                  eventId,
                  status: "ignored",
                  reason: provisioned.reason,
                }
              : { eventId, status: "processed" },
          );
          continue;
        }

        // Do not provision on an ordinary invite. Matrix clients may emit room
        // invitations for groups without a reliable 1:1 signal.
        if (membership === "invite" && managedTarget) {
          await markMatrixInboxProcessed(inboxId);
          results.push({
            eventId,
            status: "ignored",
            reason: "matrix_membership_not_explicit_direct_invite",
          });
          continue;
        }

        const membershipUpdate = managedMatrixUserId
          ? await recordMatrixRoomMembership({
              roomId,
              memberId: managedMatrixUserId,
              membership,
              eventId,
            })
          : null;
        await markMatrixInboxProcessed(inboxId);
        results.push(membershipUpdate
          ? {
              eventId,
              status: "ignored",
              reason: membershipUpdate.isolated
                ? "matrix_room_membership_isolated"
                : "matrix_room_membership_updated",
            }
          : {
              eventId,
              status: "ignored",
              reason: "matrix_membership_not_managed_invite",
            });
        continue;
      }

      const virtualSender = event.sender
        ? await prisma.matrixVirtualUserBinding.findUnique({
            where: { matrixUserId: event.sender },
            select: { id: true },
          })
        : null;
      if (virtualSender) {
        await markMatrixInboxProcessed(inboxId);
        results.push({ eventId, status: "ignored", reason: "matrix_managed_sender_echo" });
        continue;
      }

      const binding = await prisma.conversationChannelBinding.findFirst({
        where: {
          kind: RepresentativeChannelKind.MATRIX,
          externalConversationId: roomId,
        },
        include: {
          representativeBinding: {
            select: {
              id: true,
              status: true,
              desiredState: true,
              healthStatus: true,
              externalUserId: true,
              endpointAssignmentRevision: true,
              endpointLifecycleRevision: true,
            },
          },
          conversation: {
            include: {
              representative: {
                select: {
                  id: true,
                  slug: true,
                  lifecycleState: true,
                  activeVersionId: true,
                  publicMode: true,
                  runtimePolicyOverlays: {
                    where: { enabled: true },
                    select: {
                      enabled: true,
                      priority: true,
                      startsAt: true,
                      expiresAt: true,
                      payload: true,
                    },
                  },
                },
              },
              contact: {
                select: {
                  id: true,
                  channelUserId: true,
                  externalUserId: true,
                },
              },
              participants: {
                select: {
                  kind: true,
                  participantId: true,
                  leftAt: true,
                  metadata: true,
                },
              },
            },
          },
        },
      });
      if (!binding) {
        throw new Error("matrix_room_not_provisioned");
      }

      await prisma.channelEventInbox.update({
        where: { id: inboxId },
        data: { conversationId: binding.conversationId },
      });

      if (!isMatrixDirectBindingSafe(binding.metadata)) {
        if (
          readMatrixRoomSecurityState(binding.metadata)
          === "PENDING_REMOTE_VALIDATION"
        ) {
          await deferMatrixInboxEvent(
            inboxId,
            "matrix_room_pending_remote_validation",
          );
          results.push({
            eventId,
            status: "failed",
            reason: "matrix_room_pending_remote_validation",
          });
          continue;
        }
        await markMatrixInboxProcessed(inboxId);
        results.push({ eventId, status: "ignored", reason: "matrix_room_not_private_unencrypted" });
        continue;
      }

      const sender = event.sender?.trim();
      if (!sender || !isMatrixAudienceSenderAuthorized({
        sender,
        contact: binding.conversation.contact,
        participants: binding.conversation.participants,
      })) {
        await markMatrixInboxProcessed(inboxId);
        results.push({ eventId, status: "ignored", reason: "matrix_sender_not_authorized" });
        continue;
      }

      const observedAvailability = resolveChannelAvailability({
        channel: "matrix",
        lifecycleState:
          binding.conversation.representative.lifecycleState,
        activeVersionId:
          binding.conversation.representative.activeVersionId,
        publicMode: binding.conversation.representative.publicMode,
        binding: binding.representativeBinding
          ? {
              legacyStatus: binding.representativeBinding.status,
              desiredState: binding.representativeBinding.desiredState,
              healthStatus: binding.representativeBinding.healthStatus,
            }
          : null,
        matrixEndpoint: {
          conversationRepresentativeMatrixUserId:
            readMatrixRepresentativeUserId(binding.metadata),
          representativeMatrixUserId:
            binding.representativeBinding?.externalUserId,
          conversationRepresentativeAssignmentRevision:
            binding.representativeAssignmentRevision,
          representativeAssignmentRevision:
            binding.representativeBinding
              ?.endpointAssignmentRevision,
        },
        overlays:
          binding.conversation.representative.runtimePolicyOverlays.map(
            (overlay) => ({
              ...overlay,
              payload: isJsonRecord(overlay.payload)
                ? overlay.payload
                : {},
            }),
          ),
      });
      if (!observedAvailability.available) {
        await markMatrixInboxProcessed(inboxId);
        results.push({
          eventId,
          status: "ignored",
          reason: observedAvailability.code,
        });
        continue;
      }
      if (!binding.representativeBinding) {
        throw new ChannelUnavailableError("channel_not_connected");
      }
      const representativeMatrixUserId =
        binding.representativeBinding.externalUserId;
      if (!representativeMatrixUserId) {
        throw new ChannelUnavailableError("channel_disconnected");
      }
      const fenced = await withSkillSelectionRefresh(allowRefresh => withActiveMatrixRepresentativeChannelFence(
        {
          representativeId: binding.conversation.representative.id,
          representativeMatrixUserId,
        },
        async (tx): Promise<MatrixApplicationServiceIngestResult> => {
          // The representative lifecycle and channel health are read again
          // while the same lifecycle fence used by pause/disconnect is held.
          // That makes disconnect linearizable with bind, edit, redaction and
          // normal message side effects instead of protecting only delivery.
          const currentBinding =
            await tx.representativeChannelBinding.findUnique({
              where: {
                representativeId_kind: {
                  representativeId:
                    binding.conversation.representative.id,
                  kind: RepresentativeChannelKind.MATRIX,
                },
              },
              select: {
                id: true,
                status: true,
                desiredState: true,
                healthStatus: true,
                externalUserId: true,
                endpointAssignmentRevision: true,
                endpointLifecycleRevision: true,
                representative: {
                  select: {
                    lifecycleState: true,
                    activeVersionId: true,
                    publicMode: true,
                    runtimePolicyOverlays: {
                      where: { enabled: true },
                      select: {
                        enabled: true,
                        priority: true,
                        startsAt: true,
                        expiresAt: true,
                        payload: true,
                      },
                    },
                  },
                },
              },
            });
          const availability = resolveChannelAvailability({
            channel: "matrix",
            lifecycleState:
              currentBinding?.representative.lifecycleState ?? "ARCHIVED",
            activeVersionId:
              currentBinding?.representative.activeVersionId ?? null,
            publicMode:
              currentBinding?.representative.publicMode ?? false,
            binding: currentBinding
              ? {
                  legacyStatus: currentBinding.status,
                  desiredState: currentBinding.desiredState,
                  healthStatus: currentBinding.healthStatus,
                }
              : null,
            matrixEndpoint: {
              conversationRepresentativeMatrixUserId:
                readMatrixRepresentativeUserId(binding.metadata),
              representativeMatrixUserId: currentBinding?.externalUserId,
              conversationRepresentativeAssignmentRevision:
                binding.representativeAssignmentRevision,
              representativeAssignmentRevision:
                currentBinding?.endpointAssignmentRevision,
            },
            overlays:
              currentBinding?.representative.runtimePolicyOverlays.map(
                (overlay) => ({
                  ...overlay,
                  payload: isJsonRecord(overlay.payload)
                    ? overlay.payload
                    : {},
                }),
              ) ?? [],
          });
          if (!availability.available) {
            throw new ChannelUnavailableError(availability.code);
          }
          if (!matrixProviderArrivalFenceMatches({
            arrivalFence,
            representativeBindingId: binding.representativeBindingId,
            representativeAssignmentRevision:
              binding.representativeAssignmentRevision,
            currentBinding,
          })) {
            await markMatrixInboxProcessed(inboxId, tx);
            return {
              eventId,
              status: "ignored",
              reason: arrivalFence
                ? "matrix_provider_arrival_lifecycle_stale"
                : "matrix_provider_arrival_fence_missing",
            };
          }

          if (eventType === "m.room.redaction") {
            const eventContent = event.content || {};
            const redactedEventId = event.redacts?.trim()
              || (typeof eventContent.redacts === "string"
                ? eventContent.redacts.trim()
                : "");
            if (!redactedEventId) {
              await markMatrixInboxProcessed(inboxId, tx);
              return {
                eventId,
                status: "ignored",
                reason: "matrix_redaction_target_missing",
              };
            }
            const target = await tx.message.findFirst({
              where: {
                channelBindingId: binding.id,
                externalMessageId: redactedEventId,
              },
              select: { id: true, senderId: true, senderType: true },
            });
            if (!target) {
              await deferMatrixInboxEvent(
                inboxId,
                "matrix_redaction_target_not_found",
                tx,
              );
              return {
                eventId,
                status: "failed",
                reason: "matrix_redaction_target_not_found",
              };
            }
            if (!isMatrixMessageOwnedBySender(target, sender)) {
              await markMatrixInboxProcessed(inboxId, tx);
              return {
                eventId,
                status: "ignored",
                reason: "matrix_redaction_author_mismatch",
              };
            }
            try {
              await redactConversationMessage(
                {
                  representativeSlug:
                    binding.conversation.representative.slug,
                  conversationId: binding.conversationId,
                  messageId: target.id,
                  reason: "matrix_redaction",
                  matrixGuard: {
                    channelBindingId: binding.id,
                    roomId,
                    audienceMatrixUserId: sender,
                    representativeMatrixUserId,
                  },
                },
                tx,
              );
            } catch (error) {
              if (error instanceof ConversationWorkInFlightControlError) {
                await tx.channelEventInbox.update({
                  where: { id: inboxId },
                  data: {
                    status: "FAILED",
                    attemptCount: { decrement: 1 },
                    processedAt: null,
                    availableAt: new Date(
                      Date.now() + matrixEventRetryDelayMs,
                    ),
                    lastError: "matrix_redaction_delivery_in_flight",
                  },
                });
                return {
                  eventId,
                  status: "failed",
                  reason: "matrix_redaction_delivery_in_flight",
                };
              }
              throw error;
            }
          } else {
            const content = event.content || {};
            const msgtype =
              typeof content.msgtype === "string" ? content.msgtype : "";
            const body =
              typeof content.body === "string" ? content.body.trim() : "";
            const relatesTo = isJsonRecord(content["m.relates_to"])
              ? content["m.relates_to"]
              : null;
            const relationType =
              relatesTo && typeof relatesTo.rel_type === "string"
                ? relatesTo.rel_type
                : null;
            const targetEventId =
              relatesTo && typeof relatesTo.event_id === "string"
                ? relatesTo.event_id.trim()
                : null;
            const identityBindingTokenHash =
              msgtype === "m.text" ? privateCredentialHash : null;

            if (identityBindingTokenHash) {
              try {
                await consumeMatrixIdentityBindingChallenge(
                  {
                    guard: {
                      channelBindingId: binding.id,
                      roomId,
                      audienceMatrixUserId: sender,
                      representativeMatrixUserId,
                    },
                    tokenHash: identityBindingTokenHash,
                    providerSubject: sender,
                    connectionId:
                      binding.connectionId
                      || resolveMatrixApplicationServiceConnectionId(),
                    matrixEventId: eventId,
                  },
                  tx,
                );
              } catch (error) {
                if (
                  error instanceof ChannelUnavailableError
                  || isRetryableMatrixIdentityBindingError(error)
                ) {
                  throw error;
                }
                await markMatrixInboxProcessed(inboxId, tx);
                return {
                  eventId,
                  status: "ignored",
                  reason: "matrix_identity_binding_rejected",
                };
              }
            } else if (!await hasActiveMatrixAudienceConnectionProof(
              {
                audienceIdentityId:
                  binding.conversation.audienceIdentityId,
                providerSubject: sender,
                issuer: matrixHomeserverFromUserId(sender),
                connectionId:
                  binding.connectionId
                  || resolveMatrixApplicationServiceConnectionId(),
              },
              tx,
            )) {
              await markMatrixInboxProcessed(inboxId, tx);
              return {
                eventId,
                status: "ignored",
                reason: "matrix_identity_connection_not_verified",
              };
            } else if (
              relationType === "m.replace"
              && targetEventId
            ) {
              const replacement = isJsonRecord(content["m.new_content"])
                ? content["m.new_content"]
                : null;
              const replacementText =
                replacement && typeof replacement.body === "string"
                  ? replacement.body.trim()
                  : body.replace(/^\*\s*/, "");
              const target = await tx.message.findFirst({
                where: {
                  channelBindingId: binding.id,
                  externalMessageId: targetEventId,
                },
                select: { id: true, senderId: true, senderType: true },
              });
              if (!target) {
                await deferMatrixInboxEvent(
                  inboxId,
                  "matrix_edit_target_not_found",
                  tx,
                );
                return {
                  eventId,
                  status: "failed",
                  reason: "matrix_edit_target_not_found",
                };
              }
              if (
                !replacementText
                || !isMatrixMessageOwnedBySender(target, sender)
              ) {
                await markMatrixInboxProcessed(inboxId, tx);
                return {
                  eventId,
                  status: "ignored",
                  reason: !isMatrixMessageOwnedBySender(target, sender)
                      ? "matrix_edit_author_mismatch"
                      : "matrix_edit_body_missing",
                };
              }
              try {
                await editConversationMessage(
                  {
                    representativeSlug:
                      binding.conversation.representative.slug,
                    conversationId: binding.conversationId,
                    messageId: target.id,
                    text: replacementText,
                    editedBy: sender,
                    matrixGuard: {
                      channelBindingId: binding.id,
                      roomId,
                      audienceMatrixUserId: sender,
                      representativeMatrixUserId,
                    },
                  },
                  tx, allowRefresh,
                );
              } catch (error) {
                throw error;
              }
            } else if (msgtype === "m.text" && body) {
              await acceptConversationInput(
                {
                  representativeSlug:
                    binding.conversation.representative.slug,
                  conversationId: binding.conversationId,
                  text: body,
                  senderId: sender,
                  senderDisplayName: sender,
                  clientMessageId: eventId,
                  channel: "matrix",
                  externalMessageId: eventId,
                  ...(typeof event.origin_server_ts === "number"
                    ? { occurredAt: new Date(event.origin_server_ts) }
                    : {}),
                },
                tx, undefined, allowRefresh,
              );
            } else {
              await markMatrixInboxProcessed(inboxId, tx);
              return {
                eventId,
                status: "ignored",
                reason: "matrix_message_type_unsupported",
              };
            }
          }

          await markMatrixInboxProcessed(inboxId, tx);
          return { eventId, status: "processed" };
        },
      ));
      if (!fenced.executed) {
        await markMatrixInboxProcessed(inboxId);
        results.push({
          eventId,
          status: "ignored",
          reason: "channel_disconnected",
        });
        continue;
      }
      results.push(fenced.value);
    } catch (error) {
      if (
        error instanceof ChannelUnavailableError
        && isTerminalMatrixAvailabilityCode(error.code)
      ) {
        await markMatrixInboxProcessed(inboxId);
        results.push({
          eventId,
          status: "ignored",
          reason: error.code,
        });
        continue;
      }
      if (error instanceof ConversationIngressValidationError && error.message === "skill_selection_unavailable") {
        await markMatrixInboxProcessed(inboxId);
        results.push({ eventId, status: "ignored", reason: error.message });
        continue;
      }
      const nextAttemptCount = attemptCount + 1;
      const deadLetter =
        !isMatrixMemorySafetyControlEvent(eventType, event)
        && nextAttemptCount >= matrixEventMaximumAttempts;
      await prisma.channelEventInbox.update({
        where: { id: inboxId },
        data: {
          status: deadLetter ? "DEAD_LETTER" : "FAILED",
          ...(deadLetter ? { processedAt: new Date() } : {}),
          lastError: error instanceof Error ? error.message : "matrix_event_processing_failed",
          availableAt: new Date(Date.now() + matrixEventRetryDelayMs),
        },
      });
      results.push({
        eventId,
        status: deadLetter ? "ignored" : "failed",
        reason: deadLetter
          ? "matrix_event_attempts_exhausted"
          : error instanceof Error
            ? error.message
            : "matrix_event_processing_failed",
      });
    }
  }

  // Processing order is security-first, but keep the response deterministic
  // in the homeserver's original event order for callers and diagnostics.
  return results.sort(
    (left, right) =>
      (persistedEventOrder.get(left.eventId) ?? Number.MAX_SAFE_INTEGER)
      - (persistedEventOrder.get(right.eventId) ?? Number.MAX_SAFE_INTEGER),
  );
}

export async function getMatrixVirtualUserBinding(matrixUserId: string) {
  const virtualUser = await prisma.matrixVirtualUserBinding.findFirst({
    where: { matrixUserId, enabled: true },
    select: {
      matrixUserId: true,
      kind: true,
      displayName: true,
      avatarUrl: true,
      representativeId: true,
      ownerId: true,
      representative: {
        select: {
          channelBindings: {
            where: {
              kind: RepresentativeChannelKind.MATRIX,
            },
            select: {
              externalUserId: true,
              endpointAssignmentRevision: true,
            },
            take: 1,
          },
        },
      },
    },
  });
  if (!virtualUser) return null;
  const currentAssignment =
    virtualUser.representative?.channelBindings[0];
  const {
    representative: _representative,
    ...binding
  } = virtualUser;
  return {
    ...binding,
    endpointAssignmentRevision:
      currentAssignment?.externalUserId === virtualUser.matrixUserId
        && currentAssignment.endpointAssignmentRevision > 0
        ? currentAssignment.endpointAssignmentRevision
        : null,
  };
}

export async function editConversationMessage(input: {
  representativeSlug: string;
  conversationId: string;
  messageId: string;
  text: string;
  editedBy: string;
  matrixGuard?: MatrixConversationMessageGuard;
  telegramGuard?: {
    connectionId: string;
    chatId: string;
    senderId: string;
    externalMessageId: string;
    updateId: number;
    editedAt: string;
  };
}, existingTransaction?: Prisma.TransactionClient, refreshInOuterTransaction = false) {
  const text = input.text.trim();
  if (!text) throw new Error("Edited message text is required.");
  const telegramGuard = input.telegramGuard
    ? normalizeTelegramMessageEditGuard(input.telegramGuard)
    : null;

  const edit = async (tx: Prisma.TransactionClient, allowRefresh: boolean) => {
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))
    `;
    if (
      input.matrixGuard
      && !await lockAndVerifyMatrixDirectBinding(tx, {
        id: input.matrixGuard.channelBindingId,
        externalConversationId: input.matrixGuard.roomId,
        audienceMatrixUserId: input.matrixGuard.audienceMatrixUserId,
        representativeMatrixUserId:
          input.matrixGuard.representativeMatrixUserId,
      })
    ) {
      throw new ChannelUnavailableError(
        "matrix_private_room_not_verified",
      );
    }
    const message = await tx.message.findFirst({
      where: {
        id: input.messageId,
        conversationId: input.conversationId,
        conversation: { representative: { slug: input.representativeSlug } },
      },
      include: {
        revisions: { orderBy: { version: "desc" }, take: 1 },
        conversation: {
          select: { state: true, representativeId: true },
        },
        channelBinding: {
          select: {
            kind: true,
            connectionId: true,
            externalConversationId: true,
          },
        },
        inputForGenerationRuns: {
          orderBy: { createdAt: "desc" },
          select: { id: true },
        },
      },
    });
    if (!message) throw new Error("Message not found.");
    if (telegramGuard) {
      if (
        message.senderType !== MessageSenderType.AUDIENCE
        || message.senderId !== telegramGuard.senderId
        || message.externalMessageId !== telegramGuard.externalMessageId
        || message.channelBinding?.kind !== RepresentativeChannelKind.TELEGRAM
        || message.channelBinding.connectionId !== telegramGuard.connectionId
        || message.channelBinding.externalConversationId !== telegramGuard.chatId
      ) {
        throw new Error("Telegram message edit scope is invalid.");
      }
      const watermarkClaim = await tx.message.updateMany({
        where: {
          id: message.id,
          conversationId: message.conversationId,
          OR: [
            {
              telegramLastEditAt: null,
              telegramLastEditUpdateId: null,
            },
            {
              telegramLastEditUpdateId: {
                lt: telegramGuard.updateId,
              },
            },
          ],
        },
        data: {
          telegramLastEditAt: telegramGuard.editedAt,
          telegramLastEditUpdateId: telegramGuard.updateId,
        },
      });
      if (watermarkClaim.count !== 1) {
        return {
          revision: message.revisions[0] ?? null,
          action: "update_only" as const,
          providerEditStatus: "superseded" as const,
        };
      }
    }
    const providerMemoryControl = Boolean(input.matrixGuard || telegramGuard);
    if (providerMemoryControl) {
      // Provider edits are privacy controls first and business-message edits
      // second. Fence derived memory before any generation
      // conflict can reject the body mutation. Matrix catches those conflicts
      // in its durable inbox transaction; Telegram does the same in the bot
      // transaction, so this safety mutation still commits.
      await invalidateMemoryExtractionForSourceMessage(tx, {
        messageId: message.id,
        reasonCode: "source_message_edited",
      });
    }
    if (message.redactedAt) throw new Error("Redacted messages cannot be edited.");
    if (message.text?.trim() === text) {
      return {
        revision: message.revisions[0] ?? null,
        action: "update_only" as const,
        ...(telegramGuard
          ? { providerEditStatus: "applied" as const }
          : {}),
      };
    }
    const runReference = message.inputForGenerationRuns[0];
    if (runReference) {
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtext(${runReference.id}))
      `;
    }
    const run = runReference
      ? await tx.generationRun.findUnique({
          where: { id: runReference.id },
          include: { representativeVersion: versionMapping },
        })
      : null;
    if (runReference && !run) {
      throw new Error("Generation run not found.");
    }
    const sourceEvents = run
      ? await tx.outboxEvent.findMany({
          where: {
            aggregateType: "generation_run",
            aggregateId: run.id,
            eventType: generationRequests,
            // A waiting run may already have delivered the approval notice.
            status: { in: run.status === GenerationRunStatus.WAITING_APPROVAL
              ? [...activeGenerationOutboxStatuses, "PROCESSED"] : [...activeGenerationOutboxStatuses] },
          },
          select: { conversationId: true, status: true, attemptCount: true, eventType: true, payload: true },
        })
      : [];
    const humanControlsConversation =
      message.conversation.state === "HUMAN_ACTIVE"
      || message.conversation.state === "NEEDS_HUMAN";
    const action = humanControlsConversation || !run
      ? "update_only"
      : run.status === GenerationRunStatus.WAITING_HUMAN
        ? "update_only"
        : run.status === GenerationRunStatus.FAILED && sourceEvents.length > 0
          ? "cancel_and_requeue"
          : resolveMessageEditAction(generationStateMap[run.status]);
    const replacing = run && (action === "replace_queued_run" || action === "cancel_and_requeue");
    let replacementPin = run?.workspaceSnapshotId ?? null;
    if (replacing && run.representativeVersion?.workspaceVersion) {
      const [source] = sourceEvents;
      if (run.conversationId !== message.conversationId || run.inputMessageId !== message.id ||
          sourceEvents.length !== 1 || !source || source.conversationId !== run.conversationId ||
          !matchesReplacementSource(source, run)) throw new InvalidWorkspacePin();
      replacementPin = await pinForGeneration(tx, {
        representativeId: message.conversation.representativeId,
        versionId: run.representativeVersionId, mapping: run.representativeVersion, original: run,
      });
    }

    let pendingApproval: { id: string; toolExecutionId: string | null } | null = null;
    // The worker takes the same conversation/run locks before acquiring the
    // right to execute. A failed or retried lease is not proof of non-dispatch.
    if (replacing && run) {
      const waiting = run.status === GenerationRunStatus.WAITING_APPROVAL;
      const claimed = run.status === GenerationRunStatus.PROCESSING || run.startedAt || run.attemptCount > 0
        || sourceEvents.some(event => event.status === "PROCESSING" || event.attemptCount > 0);
      if (waiting) {
        const pending = await tx.approvalRequest.findMany({
          where: { generationRunId: run.id, status: "PENDING" }, take: 2,
          select: { id: true, representativeId: true, conversationId: true, toolExecutionId: true, expiresAt: true },
        });
        const approval = pending[0];
        if (pending.length !== 1 || !approval || approval.representativeId !== message.conversation.representativeId
          || approval.conversationId !== message.conversationId || (approval.expiresAt && approval.expiresAt <= new Date())) {
          if (providerMemoryControl) return { revision: message.revisions[0] ?? null,
            action: "update_only" as const, providerEditStatus: "superseded" as const };
          throw new InvalidWorkspacePin();
        }
        pendingApproval = approval;
      }
      const priorDispatch = waiting && (await tx.approvalRequest.findFirst({
        where: { generationRunId: run.id, status: "APPROVED" }, select: { id: true },
      }) || await tx.computeSession.findFirst({
        where: { generationRunId: run.id, toolExecutions: { some: { startedAt: { not: null } } } }, select: { id: true },
      }));
      const alreadyClaimed = priorDispatch || (!waiting && claimed);
      if (alreadyClaimed || !await validQueuedSelection(tx, text, message.conversation.representativeId,
        run.representativeVersionId, replacementPin, allowRefresh)) {
        // Keep provider memory invalidation and edit watermarks committed.
        if (providerMemoryControl) return { revision: message.revisions[0] ?? null,
          action: "update_only" as const, providerEditStatus: "superseded" as const };
        throw new ConversationIngressValidationError(alreadyClaimed ? "generation_already_claimed" : "skill_selection_unavailable", 409);
      }
    }
    const revision = await tx.messageRevision.create({
      data: {
        messageId: message.id,
        version: (message.revisions[0]?.version ?? 0) + 1,
        text,
        editedBy: input.editedBy,
      },
    });

    await tx.message.update({
      where: { id: message.id },
      data: { text, editedAt: new Date(), deliveryStatus: MessageDeliveryStatus.EDITED },
    });
    if (!providerMemoryControl) {
      await invalidateMemoryExtractionForSourceMessage(tx, {
        messageId: message.id,
        reasonCode: "source_message_edited",
      });
    }

    if (replacing) {
      const walletReservation = readGenerationWalletReservation(
        run.runtimePolicySnapshot,
      );
      const replacedAt = new Date();
      await tx.outboxEvent.updateMany({
        where: {
          aggregateType: "generation_run",
          aggregateId: run.id,
          eventType: generationRequests,
          status: { in: [...activeGenerationOutboxStatuses] },
        },
        data: {
          status: "PROCESSED",
          processedAt: replacedAt,
          lastError: null,
        },
      });
      const replacement = await tx.generationRun.create({
        data: {
          conversationId: message.conversationId,
          episodeId: message.episodeId,
          inputMessageId: message.id,
          representativeVersionId: run.representativeVersionId,
          ...(replacementPin ? { workspaceSnapshotId: replacementPin } : {}),
          status: GenerationRunStatus.QUEUED,
          idempotencyKey: `reply:${message.conversationId}:${message.id}:revision:${revision.version}`,
          // A replacement is a new request; its worker pins the selected runtime.
          contextSnapshot: {},
          ...(run.runtimePolicySnapshot !== null
            ? { runtimePolicySnapshot: run.runtimePolicySnapshot }
            : {}),
        },
      });
      const transferredSnapshot = markGenerationWalletTransferred(
        run.runtimePolicySnapshot,
        replacement.id,
      );
      const canceled = await tx.generationRun.updateMany({
        where: {
          id: run.id,
          status: { in: [run.status] },
        },
        data: {
          status: GenerationRunStatus.CANCELED,
          canceledAt: replacedAt,
          ...(transferredSnapshot
            ? { runtimePolicySnapshot: transferredSnapshot }
            : {}),
        },
      });
      if (canceled.count !== 1) {
        throw new Error(
          "Generation changed while its input message was being edited.",
        );
      }
      const stopped = await tx.approvalRequest.updateMany({
        where: {
          generationRunId: run.id,
          status: "PENDING",
          ...(pendingApproval ? {
            id: pendingApproval.id, toolExecutionId: pendingApproval.toolExecutionId,
            representativeId: message.conversation.representativeId, conversationId: message.conversationId,
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
          } : {}),
        },
        data: {
          status: "REJECTED",
          resolvedAt: replacedAt,
          resolvedBy: input.editedBy,
          decisionNote: "The input message was edited and the generation was replaced.",
        },
      });
      if (pendingApproval && stopped.count !== 1) {
        throw new ConversationIngressValidationError("generation_approval_changed", 409);
      }
      if (pendingApproval?.toolExecutionId) {
        const tool = await tx.toolExecution.updateMany({
          where: { id: pendingApproval.toolExecutionId, approvalRequestId: pendingApproval.id,
            status: { in: ["QUEUED", "BLOCKED"] }, startedAt: null,
            session: { generationRunId: run.id, conversationId: message.conversationId,
              representativeId: message.conversation.representativeId } },
          data: { status: "CANCELED", finishedAt: replacedAt },
        });
        if (tool.count !== 1) throw new ConversationIngressValidationError("generation_approval_changed", 409);
      }
      await transferConversationEntitlementByGenerationRunId(
        {
          fromGenerationRunId: run.id,
          toGenerationRunId: replacement.id,
        },
        tx as unknown as ServiceEntitlementClient,
      );
      if (walletReservation) {
        await transferAgentUsageEntitlementReservation(
          {
            usageChargeId: walletReservation.usageChargeId,
            fromGenerationRunId: run.id,
            toGenerationRunId: replacement.id,
            conversationId: message.conversationId,
          },
          tx as unknown as UsageChargeClient,
        );
      }
      await tx.outboxEvent.create({
        data: {
          conversationId: message.conversationId,
          aggregateType: "generation_run",
          aggregateId: replacement.id,
          eventType: generationEvent(replacementPin),
          payload: { runId: replacement.id, conversationId: message.conversationId, messageId: message.id,
            ...(replacementPin ? { workspaceSnapshotId: replacementPin } : {}) },
          idempotencyKey: `generation.requested:${replacement.id}`,
        },
      });
      await tx.message.update({
        where: { id: message.id },
        data: {
          deliveryStatus: MessageDeliveryStatus.QUEUED,
          failureCode: null,
          failureReason: null,
        },
      });
      await tx.conversation.update({
        where: { id: message.conversationId },
        data: {
          state: "AI_QUEUED",
          lastMessageAt: replacedAt,
        },
      });
      if (message.episodeId) {
        await tx.conversationEpisode.updateMany({
          where: { id: message.episodeId },
          data: { status: ConversationEpisodeStatus.ACTIVE },
        });
      }
    }

    return {
      revision,
      action,
      ...(telegramGuard
        ? { providerEditStatus: "applied" as const }
        : {}),
    };
  };
  return existingTransaction
    ? edit(existingTransaction, refreshInOuterTransaction)
    : withSkillSelectionRefresh(refresh => runConversationWriteTransaction(tx => edit(tx, refresh)));
}

function normalizeTelegramMessageEditGuard(input: {
  connectionId: string;
  chatId: string;
  senderId: string;
  externalMessageId: string;
  updateId: number;
  editedAt: string;
}) {
  const connectionId = input.connectionId.trim();
  const chatId = input.chatId.trim();
  const senderId = input.senderId.trim();
  const externalMessageId = input.externalMessageId.trim();
  const editedAt = new Date(input.editedAt);
  if (
    !connectionId
    || !chatId
    || !senderId
    || !externalMessageId
    || !Number.isSafeInteger(input.updateId)
    || input.updateId < 0
    || !Number.isFinite(editedAt.getTime())
  ) {
    throw new Error("Telegram message edit guard is invalid.");
  }
  return {
    connectionId,
    chatId,
    senderId,
    externalMessageId,
    updateId: BigInt(input.updateId),
    editedAt,
  };
}

export async function redactConversationMessage(input: {
  representativeSlug: string;
  conversationId: string;
  messageId: string;
  reason?: string;
  matrixGuard?: MatrixConversationMessageGuard;
}, existingTransaction?: Prisma.TransactionClient) {
  const redactedAt = new Date();
  const redact = async (tx: Prisma.TransactionClient) => {
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))
    `;
    if (
      input.matrixGuard
      && !await lockAndVerifyMatrixDirectBinding(tx, {
        id: input.matrixGuard.channelBindingId,
        externalConversationId: input.matrixGuard.roomId,
        audienceMatrixUserId: input.matrixGuard.audienceMatrixUserId,
        representativeMatrixUserId:
          input.matrixGuard.representativeMatrixUserId,
      })
    ) {
      throw new ChannelUnavailableError(
        "matrix_private_room_not_verified",
      );
    }
    const message = await tx.message.findFirst({
      where: {
        id: input.messageId,
        conversationId: input.conversationId,
        conversation: { representative: { slug: input.representativeSlug } },
      },
      select: {
        id: true,
        conversationId: true,
        inputForGenerationRuns: {
          orderBy: { createdAt: "asc" },
          select: { id: true },
        },
      },
    });
    if (!message) throw new Error("Message not found.");

    const providerMemoryControl = Boolean(input.matrixGuard);
    if (providerMemoryControl) {
      // A provider redaction must stop Recall even when active generation
      // or an in-flight delivery prevents the rest of the conversation
      // mutation. The Matrix inbox catches those conflicts inside this same
      // transaction, allowing the memory fence to commit independently of
      // the business control outcome.
      await invalidateMemoryExtractionForSourceMessage(tx, {
        messageId: message.id,
        reasonCode: "source_message_redacted",
        occurredAt: redactedAt,
      });
    }

    let canceledRunCount = 0;
    const canceledEpisodeIds = new Set<string>();
    const releasedWalletReservations = new Set<string>();
    const runIds = message.inputForGenerationRuns
      .map((run) => run.id)
      .sort();
    for (const runId of runIds) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${runId}))`;
      const run = await tx.generationRun.findUnique({
        where: { id: runId },
        select: {
          id: true,
          status: true,
          episodeId: true,
          outputMessageId: true,
          outputMessage: {
            select: {
              id: true,
              deliveryStatus: true,
            },
          },
          runtimePolicySnapshot: true,
        },
      });
      if (!run) continue;
      const activeOutbox = await tx.outboxEvent.findFirst({
        where: {
          aggregateType: "generation_run",
          aggregateId: run.id,
          eventType: generationRequests,
          status: { in: [...activeGenerationOutboxStatuses] },
        },
        select: {
          id: true,
          status: true,
          availableAt: true,
          attemptCount: true,
        },
      });
      if (run.status === GenerationRunStatus.COMPLETED) {
        const outputDeliveryInterruptible = Boolean(
          run.outputMessage
          && (
            run.outputMessage.deliveryStatus
              === MessageDeliveryStatus.PROCESSING
            || run.outputMessage.deliveryStatus
              === MessageDeliveryStatus.QUEUED
            || run.outputMessage.deliveryStatus
              === MessageDeliveryStatus.FAILED
          ),
        );
        if (
          !run.outputMessage
          || !outputDeliveryInterruptible
        ) {
          continue;
        }
        if (
          run.outputMessage.deliveryStatus === MessageDeliveryStatus.PROCESSING
          && activeOutbox?.status === "PROCESSING"
          && activeOutbox.availableAt > redactedAt
        ) {
          throw new ConversationWorkInFlightControlError();
        }
        await tx.outboxEvent.updateMany({
          where: {
            aggregateType: "generation_run",
            aggregateId: run.id,
            eventType: generationRequests,
            status: { in: [...activeGenerationOutboxStatuses] },
          },
          data: {
            status: "PROCESSED",
            processedAt: redactedAt,
            lastError: "input_message_redacted_before_delivery",
          },
        });
        await tx.message.updateMany({
          where: {
            id: run.outputMessage.id,
            deliveryStatus: {
              in: [
                MessageDeliveryStatus.PROCESSING,
                MessageDeliveryStatus.QUEUED,
                MessageDeliveryStatus.FAILED,
              ],
            },
          },
          data: {
            deliveryStatus: MessageDeliveryStatus.CANCELED,
            failureCode: "input_message_redacted_before_delivery",
            failureReason:
              "AI delivery was canceled because its input message was redacted.",
          },
        });
        continue;
      }
      const interruptible = cancellableGenerationStatuses.includes(run.status)
        || (
          run.status === GenerationRunStatus.FAILED
          && Boolean(activeOutbox)
        );
      if (!interruptible) continue;

      const walletReservation = readGenerationWalletReservation(
        run.runtimePolicySnapshot,
      );
      const releasedSnapshot = walletReservation
        ? markGenerationWalletReleased(
            run.runtimePolicySnapshot,
            redactedAt,
          )
        : null;
      const canceled = await tx.generationRun.updateMany({
        where: {
          id: run.id,
          status: {
            in: run.status === GenerationRunStatus.FAILED
              ? [GenerationRunStatus.FAILED]
              : cancellableGenerationStatuses,
          },
        },
        data: {
          status: GenerationRunStatus.CANCELED,
          errorCode: "input_message_redacted",
          errorMessage: "Generation canceled because its input message was redacted.",
          canceledAt: redactedAt,
          ...(releasedSnapshot
            ? { runtimePolicySnapshot: releasedSnapshot }
            : {}),
        },
      });
      if (canceled.count !== 1) continue;
      await releaseConversationEntitlementByGenerationRunId(
        {
          generationRunId: run.id,
          reason: "input_message_redacted",
        },
        tx as unknown as ServiceEntitlementClient,
      );
      if (
        walletReservation
        && !releasedWalletReservations.has(walletReservation.usageChargeId)
      ) {
        await releaseConversationWalletUsage(
          {
            usageChargeId: walletReservation.usageChargeId,
            expectedGenerationRunId: run.id,
            reason: "input_message_redacted",
            idempotencyKey:
              `message:${message.id}:redaction:${walletReservation.usageChargeId}:release`,
          },
          tx as unknown as UsageChargeClient,
        );
        releasedWalletReservations.add(walletReservation.usageChargeId);
      }
      canceledRunCount += 1;
      if (run.episodeId) canceledEpisodeIds.add(run.episodeId);

      await tx.outboxEvent.updateMany({
        where: {
          aggregateType: "generation_run",
          aggregateId: run.id,
          status: { in: ["PENDING", "PROCESSING", "FAILED"] },
        },
        data: {
          status: "PROCESSED",
          processedAt: redactedAt,
          lastError: null,
        },
      });
      await tx.approvalRequest.updateMany({
        where: {
          generationRunId: run.id,
          status: "PENDING",
        },
        data: {
          status: "REJECTED",
          resolvedAt: redactedAt,
          resolvedBy: "system",
          decisionNote: "Input message was redacted.",
        },
      });
    }

    const redacted = await tx.message.update({
      where: { id: message.id },
      data: {
        deliveryStatus: MessageDeliveryStatus.REDACTED,
        redactedAt,
        redactionReason: input.reason?.trim() || null,
        retentionExpiresAt: buildRedactionPurgeAt(redactedAt),
      },
    });
    if (!providerMemoryControl) {
      await invalidateMemoryExtractionForSourceMessage(tx, {
        messageId: message.id,
        reasonCode: "source_message_redacted",
        occurredAt: redactedAt,
      });
    }
    if (canceledRunCount > 0) {
      await tx.conversation.updateMany({
        where: {
          id: message.conversationId,
          state: { in: ["AI_QUEUED", "PROCESSING", "WAITING_APPROVAL"] },
        },
        data: { state: "WAITING_USER" },
      });
      if (canceledEpisodeIds.size) {
        await tx.conversationEpisode.updateMany({
          where: {
            id: { in: [...canceledEpisodeIds] },
            conversationId: message.conversationId,
            status: {
              in: [
                ConversationEpisodeStatus.ACTIVE,
                ConversationEpisodeStatus.WAITING_APPROVAL,
              ],
            },
          },
          data: { status: ConversationEpisodeStatus.WAITING_USER },
        });
      }
    }
    return redacted;
  };
  return existingTransaction
    ? redact(existingTransaction)
    : runConversationWriteTransaction(redact);
}

export async function markConversationRead(input: {
  representativeSlug: string;
  conversationId: string;
  operatorId: string;
  readCursor?: string;
}) {
  return prisma.$transaction(async tx => {
    const now = input.readCursor ? new Date(input.readCursor) : new Date();
    const updated = await tx.conversation.updateMany({
      where: { id: input.conversationId, representative: { slug: input.representativeSlug },
        ...(input.readCursor ? { lastMessageAt: now } : {}) },
      data: { unreadCount: 0 },
    });
    if (!updated.count) {
      if (input.readCursor) return { readAt: null };
      throw new Error("Conversation not found.");
    }
    await tx.conversationReadState.upsert({
      where: {
        conversationId_operatorId: {
          conversationId: input.conversationId,
          operatorId: input.operatorId,
        },
      },
      create: {
        conversationId: input.conversationId,
        operatorId: input.operatorId,
        lastReadAt: now,
      },
      update: { lastReadAt: now },
    });
    return { readAt: now.toISOString() };
  });
}

export async function findConversationsContainingMessage(representativeSlug: string, ownerId: string, query: string) {
  const contains = { contains: query, mode: "insensitive" } as const;
  const rows = await prisma.conversation.findMany({
    where: {
      representative: { slug: representativeSlug, ownerId },
      OR: [
        { ...legacyConversation, turns: { some: { messageText: contains } } },
        { messages: { some: {
          redactedAt: null,
          AND: [ownerMessageFilter()],
          OR: [
            { text: contains },
            {
              senderType: "REPRESENTATIVE",
              deliveryStatus: { in: ["SENT", "EDITED"] },
              failureCode: null,
              inboxFeedback: { some: { kind: "correction", after: contains } },
            },
          ],
        } } },
      ],
    },
    select: { id: true },
  });
  return rows.map(row => row.id);
}

// Avoid assembling every contact and thread preview on unchanged polling requests.
export async function inboxListRevision(slug: string, ownerId: string) {
  const where = { representative: { slug, ownerId } };
  const args = { where, _count: true, _max: { updatedAt: true } } as const;
  const stamps = await Promise.all([
    prisma.conversation.aggregate(args),
    prisma.handoffRequest.aggregate(args),
    prisma.lead.aggregate(args),
  ]);
  return '"' + stamps.map(s => s._count + "-" + (s._max.updatedAt?.getTime() ?? 0)).join(".") + '"';
}

export async function completeInboxHandoff(slug: string, conversationId: string, id: string, operatorId: string) {
  return runConversationWriteTransaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${conversationId}))`;
    const item = await tx.handoffRequest.findFirst({
      where: { id, conversationId, representative: { slug, ownerId: operatorId } },
      select: { status: true, inboxCompleted: true, createdAt: true, conversation: { select: { assignedOperatorId: true } } },
    });
    if (item?.inboxCompleted) return;
    if (!item || item.conversation?.assignedOperatorId !== operatorId ||
        (item.status !== HandoffStatus.ACCEPTED && item.inboxCompleted !== false)) {
      throw new InboxActionError("请先接管此事项所在的会话，再标记已处理。");
    }
    await requireDeliveredInboxReply(tx, conversationId, operatorId, item.createdAt);
    await tx.handoffRequest.update({ where: { id }, data: { inboxCompleted: true, inboxCompletedAt:new Date() } });
  });
}

export async function addConversationInternalNote(input: {
  representativeSlug: string;
  conversationId: string;
  authorId: string;
  authorName: string;
  text: string;
}) {
  const text = input.text.trim();
  if (!text) throw new Error("Internal note text is required.");
  const conversation = await prisma.conversation.findFirst({
    where: { id: input.conversationId, representative: { slug: input.representativeSlug } },
    include: { episodes: { orderBy: { sequence: "desc" }, take: 1 } },
  });
  if (!conversation) throw new Error("Conversation not found.");
  return prisma.conversationInternalNote.create({
    data: {
      conversationId: conversation.id,
      ...(conversation.episodes[0] ? { episodeId: conversation.episodes[0].id } : {}),
      authorId: input.authorId,
      authorName: input.authorName,
      text,
    },
  });
}

export async function writeInboxOutbound(
  tx: Prisma.TransactionClient,
  conversation: { id: string; sourceChannel: string | null; channelBindings: Prisma.ConversationChannelBindingGetPayload<{include:{representativeBinding:{select:{endpointLifecycleRevision:true}}}}>[] },
  episodeId: string, input: { operatorId: string; operatorName: string; text: string; clientMessageId?: string | undefined; notice?: boolean }, now: Date,
) {
    const channelBinding = conversation.channelBindings.find(
      (binding) => binding.kind === mapChannelKind(normalizeChannel(conversation.sourceChannel)),
    ) || conversation.channelBindings[0];
    if (!channelBinding && normalizeChannel(conversation.sourceChannel) !== 'web') throw new Error('当前渠道未连接。');
    const message = await tx.message.create({
      data: {
        conversationId: conversation.id,
        episodeId,
        ...(channelBinding ? { channelBindingId: channelBinding.id } : {}),
        senderType: input.notice && normalizeChannel(conversation.sourceChannel) === 'web' ? MessageSenderType.SYSTEM : MessageSenderType.OPERATOR,
        senderId: input.operatorId,
        senderDisplayName: input.operatorName,
        contentType: MessageContentType.TEXT,
        text: input.text,
        ...(input.clientMessageId ? { clientMessageId: input.clientMessageId } : {}),
        ...(
          channelBinding?.kind !== RepresentativeChannelKind.WEB
          && channelBinding?.representativeBinding
          && channelBinding.representativeBinding.endpointLifecycleRevision > 0
            ? {
                channelLifecycleRevision:
                  channelBinding.representativeBinding.endpointLifecycleRevision,
              }
            : {}
        ),
        deliveryStatus:
          (!channelBinding || channelBinding.kind === RepresentativeChannelKind.WEB)
            ? MessageDeliveryStatus.SENT
            : MessageDeliveryStatus.QUEUED,
        retentionExpiresAt: buildMessageRetentionExpiry(now),
        createdAt: now,
      },
    });
    if (channelBinding && channelBinding.kind !== RepresentativeChannelKind.WEB) {
      await tx.outboxEvent.create({
        data: {
          conversationId: conversation.id,
          aggregateType: "operator_message",
          aggregateId: message.id,
          eventType: "operator.message.requested",
          ...(channelBinding.transport
            ? { transport: channelBinding.transport }
            : {}),
          ...(channelBinding.sourceProvider
            ? { sourceProvider: channelBinding.sourceProvider }
            : {}),
          ...(channelBinding.connectionId
            ? { connectionId: channelBinding.connectionId }
            : {}),
          payload: {
            messageId: message.id,
            conversationId: conversation.id,
            channel: channelBinding.kind.toLowerCase(),
          },
          idempotencyKey: `operator.message.requested:${message.id}`,
        },
      });
    }
    return message;
}

export async function sendOperatorConversationMessage(input: {
  representativeSlug: string;
  conversationId: string;
  operatorId: string;
  operatorName: string;
  text: string;
  clientMessageId?: string;
}) {
  const text = input.text.trim();
  if (!text) throw new Error("Reply text is required.");

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))`;
    const conversation = await tx.conversation.findFirst({
      where: { id: input.conversationId, representative: { slug: input.representativeSlug } },
      include: {
        episodes: { orderBy: { sequence: "desc" }, take: 1 },
        assignments: {
          where: { status: ConversationAssignmentStatus.ACTIVE },
          orderBy: { assignedAt: "desc" },
          take: 1,
        },
        channelBindings: {
          include: {
            representativeBinding: {
              select: {
                endpointLifecycleRevision: true,
              },
            },
          },
        },
      },
    });
    if (!conversation) throw new Error("Conversation not found.");
    if (input.clientMessageId) {
      const previous = await tx.message.findUnique({
        where: { conversationId_clientMessageId: { conversationId: conversation.id, clientMessageId: input.clientMessageId } },
      });
      if (previous) {
        if (previous.senderId === input.operatorId && previous.senderType === MessageSenderType.OPERATOR && previous.text === text) return previous;
        throw new Error("Reply identifier already in use.");
      }
    }
    const assignment = conversation.assignments[0];
    if (!assignment || assignment.operatorId !== input.operatorId) {
      throw new Error("Take over this conversation before replying.");
    }
    const episode = conversation.episodes[0];
    if (!episode) throw new Error("Conversation has no active episode.");

    const now = new Date();
    // Older clients can omit the id. Keep manual sends distinguishable from
    // decision replies and feedback notices, which have no client message id.
    const message = await writeInboxOutbound(tx, conversation, episode.id, {
      ...input, text, clientMessageId: input.clientMessageId || randomUUID(),
    }, now);
    await tx.conversation.update({
      where: { id: conversation.id },
      data: { state: "HUMAN_ACTIVE", lastMessageAt: now },
    });
    return message;
  });
}

export async function setConversationResolution(input: {
  expectedHandoffId?: string | null;
  representativeSlug: string;
  conversationId: string;
  operatorId: string;
  resolved: boolean;
  reason?: string;
}) {
  return runConversationWriteTransaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))`;
    const conversation = await tx.conversation.findFirst({
      where: { id: input.conversationId, representative: { slug: input.representativeSlug } },
      include: { episodes: { orderBy: { sequence: "desc" }, take: 1 }, handoffRequests: currentDirectHandoff },
    });
    if (!conversation) throw new Error("Conversation not found.");
    checkOperatorHandoffTarget(input.expectedHandoffId, conversation.handoffRequests?.[0]);
    const episode = conversation.episodes[0];
    if (!episode) throw new Error("Conversation has no active episode.");
    const targetState: ConversationEpisodeState = input.resolved ? "resolved" : "active";
    const direct = conversation.handoffRequests?.[0];
    if (direct && (direct.episodeId !== episode.id || !input.resolved || direct.status === HandoffStatus.ACCEPTED
        || conversation.assignedOperatorId || conversation.state !== "NEEDS_HUMAN" || episode.status !== "NEEDS_HUMAN")) {
      throw new InboxActionError("人工接待状态已变化，请先处理当前人工申请或将会话交还给代表。");
    }
    assertConversationEpisodeTransition(episodeStateMap[episode.status], targetState);
    const now = new Date();

    if (direct) {
      await resolveHandoffRequestInTransaction({
        handoffRequestId: direct.id, status: HandoffStatus.CLOSED, reason: "operator_resolved",
      }, tx);
      await cancelAudienceHandoffWorkflowsInTransaction(tx, {
        handoffId: direct.id, resolvedAt: now, outcome: "operator_resolved",
      });
    }
    if (input.resolved) await closeV2Episode(tx, conversation.id, episode.id);
    await tx.conversationEpisode.update({
      where: { id: episode.id },
      data: input.resolved
        ? {
            status: ConversationEpisodeStatus.RESOLVED,
            endedAt: now,
            resolutionReason: input.reason?.trim() || "operator_resolved",
          }
        : {
            status: ConversationEpisodeStatus.ACTIVE,
            endedAt: null,
            resolutionReason: null,
          },
    });
    await tx.conversation.update({
      where: { id: conversation.id },
      data: { state: input.resolved ? "RESOLVED" : "ACTIVE" },
    });
    await tx.conversationStateTransition.create({
      data: {
        conversationId: conversation.id,
        fromState: conversation.state,
        toState: input.resolved ? "RESOLVED" : "ACTIVE",
        reason: input.reason?.trim() || (input.resolved ? "operator_resolved" : "operator_reopened"),
        actorType: "operator",
        actorId: input.operatorId,
      },
    });
    return { resolved: input.resolved };
  });
}

export async function ensureConversationLeadAndHandoff(input: {
  conversationId: string;
  reason: string;
  summary: string;
  kind?: string;
  priority?: number;
  source?: string;
  requestHandoff?: boolean;
}) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))`;
    return ensureConversationLeadAndHandoffInTransaction(tx, input);
  });
}

export async function setConversationCollectorState(input: {
  conversationId: string;
  collectorState: Prisma.InputJsonValue;
}) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))`;
    const conversation = await tx.conversation.findUnique({
      where: { id: input.conversationId },
      select: { state: true },
    });
    if (!conversation) throw new Error("Conversation not found.");
    if (conversation.state === "HUMAN_ACTIVE" || conversation.state === "NEEDS_HUMAN") {
      throw new ConversationAiDeliveryControlError();
    }
    return tx.conversation.update({
      where: { id: input.conversationId },
      data: { collectorState: input.collectorState, state: "COLLECTING" },
    });
  });
}

export async function clearConversationCollectorState(input: {
  conversationId: string;
}) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))`;
    const conversation = await tx.conversation.findUnique({
      where: { id: input.conversationId },
      select: { state: true },
    });
    if (!conversation) throw new Error("Conversation not found.");
    return tx.conversation.update({
      where: { id: input.conversationId },
      data: {
        collectorState: Prisma.JsonNull,
        ...(
          conversation.state === "HUMAN_ACTIVE" || conversation.state === "NEEDS_HUMAN"
            ? {}
            : { state: "ACTIVE" }
        ),
      },
    });
  });
}

export async function ensureConversationLeadAndHandoffInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    conversationId: string;
    reason: string;
    summary: string;
    kind?: string;
    priority?: number;
    source?: string;
    requestHandoff?: boolean;
  },
) {
  const conversation = await tx.conversation.findUnique({
      where: { id: input.conversationId },
      include: { contact: true, episodes: { orderBy: { sequence: "desc" }, take: 1 } },
    });
    if (!conversation) throw new Error("Conversation not found.");
    const episode = conversation.episodes[0];
    if (
      conversation.state === "HUMAN_ACTIVE"
      || episode?.status === ConversationEpisodeStatus.HUMAN_ACTIVE
    ) {
      return {
        handoff: null,
        lead: null,
        skipped: "human_active" as const,
        handoffOutcome: "human_active" as const,
      };
    }
    const priority = Math.max(0, Math.min(100, Math.round(input.priority || 50)));
    const shouldRequestHandoff = input.requestHandoff !== false;
    const handoffResult = shouldRequestHandoff
      ? await createOrReuseHandoffRequestInTransaction({
          representativeId: conversation.representativeId,
          contactId: conversation.contactId,
          conversationId: conversation.id,
          ...(episode ? { episodeId: episode.id } : {}),
          reason: input.reason,
          summary: input.summary,
          recommendedPriority: priority,
          recommendedOwnerAction:
            "Review the conversation and take over when appropriate.",
        }, tx)
      : null;
    const handoff = handoffResult?.request ?? null;

    const workbench = conversation.representativeId.startsWith("onboarding-");
    const existingLead = workbench ? null : await tx.lead.findFirst({
      where: {
        evidenceMessageId:null,
        conversationId: conversation.id,
        status: { notIn: [LeadStatus.WON, LeadStatus.LOST, LeadStatus.ARCHIVED] },
      },
      orderBy: { updatedAt: "desc" },
    });
    const title = `${conversation.contact.displayName || conversation.contact.username || "New contact"} · ${input.kind || "inquiry"}`;
    const lead = workbench ? null : existingLead
      ? await tx.lead.update({
          where: { id: existingLead.id },
          data: {
            ...(handoff ? { handoffRequestId: handoff.id } : {}),
            ...(episode ? { episodeId: episode.id } : {}),
            kind: input.kind || existingLead.kind,
            title,
            summary: input.summary,
            priority,
            status: LeadStatus.QUALIFIED,
            source: input.source || existingLead.source,
          },
        })
      : await tx.lead.create({
          data: {
            representativeId: conversation.representativeId,
            contactId: conversation.contactId,
            conversationId: conversation.id,
            ...(episode ? { episodeId: episode.id } : {}),
            ...(handoff ? { handoffRequestId: handoff.id } : {}),
            kind: input.kind || "general",
            title,
            summary: input.summary,
            priority,
            status: LeadStatus.QUALIFIED,
            source: input.source || conversation.sourceChannel || "conversation",
          },
        });

    if (handoff && episode) {
      await tx.conversationEpisode.update({
        where: { id: episode.id },
        data: { status: ConversationEpisodeStatus.NEEDS_HUMAN },
      });
    }
    if (handoff) {
      await tx.conversation.update({
        where: { id: conversation.id },
        data: { state: "NEEDS_HUMAN" },
      });
    }
    await tx.contact.update({
      where: { id: conversation.contactId },
      data: { stage: "QUALIFIED" },
    });
    return {
      handoff,
      lead,
      handoffOutcome: handoffResult?.outcome,
      ...(shouldRequestHandoff && !handoff
        ? { skipped: handoffResult?.outcome ?? "handoff_unavailable" }
        : {}),
    };
}

export async function assignConversationOperator(input: {
  expectedHandoffId?: string | null;
  representativeSlug: string;
  conversationId: string;
  operatorId: string;
  operatorName: string;
}) {
  return runConversationWriteTransaction(async (tx) => {
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))
    `;
    const conversation = await tx.conversation.findFirst({
      where: { id: input.conversationId, representative: { slug: input.representativeSlug } },
      include: { episodes: { orderBy: { sequence: "desc" }, take: 1 }, handoffRequests: currentDirectHandoff },
    });
    if (!conversation) throw new Error("Conversation not found.");
    checkOperatorHandoffTarget(input.expectedHandoffId, conversation.handoffRequests?.[0]);
    const episode = conversation.episodes[0];
    if (!episode) throw new Error("Conversation has no active episode.");
    // The conversation lock serializes retries from separate workbench tabs.
    // Return the existing receipt before accepting any additional entitlement.
    if (conversation.state === "HUMAN_ACTIVE" && episode.status === "HUMAN_ACTIVE"
        && conversation.assignedOperatorId === input.operatorId) {
      const active = await tx.conversationAssignment.findFirst({
        where: {
          conversationId: conversation.id,
          episodeId: episode.id,
          operatorId: input.operatorId,
          status: ConversationAssignmentStatus.ACTIVE,
        },
      });
      if (active) return active;
    }
    assertConversationEpisodeTransition(episodeStateMap[episode.status], "human_active");
    const accepted = await acceptConversationHandoffInTransaction({
      conversationId: conversation.id,
      representativeId: conversation.representativeId,
    }, tx);
    if (accepted?.reason === "web_direct" && (accepted.id !== input.expectedHandoffId
        || accepted.episodeId !== episode.id || episode.status !== "NEEDS_HUMAN")) {
      throw new InboxActionError("人工申请与当前会话不匹配，请刷新后重试。");
    }

    const runRows = await tx.generationRun.findMany({
      where: {
        conversationId: conversation.id,
        OR: [
          {
            status: {
              in: [
                ...cancellableGenerationStatuses,
                GenerationRunStatus.FAILED,
              ],
            },
          },
          {
            status: GenerationRunStatus.COMPLETED,
            outputMessage: {
              is: {
                deliveryStatus: {
                  in: [
                    MessageDeliveryStatus.PROCESSING,
                    MessageDeliveryStatus.QUEUED,
                    MessageDeliveryStatus.FAILED,
                  ],
                },
              },
            },
          },
        ],
      },
      select: {
        id: true,
        status: true,
        contextSnapshot: true,
        outputMessage: {
          select: { deliveryStatus: true },
        },
      },
      orderBy: { id: "asc" },
    });
    // Taking over new replies does not cancel an existing technical operation.
    const continuing = runRows.filter(run => v2Binding(run.contextSnapshot)).map(run => run.id);
    const runIds = runRows.filter(run => !v2Binding(run.contextSnapshot)).map(run => run.id).sort();
    for (const runId of runIds) {
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(hashtext(${runId}))
      `;
    }
    const activeOutboxes = runIds.length
      ? await tx.outboxEvent.findMany({
          where: {
            aggregateType: "generation_run",
            aggregateId: { in: runIds },
            eventType: generationRequests,
            status: { in: [...activeGenerationOutboxStatuses] },
          },
          select: {
            aggregateId: true,
            status: true,
            availableAt: true,
          },
        })
      : [];
    const takeoverAt = new Date();
    const inFlightRunIds = new Set(
      activeOutboxes
        .filter((event) =>
          event.status === "PROCESSING"
          && event.availableAt > takeoverAt
        )
        .map((event) => event.aggregateId),
    );
    if (
      runRows.some((run) =>
        inFlightRunIds.has(run.id)
        && (
          (
            run.status === GenerationRunStatus.COMPLETED
            && run.outputMessage?.deliveryStatus
              === MessageDeliveryStatus.PROCESSING
          )
        )
      )
    ) {
      throw new ConversationWorkInFlightControlError();
    }
    const runIdsWithActiveOutbox = new Set(
      activeOutboxes.map((event) => event.aggregateId),
    );
    for (const runId of runIds) {
      const run = await tx.generationRun.findUnique({
        where: { id: runId },
      });
      if (!run) continue;
      const interruptible = cancellableGenerationStatuses.includes(run.status)
        || (
          run.status === GenerationRunStatus.FAILED
          && runIdsWithActiveOutbox.has(run.id)
        )
        || (
          run.status === GenerationRunStatus.COMPLETED
          && runIdsWithActiveOutbox.has(run.id)
        );
      if (!interruptible) continue;
      await tx.outboxEvent.updateMany({
        where: {
          aggregateType: "generation_run",
          aggregateId: run.id,
          eventType: generationRequests,
          status: { in: [...activeGenerationOutboxStatuses] },
        },
        data: {
          status: "PROCESSED",
          processedAt: takeoverAt,
          lastError: null,
        },
      });
      if (run.status === GenerationRunStatus.COMPLETED) {
        if (run.outputMessageId) {
          const canceled = await tx.message.updateMany({
            where: {
              id: run.outputMessageId,
              deliveryStatus: {
                in: [
                  MessageDeliveryStatus.PROCESSING,
                  MessageDeliveryStatus.QUEUED,
                  MessageDeliveryStatus.FAILED,
                ],
              },
            },
            data: {
              deliveryStatus: MessageDeliveryStatus.CANCELED,
              failureCode: "operator_takeover_before_delivery",
              failureReason:
                "AI delivery was canceled because a human operator took control.",
            },
          });
          // External transports may already hold a provider receipt. Web visibility is transactional.
          if (conversation.sourceChannel?.toLowerCase() === "web"
            && hasPendingGenerationDeliveryBilling(run.contextSnapshot) && canceled.count) {
            await releasePendingGenerationDeliveryBillingInTransaction(tx, {
              generationRunId: run.id, releasedAt: takeoverAt,
              reason: "operator_takeover_before_delivery", canceled: true,
            });
          }
        }
        continue;
      }
      if (run.status !== GenerationRunStatus.WAITING_HUMAN) {
        await releaseConversationEntitlementByGenerationRunId(
          {
            generationRunId: run.id,
            reason: "generation_deferred_for_human",
          },
          tx as unknown as ServiceEntitlementClient,
        );
      }
      const walletReservation = readGenerationWalletReservation(
        run.runtimePolicySnapshot,
      );
      let releasedSnapshot: Prisma.InputJsonObject | null = null;
      if (
        walletReservation
        && run.status !== GenerationRunStatus.WAITING_HUMAN
      ) {
        await releaseConversationWalletUsage(
          {
            usageChargeId: walletReservation.usageChargeId,
            expectedGenerationRunId: run.id,
            reason: "generation_deferred_to_human",
            idempotencyKey: `generation:${run.id}:release`,
          },
          tx as unknown as UsageChargeClient,
        );
        releasedSnapshot = markGenerationWalletReleased(
          run.runtimePolicySnapshot,
          takeoverAt,
        );
      }
      const paused = await tx.generationRun.updateMany({
        where: {
          id: run.id,
          status: { in: [run.status] },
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
      if (paused.count !== 1) {
        throw new Error(
          "Generation changed while the operator was taking control.",
        );
      }
      await tx.approvalRequest.updateMany({
        where: {
          generationRunId: run.id,
          status: "PENDING",
        },
        data: {
          status: "REJECTED",
          resolvedAt: takeoverAt,
          resolvedBy: input.operatorId,
          decisionNote: "A human operator took control of the conversation.",
        },
      });
      await tx.message.update({
        where: { id: run.inputMessageId },
        data: {
          deliveryStatus: MessageDeliveryStatus.SENT,
          failureCode: null,
          failureReason: null,
        },
      });
    }
    await tx.approvalRequest.updateMany({
      where: {
        conversationId: conversation.id,
        status: "PENDING",
        ...(continuing.length ? { OR: [{ generationRunId: null }, { generationRunId: { notIn: continuing } }] } : {}),
      },
      data: {
        status: "REJECTED",
        resolvedAt: takeoverAt,
        resolvedBy: input.operatorId,
        decisionNote: "A human operator took control of the conversation.",
      },
    });

    await tx.conversationAssignment.updateMany({
      where: { conversationId: conversation.id, status: ConversationAssignmentStatus.ACTIVE },
      data: {
        status: ConversationAssignmentStatus.TRANSFERRED,
        releasedAt: takeoverAt,
        releaseReason: "operator_reassigned",
      },
    });
    const assignment = await tx.conversationAssignment.create({
      data: {
        conversationId: conversation.id,
        episodeId: episode.id,
        operatorId: input.operatorId,
        operatorName: input.operatorName,
      },
    });
    await tx.conversationEpisode.update({
      where: { id: episode.id },
      data: { status: ConversationEpisodeStatus.HUMAN_ACTIVE },
    });
    await tx.conversation.update({
      where: { id: conversation.id },
      data: { state: "HUMAN_ACTIVE", assignedOperatorId: input.operatorId },
    });
    await tx.lead.updateMany({
      where: {
        conversationId: conversation.id,
        status: { notIn: [LeadStatus.WON, LeadStatus.LOST, LeadStatus.ARCHIVED] },
      },
      data: {
        status: LeadStatus.FOLLOWING_UP,
        assignedOperatorId: input.operatorId,
        assignedOperatorName: input.operatorName,
      },
    });
    await tx.message.create({
      data: {
        conversationId: conversation.id,
        episodeId: episode.id,
        senderType: MessageSenderType.SYSTEM,
        contentType: MessageContentType.SYSTEM,
        text: `Human operator ${input.operatorName} joined the conversation.`,
        deliveryStatus: MessageDeliveryStatus.SENT,
        retentionExpiresAt: buildMessageRetentionExpiry(takeoverAt),
      },
    });
    await tx.conversationStateTransition.create({
      data: {
        conversationId: conversation.id,
        fromState: conversation.state,
        toState: "HUMAN_ACTIVE",
        reason: "operator_accepted_handoff",
        actorType: "operator",
        actorId: input.operatorId,
      },
    });
    return assignment;
  });
}

export async function returnConversationToAi(input: {
  expectedHandoffId?: string | null;
  representativeSlug: string;
  conversationId: string;
  operatorId: string;
  handoffSummary?: string;
}) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.conversationId}))`;
    const conversation = await tx.conversation.findFirst({
      where: { id: input.conversationId, representative: { slug: input.representativeSlug } },
      include: { episodes: { orderBy: { sequence: "desc" }, take: 1 }, handoffRequests: currentDirectHandoff },
    });
    if (!conversation) throw new Error("Conversation not found.");
    checkOperatorHandoffTarget(input.expectedHandoffId, conversation.handoffRequests?.[0]);
    const episode = conversation.episodes[0];
    if (!episode) throw new Error("Conversation has no active episode.");
    if (conversation.state === "ACTIVE" && episode.status === "ACTIVE"
        && conversation.assignedOperatorId === null) {
      return { returnedToAi: true };
    }
    // A delayed handback cannot dismiss an unaccepted request or reopen
    // an episode that has already been resolved.
    if ((episode.endedAt || conversation.state === "NEEDS_HUMAN" || episode.status === "NEEDS_HUMAN")
      && await tx.handoffRequest.findFirst({
        where: {
          conversationId: conversation.id, episodeId: episode.id, reason: "web_direct",
          ...(episode.endedAt ? {} : { status: { in: [HandoffStatus.OPEN, HandoffStatus.REVIEWING] } }),
        },
        select: { id: true },
      })) {
      throw new InboxActionError("当前会话不在人工接待中，请刷新后重试。");
    }
    assertConversationEpisodeTransition(episodeStateMap[episode.status], "active");

    await tx.conversationAssignment.updateMany({
      where: { conversationId: conversation.id, status: ConversationAssignmentStatus.ACTIVE },
      data: {
        status: ConversationAssignmentStatus.RELEASED,
        releasedAt: new Date(),
        releaseReason: "returned_to_ai",
      },
    });
    await tx.conversationEpisode.update({
      where: { id: episode.id },
      data: { status: ConversationEpisodeStatus.ACTIVE, summary: input.handoffSummary?.trim() || episode.summary },
    });
    await tx.conversation.update({
      where: { id: conversation.id },
      data: { state: "ACTIVE", assignedOperatorId: null },
    });
    const acceptedHandoff = await tx.handoffRequest.findFirst({
      where: {
        conversationId: conversation.id,
        status: HandoffStatus.ACCEPTED,
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    if (acceptedHandoff) {
      if (conversation.representativeId.startsWith("onboarding-")) {
        await tx.handoffRequest.updateMany({
          where: { id: acceptedHandoff.id, inboxCompleted: null },
          data: { inboxCompleted: false },
        });
      }
      await resolveHandoffRequestInTransaction({
        handoffRequestId: acceptedHandoff.id,
        status: HandoffStatus.CLOSED,
        reason: "operator_returned_to_ai",
      }, tx);
    }
    await tx.message.create({
      data: {
        conversationId: conversation.id,
        episodeId: episode.id,
        senderType: MessageSenderType.SYSTEM,
        contentType: MessageContentType.SYSTEM,
        text: "The human operator returned this conversation to the digital representative.",
        deliveryStatus: MessageDeliveryStatus.SENT,
        retentionExpiresAt: buildMessageRetentionExpiry(new Date()),
      },
    });
    await tx.conversationStateTransition.create({
      data: {
        conversationId: conversation.id,
        fromState: conversation.state,
        toState: "ACTIVE",
        reason: "operator_returned_to_ai",
        actorType: "operator",
        actorId: input.operatorId,
      },
    });
    return { returnedToAi: true };
  });
}

export async function controlPublicAudienceHandoff(input: {
  representativeSlug: string;
  audienceIdentityId: string;
  audienceId: string;
  action: "cancel_request" | "end_human_service";
  expectedHandoffId?: string | null;
}) {
  return runConversationWriteTransaction(async (tx) => {
    const conversationScope = {
      representative: { slug: input.representativeSlug },
      audienceIdentityId: input.audienceIdentityId,
      sourceChannel: "web" as const,
      channelThreadId: buildWebConversationThreadId(input.audienceId),
    };
    const scopedConversation = await tx.conversation.findFirst({
      where: {
        ...conversationScope,
      },
      select: { id: true },
    });
    if (!scopedConversation) {
      throw new PublicAudienceHandoffControlError(
        "conversation_not_found",
        "Conversation not found.",
        404,
      );
    }
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${scopedConversation.id}))
    `;
    const conversation = await tx.conversation.findFirst({
      where: {
        id: scopedConversation.id,
        ...conversationScope,
      },
      include: {
        episodes: { orderBy: { sequence: "desc" }, take: 1 },
        assignments: {
          where: { status: ConversationAssignmentStatus.ACTIVE },
          orderBy: { assignedAt: "desc" },
          take: 1,
        },
      },
    });
    if (!conversation) {
      throw new PublicAudienceHandoffControlError(
        "conversation_not_found",
        "Conversation not found.",
        404,
      );
    }
    const episode = conversation.episodes[0];
    if (!episode) {
      throw new PublicAudienceHandoffControlError(
        "episode_not_found",
        "Conversation has no active episode.",
        409,
      );
    }
    const now = new Date();
    const actorId = input.audienceIdentityId;

    // Bind a Web confirmation to the request the visitor saw, even after a
    // cancellation or another tab taking over. Legacy controls have no receipt.
    const checkTarget = (target: { id: string; reason: string } | null) => {
      const expected = input.expectedHandoffId;
      if (expected === undefined || (expected === null && target?.reason !== "web_direct")) return;
      if (expected !== target?.id) {
        throw new PublicAudienceHandoffControlError(
          "handoff_request_changed", "Human service has changed. Refresh and confirm again.",
        );
      }
    };
    if (input.action === "cancel_request") {
      if (
        conversation.assignments[0]
        || conversation.state === "HUMAN_ACTIVE"
        || episode.status === ConversationEpisodeStatus.HUMAN_ACTIVE
      ) {
        throw new PublicAudienceHandoffControlError(
          "human_service_active",
          "Human service is already active; end the human service instead.",
        );
      }
      const handoff = await tx.handoffRequest.findFirst({
        where: {
          conversationId: conversation.id,
          status: { in: [HandoffStatus.OPEN, HandoffStatus.REVIEWING] },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      });
      checkTarget(handoff);
      if (!handoff) {
        return {
          action: input.action,
          changed: false,
          conversationState: conversation.state.toLowerCase(),
        };
      }
      await resolveHandoffRequestInTransaction({
        handoffRequestId: handoff.id,
        status: HandoffStatus.CLOSED,
        reason: "audience_canceled",
      }, tx);
      await cancelAudienceHandoffWorkflowsInTransaction(tx, {
        handoffId: handoff.id,
        resolvedAt: now,
        outcome: "audience_canceled_handoff_request",
      });
      await tx.conversation.update({
        where: { id: conversation.id },
        data: {
          state: "ACTIVE",
          assignedOperatorId: null,
          lastMessageAt: now,
        },
      });
      await tx.conversationEpisode.update({
        where: { id: episode.id },
        data: { status: ConversationEpisodeStatus.ACTIVE },
      });
      await tx.generationRun.updateMany({
        where: {
          conversationId: conversation.id,
          status: GenerationRunStatus.WAITING_HUMAN,
        },
        data: {
          status: GenerationRunStatus.CANCELED,
          canceledAt: now,
          completedAt: null,
          errorCode: "audience_canceled_handoff_request",
          errorMessage: "The audience canceled the queued human handoff request.",
        },
      });
      const systemMessage = await recordPublicAudienceHandoffControlInTransaction(tx, {
        conversationId: conversation.id,
        episodeId: episode.id,
        representativeId: conversation.representativeId,
        contactId: conversation.contactId,
        fromState: conversation.state,
        actorId,
        handoffRequestId: handoff.id,
        reason: "audience_canceled_handoff_request",
        message: "The audience canceled the human handoff request. The digital representative may continue.",
        auditType: EventType.HANDOFF_RESOLVED,
        occurredAt: now,
      });
      return {
        action: input.action,
        changed: true,
        conversationState: "active",
        message: {
          id: systemMessage.id,
          text: systemMessage.text ?? "",
          createdAt: systemMessage.createdAt.toISOString(),
        },
      };
    }

    const assignment = conversation.assignments[0];
    const acceptedHandoff = await tx.handoffRequest.findFirst({
      where: {
        conversationId: conversation.id,
        status: HandoffStatus.ACCEPTED,
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    checkTarget(acceptedHandoff);
    if (!assignment && !acceptedHandoff) {
      return {
        action: input.action,
        changed: false,
        conversationState: conversation.state.toLowerCase(),
      };
    }
    await tx.conversationAssignment.updateMany({
      where: {
        conversationId: conversation.id,
        status: ConversationAssignmentStatus.ACTIVE,
      },
      data: {
        status: ConversationAssignmentStatus.RELEASED,
        releasedAt: now,
        releaseReason: "audience_returned_to_ai",
      },
    });
    if (acceptedHandoff) {
      await resolveHandoffRequestInTransaction({
        handoffRequestId: acceptedHandoff.id,
        status: HandoffStatus.CLOSED,
        reason: "audience_returned_to_ai",
      }, tx);
      await cancelAudienceHandoffWorkflowsInTransaction(tx, {
        handoffId: acceptedHandoff.id,
        resolvedAt: now,
        outcome: "audience_ended_human_service",
      });
    }
    await tx.conversation.update({
      where: { id: conversation.id },
      data: {
        state: "ACTIVE",
        assignedOperatorId: null,
        lastMessageAt: now,
      },
    });
    await tx.conversationEpisode.update({
      where: { id: episode.id },
      data: { status: ConversationEpisodeStatus.ACTIVE },
    });
    const systemMessage = await recordPublicAudienceHandoffControlInTransaction(tx, {
      conversationId: conversation.id,
      episodeId: episode.id,
      representativeId: conversation.representativeId,
      contactId: conversation.contactId,
      fromState: conversation.state,
      actorId,
      ...(acceptedHandoff
        ? { handoffRequestId: acceptedHandoff.id }
        : {}),
      reason: "audience_ended_human_service",
      message: "The audience ended human service. The digital representative may continue.",
      auditType: EventType.HANDOFF_RESOLVED,
      occurredAt: now,
    });
    return {
      action: input.action,
      changed: true,
      conversationState: "active",
      message: {
        id: systemMessage.id,
        text: systemMessage.text ?? "",
        createdAt: systemMessage.createdAt.toISOString(),
      },
    };
  });
}

async function recordPublicAudienceHandoffControlInTransaction(
  tx: Prisma.TransactionClient,
  input: {
    conversationId: string;
    episodeId: string;
    representativeId: string;
    contactId: string;
    fromState: string;
    actorId: string;
    handoffRequestId?: string;
    reason: string;
    message: string;
    auditType: EventType;
    occurredAt: Date;
  },
) {
  const message = await tx.message.create({
    data: {
      conversationId: input.conversationId,
      episodeId: input.episodeId,
      senderType: MessageSenderType.SYSTEM,
      contentType: MessageContentType.SYSTEM,
      text: input.message,
      deliveryStatus: MessageDeliveryStatus.SENT,
      retentionExpiresAt: buildMessageRetentionExpiry(input.occurredAt),
      createdAt: input.occurredAt,
    },
  });
  await tx.conversationStateTransition.create({
    data: {
      conversationId: input.conversationId,
      fromState: input.fromState,
      toState: "ACTIVE",
      reason: input.reason,
      actorType: "audience",
      actorId: input.actorId,
    },
  });
  await tx.eventAudit.create({
    data: {
      representativeId: input.representativeId,
      contactId: input.contactId,
      conversationId: input.conversationId,
      type: input.auditType,
      payload: {
        actorType: "audience",
        actorId: input.actorId,
        ...(input.handoffRequestId
          ? { handoffRequestId: input.handoffRequestId }
          : {}),
        systemMessageId: message.id,
        occurredAt: input.occurredAt.toISOString(),
      },
    },
  });
  return message;
}

async function cancelAudienceHandoffWorkflowsInTransaction(
  tx: Prisma.TransactionClient,
  input: { handoffId: string; resolvedAt: Date; outcome: string },
) {
  const workflows = await tx.workflowRun.findMany({
    where: {
      handoffRequestId: input.handoffId,
      status: { in: ["QUEUED", "RUNNING"] },
    },
    select: { id: true, engine: true, externalWorkflowId: true },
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
        completedAt: input.resolvedAt,
        cancelRequestedAt: input.resolvedAt,
        lastObservedAt: input.resolvedAt,
        lastEngineError: null,
        output: { outcome: input.outcome },
      },
    });
    if (needsTemporalCancel) {
      await tx.workflowCommandOutbox.create({
        data: {
          workflowRunId: workflow.id,
          commandType: "CANCEL",
          payload: {
            source: input.outcome,
            requestedAt: input.resolvedAt.toISOString(),
          },
        },
      });
    }
  }
}

async function ensurePublishedWebBinding(
  tx: Prisma.TransactionClient,
  rep: { id: string; slug: string; displayName: string },
) {
  await tx.representativeChannelBinding.upsert({
    where: {
      representativeId_kind: {
        representativeId: rep.id,
        kind: RepresentativeChannelKind.WEB,
      },
    },
    create: {
      representativeId: rep.id,
      kind: RepresentativeChannelKind.WEB,
      transport: ChannelTransport.WEB,
      sourceProvider: ChannelSourceProvider.WEB,
      desiredState: ChannelDesiredState.ACTIVE,
      healthStatus: ChannelHealthStatus.HEALTHY,
      externalUserId: `/reps/${rep.slug}`,
      status: "CONNECTED",
      displayName: rep.displayName,
      configuration: { publicMode: true, source: "publish" },
    },
    update: {},
  });
}

async function prepareRepresentativePublication(tx: Prisma.TransactionClient, input: ReturnType<typeof reviewRequest.parse>,
  target: Awaited<ReturnType<typeof lockPublication>>) {
  // New work requires a publishable lifecycle. Replays only read a verified receipt.
  checkPublicationTarget(target);
  const isWorkbench = target.id.startsWith("onboarding-");
  if (isWorkbench) {
    await acquireRepresentativeKnowledgePackLock(tx, target.id, { required: true });
    if (input.mode === "knowledge") await lockKnowledgeBindings(tx, input.ownerId, target.id, []);
  }
  const representative = await tx.representative.findUnique({
    where: { slug: input.representativeSlug },
    include: {
      owner: { select: { displayName: true, accountDisplayName: true, ...ownerPermissionSelect } },
      activeVersion: { select: { versionNumber: true } },
      knowledgePack: true,
      knowledgeAssetLinks: {
        where: { enabled: true },
        orderBy: { assetId: "asc" },
        select: {
          id: true, assetId: true, reviewStatus: true, usageMode: true,
          asset: { select: { ...releaseAssetFields, sourceObjectKey: true, sourceObjectBucket: true, sourceObjectChecksum: true } },
        },
      },
      capabilityProfiles: {
        where: { isDefault: true, isManaged: false },
        orderBy: { createdAt: "desc" },
        take: 1,
        include: { rules: true },
      },
      skillPackLinks: {
        where: input.mode === "knowledge" ? { id: { in: [] } } : {},
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        include: {
          skillPack: true,
          workspaceInstall: {
            include: {
              releases: {
                where: { status: WorkspaceSkillReleaseStatus.INSTALLED },
                orderBy: { adoptedAt: "desc" },
                take: 1,
              },
            },
          },
          mcpBindings: { select: { enabled: true } },
        },
      },
      mcpBindings: {
        where: input.mode === "knowledge" ? { id: { in: [] } } : {},
        orderBy: { createdAt: "asc" },
      },
      channelBindings: { orderBy: { id: "asc" } },
    },
  });
  if (!representative || (input.ownerId && representative.ownerId !== input.ownerId)) throw new Error("Representative not found.");

  const full = input.mode === "full";
  const authorizedSync = isWorkbench && input.authorizeKnowledgeSync === true;
  if (input.authorizeKnowledgeSync && (!isWorkbench || !representative.openvikingEnabled || !publishedVersionSyncAllowed())) {
    throw new WorkbenchPublicationConflict("当前无法开启知识检索，请刷新重试，或取消勾选后发布。");
  }
  const pack = representative.knowledgePack;
  const hasWorkbenchSettings = !!pack?.workbenchSettings || isWorkbench;
  let catalog;
  if (hasWorkbenchSettings) {
    const restriction = workbenchPublicationRestriction();
    if (restriction) throw new WorkbenchPublicationConflict(restriction);
    if (full && input.expectedRevision !== undefined && input.expectedRevision !== pack?.revision)
      throw new WorkbenchPublicationConflict("草稿已更新，请重新检查后发布。");
    if (full && input.expectedOwnerName !== undefined &&
        input.expectedOwnerName !== (representative.owner.accountDisplayName ?? representative.owner.displayName))
      throw new WorkbenchPublicationConflict("创建者昵称已有变动，请刷新并核对后再发布。");
    if (input.expectedLatestVersion !== undefined) {
      const latest = await tx.representativeVersion.findFirst({
        where: { representativeId: target.id }, orderBy: { versionNumber: "desc" }, select: { versionNumber: true },
      });
      if (input.expectedLatestVersion !== (latest?.versionNumber ?? 0))
        throw new WorkbenchPublicationConflict("发布记录已更新，请重新检查版本。");
    }
    if (input.expectedActiveVersion !== undefined && input.expectedActiveVersion !== (representative.activeVersion?.versionNumber ?? 0))
      throw new WorkbenchPublicationConflict("发布记录已更新，请重新检查版本。");
    catalog = await getOwnerRepresentativeBillingCatalog(input, tx);
    const issue = publicationPricingIssue(catalog, representative.owner);
    if (issue) throw new WorkbenchPublicationConflict(issue, "publication_price_conflict");
  }
  // Only a full release may approve a changed workbench selection or change access.
  const workbench = full && hasWorkbenchSettings ? await prepareWorkbenchPublication(tx, {
    representativeId: target.id, ownerId: input.ownerId, faq: pack?.faq,
    settings: pack?.workbenchSettings ?? defaultKnowledgeSettings(representative.knowledgeAssetLinks.map(link => link.assetId)),
  }) : null;
  if (target.id !== representative.id) throw new WorkspaceEditorError("WORKSPACE_CONFLICT");
  if (!workbench && (await unavailableKnowledge(tx, input.ownerId, representative.knowledgeAssetLinks)).length) {
    throw new PublicationReviewError("knowledge_not_ready");
  }
  const links = workbench?.links ?? representative.knowledgeAssetLinks;
  const access = full ? readAccessDraft(representative.workspaceAccessDraft) : null;
  const channels = workbench?.settings.channels;
  const publicMode = channels?.publicMode ?? access?.publicMode ?? representative.publicMode;
  const groupActivation = channels ? workbenchGroupActivation[channels.groupActivation] : representative.groupActivation;
  if (full) {
    const readiness = buildRepresentativeReadiness({
      agentBehavior: representative.agentBehavior,
      displayName: representative.displayName,
      roleSummary: representative.roleSummary,
      tone: representative.tone,
      publicMode,
      humanInLoop: representative.humanInLoop,
      handoffPrompt: normalizeRepresentativeHandoffPrompt(representative.handoffPrompt),
      knowledgeCount: links.length,
      knowledgePackItemCount: countKnowledgePackItems(representative.knowledgePack),
      channelCount: representative.channelBindings.length,
      enabledSkillCount: representative.skillPackLinks.filter((link) => link.enabled).length,
      skillIssueCount: countRepresentativeSkillIssues(representative.skillPackLinks.filter((link) => link.enabled)),
    });
    const incomplete = readiness.filter(item => !item.complete &&
      !(isWorkbench && (item.id === "channel" || item.id === "knowledge")));
    if (incomplete.some(item => item.id === "answer_policy")) throw new PublicationReviewError("answer_policy_unsupported");
    if (incomplete.some(item => item.id === "skills")) throw verificationFailed();
    if (incomplete.length) {
      throw new Error(`Representative is not publish-ready: ${incomplete.map((item) => item.label).join(", ")}.`);
    }
  }
  const { owner, ...release } = representative;
  const draft = input.mode === "knowledge" ? {
    knowledge: { faq: representative.knowledgePack?.faq ?? [], materials: representative.knowledgePack?.materials ?? [] },
    ...(hasWorkbenchSettings ? { knowledgeSettings: pack?.workbenchSettings ?? defaultKnowledgeSettings() } : {}),
    knowledgeAssets: representative.knowledgeAssetLinks.map(({ assetId, asset }) => ({
      assetId, checksum: asset.checksum, processingVersion: asset.processingVersion,
      ...(originalChecksum(asset) ? { sourceObjectChecksum: originalChecksum(asset)! } : {}),
    })),
  } : {
    ...buildRepresentativeSnapshot({
      ...release, ...(isWorkbench ? { owner } : {}),
      knowledgeAssetLinks: links, publicMode, groupActivation,
      knowledgePack: workbench && pack ? { ...pack,
        serviceBoundaries: { version: 1, boundaries: workbench.settings.boundaries },
      } : pack,
    }),
    ...access, publicMode,
    ...(workbench ? { knowledgeSettings: workbench.settings, workbenchDraftRevision: pack!.revision } : {}),
  };
  if (workbench && (await knowledgeContentIds(tx, input.ownerId, links.map(l => l.assetId))).size !== links.length) {
    throw new PublicationReviewError("knowledge_not_ready");
  }
  const assetGrants = representative.knowledgeAssetLinks.map(({ id, usageMode, asset }) => [id, usageMode, asset.visibility]);
  const plan = await publicationPlan(tx, input, representative, draft, assetGrants, {
    signature: full && isWorkbench ? owner.accountDisplayName ?? owner.displayName : owner.displayName,
    titles: links.map(l => ({ id: l.assetId, title: l.asset.title })),
    draftIdentity: pack?.identitySummary ?? "",
  }, catalog);
  return { representative, plan, workbench, isWorkbench, authorizedSync, groupActivation };
}

// A trial may read the same reviewed projection as a knowledge-only commit.
// It never creates a review, consumes a confirmation, or switches a version.
export async function readReviewedKnowledge(tx: Prisma.TransactionClient,
  request: { ownerId: string; slug: string; previewId: string; changeSummary: string }) {
  const input = reviewRequest.parse({ ownerId: request.ownerId, representativeSlug: request.slug,
    mode: "knowledge", changeSummary: request.changeSummary });
  const target = await lockPublication(tx, input);
  if (!target.activeVersionId) throw new WorkspaceEditorError("WORKSPACE_CONFLICT");
  const { representative, plan } = await prepareRepresentativePublication(tx, input, target);
  await verifyReview(tx, plan, request);
  const sources = representative.knowledgeAssetLinks.filter(link => link.usageMode !== "PUBLIC_MATERIAL");
  return { plan, versionId: target.activeVersionId, sources: sources.map(link => link.assetId),
    faq: representative.knowledgePack?.faq ?? [], materials: representative.knowledgePack?.materials ?? [] };
}

export async function previewRepresentativeVersion(request: unknown) {
  const input = reviewRequest.parse(request);
  return publicationTransaction(input, async (tx, target) => {
    const { plan } = await prepareRepresentativePublication(tx, input, target);
    await checkPublicationCapacity(tx, { ...plan.scope, ...plan });
    return writeReview(tx, plan, input);
  });
}

export async function publishRepresentativeVersion(request: unknown) {
  const input = commitRequest.parse(request);
  if (input.ownerId !== input.publishedBy) throw new WorkspaceEditorError("WORKSPACE_INVALID");
  const prior = await prisma.workspaceReceipt.findUnique({ where: {
    ownerId_operationId: { ownerId: input.ownerId, operationId: input.operationId },
  }, select: { operationId: true } });
  if (prior) return prisma.$transaction(async tx => {
    const rep = await lockEditor(tx, { ownerId: input.ownerId, slug: input.representativeSlug });
    const replay = await priorPublication(tx, input, rep.id);
    if (!replay) throw new WorkspaceEditorError("WORKSPACE_CONFLICT");
    return replay;
  });
  const live = input.mode === "knowledge" ? await prisma.representative.findUnique({
    where: { slug: input.representativeSlug, ownerId: input.ownerId }, select: { id: true, activeVersion: { select: { snapshot: true } } },
  }) : null;
  if (input.mode === "knowledge" && !live?.activeVersion) throw new WorkspaceEditorError("WORKSPACE_CONFLICT");
  const checked = live?.activeVersion ? await refreshPinnedSkillPublication({
    representativeId: live.id, ownerId: input.ownerId, snapshot: live.activeVersion.snapshot,
  }) : await refreshSkillPublication(input.representativeSlug, input.ownerId);
  return publicationTransaction(input, async (tx, target) => {
    const replay = await priorPublication(tx, input, target.id);
    if (replay) return replay;
    const { representative, plan, workbench, isWorkbench, authorizedSync, groupActivation } =
      await prepareRepresentativePublication(tx, input, target);
    const reviewed = await verifyReview(tx, plan, input);
    const { snapshot, agentsPrompt, skillPatches, pinned } = plan;
    const lastVersion = await tx.representativeVersion.findFirst({
      where: { representativeId: representative.id },
      orderBy: { versionNumber: "desc" },
      select: { versionNumber: true },
    });
    const assertSkillVerdictsStillFresh = await validateSkillPublication(tx, { ...input, checked, snapshot,
      agentsPrompt, skillPatches, pinned, representativeId: representative.id, activeVersionId: representative.activeVersionId });
    assertSkillVerdictsStillFresh();
    const changedBindings = workbench ? await syncWorkbenchPublishedLinks(tx, representative, workbench) : [];
    const version = await tx.representativeVersion.create({
      data: {
        representativeId: representative.id,
        versionNumber: (lastVersion?.versionNumber ?? 0) + 1,
        snapshot,
        changeSummary: input.changeSummary?.trim() || null,
        publishedBy: input.publishedBy,
      },
    });
    if (snapshot.knowledgeSettings) await switchOriginalGrants(tx, {
      representativeId: representative.id, ownerId: representative.ownerId, versionId: version.id, snapshot,
    });
    // A refresh can put a READY asset back into PROCESSING. Pin the released bytes first.
    if (workbench) await refreshKnowledgeBindings(tx, representative.ownerId, changedBindings);
    const syncRequestedAt = new Date();
    const syncJob = isWorkbench && !authorizedSync ? null : await tx.representativeContextSync.create({
      data: {
        representativeId: representative.id,
        requestedVersionId: version.id,
        trigger: authorizedSync ? ownerVersionTrigger : "publish",
        requestedByOwnerId:
          input.ownerId === representative.ownerId
            ? representative.ownerId
            : null,
        status: "queued",
        itemCount: 0,
        attemptCount: 0,
        availableAt: syncRequestedAt,
        startedAt: syncRequestedAt,
      },
    });
    await tx.representative.update({
      where: { id: representative.id },
      data: {
        activeVersionId: version.id,
        workspaceSequence: { increment: 1 },
        lifecycleState: RepresentativeLifecycleState.PUBLISHED,
        ...(workbench ? { groupActivation, openvikingLastSyncItemCount: 0 } : {}),
        openvikingLastSyncJobId: syncJob?.id ?? null,
        openvikingLastSyncStatus: syncJob ? "queued" : "disabled",
        openvikingLastSyncError: null,
      },
    });
    const workspaceSnapshotId = await createPublishedInstructions(tx, { ...plan.scope, versionId: version.id },
      plan.composition, reviewed, input.mode);
    await recordPublication(tx, input, representative.id, version.id, workspaceSnapshotId);
    if (input.mode === "full") await applyReleasedAccess(tx, representative.id, input.ownerId, snapshot);
    if (input.mode === "full" && snapshot.publicMode === true && !representative.channelBindings.some(b => b.kind === "WEB")) {
      await ensurePublishedWebBinding(tx, representative);
    }
    await tx.eventAudit.create({
      data: {
        ...(input.ownerId === representative.ownerId
          ? { ownerId: representative.ownerId }
          : {}),
        representativeId: representative.id,
        type: "REPRESENTATIVE_VERSION_PUBLISHED",
        payload: {
          versionId: version.id,
          versionNumber: version.versionNumber,
          publishedBy: input.publishedBy, mode: input.mode, workspaceSnapshotId,
          ...(isWorkbench ? { knowledgeSyncAuthorized: authorizedSync } : {}),
          changeSummary: input.changeSummary?.trim() || null,
        },
      },
    });
    assertSkillVerdictsStillFresh();
    return version;
  });
}

export { activateRepresentativeVersion, previewRepresentativeRestore, listRepresentativeRevisions } from "./workspace/restore";

function buildRepresentativeSnapshot(representative: {
  owner?: {displayName:string;accountDisplayName:string|null};
  displayName: string;
  roleSummary: string;
  tone: string;
  agentBehavior?: Prisma.JsonValue;
  avatarUrl: string | null;
  publicMode: boolean;
  humanInLoop: boolean;
  groupActivation: string;
  languages: Prisma.JsonValue;
  freeReplyLimit: number;
  handoffWindowHours: number;
  handoffPrompt: string;
  allowedSkills: Prisma.JsonValue;
  computeEnabled: boolean;
  computeDefaultPolicyMode: string;
  computeBaseImage: string;
  computeMaxSessionMinutes: number;
  computeAutoApproveTokenLimit: number;
  computeArtifactRetentionDays: number;
  computeNetworkMode: string;
  computeNetworkAllowlist: string[];
  computeFilesystemMode: string;
  knowledgePack: { identitySummary: string; faq: Prisma.JsonValue; materials: Prisma.JsonValue; policies: Prisma.JsonValue; serviceBoundaries?: Prisma.JsonValue | null } | null;
  knowledgeAssetLinks: Array<{
    assetId: string;
    asset: {
      checksum: string | null;
      processingVersion: number;
      sourceObjectChecksum: string | null;
      sourceObjectKey: string | null;
      sourceObjectBucket: string | null;
    };
  }>;
  capabilityProfiles: Array<{
    defaultDecision: string;
    rules: Array<{
      id: string;
      capability: string;
      decision: string;
    }>;
  }>;
  skillPackLinks: Array<{
    id: string;
    enabled: boolean;
    installedVersion: string | null;
    skillPack: {
      id: string;
      slug: string;
      source: string;
      version: string | null;
    };
    workspaceInstall: {
      status: string;
      reviewStatus: string;
      releases: Array<{
        version: string;
        displayName: string;
        summary: string;
        sourceUrl: string | null;
        ownerHandle: string | null;
        verificationTier: string | null;
        capabilityTags: Prisma.JsonValue;
        executesCode: boolean;
        registryTrustEligible: boolean;
        signatureStatus: string;
        instructions: string | null;
        id: string;
        contentDigest: string | null;
        instructionsSha256: string | null;
        resources: Prisma.JsonValue | null;
      }>;
    } | null;
  }>;
  mcpBindings: Array<{
    id: string;
    representativeSkillPackLinkId: string | null;
    slug: string;
    serverUrl: string;
    transportKind: string;
    allowedToolNames: Prisma.JsonValue;
    defaultToolName: string | null;
    enabled: boolean;
    approvalRequired: boolean;
    estimatedTokensPerCall: number;
    maxRetries: number;
    retryBackoffMs: number;
  }>;
  channelBindings: Array<{ kind: string; status: string; externalUserId: string | null }>;
}): Prisma.InputJsonObject {
  const publishedSkillLinks = representative.skillPackLinks.flatMap((link) => {
    const install = link.workspaceInstall;
    const release = install?.releases[0];
    if (
      !link.enabled ||
      !install ||
      !release ||
      install.status === WorkspaceSkillInstallStatus.ARCHIVED ||
      (
        install.reviewStatus !== WorkspaceSkillReviewStatus.APPROVED
        && install.status !== WorkspaceSkillInstallStatus.UPDATE_AVAILABLE
      ) ||
      !isWorkspaceSkillReleaseRuntimeTrusted({
        source: link.skillPack.source,
        executesCode: release.executesCode,
        registryTrustEligible: release.registryTrustEligible,
        signatureStatus: release.signatureStatus,
      })
    ) {
      return [];
    }

    const verifiedInstructions = release.instructions
      && release.instructionsSha256
      && createHash("sha256").update(release.instructions).digest("hex")
        === release.instructionsSha256
      ? {
          instructions: release.instructions,
          instructionsSha256: release.instructionsSha256,
          resources: Array.isArray(release.resources)
            ? release.resources.filter((resource): resource is string =>
                typeof resource === "string" && Boolean(resource.trim()))
            : [],
        }
      : {};
    return [{
      linkId: link.id,
      snapshot: {
        id: link.skillPack.id,
        slug: link.skillPack.slug,
        displayName: release.displayName,
        source: link.skillPack.source.toLowerCase(),
        summary: release.summary,
        version: release.version,
        ...(release.sourceUrl ? { sourceUrl: release.sourceUrl } : {}),
        ...(release.ownerHandle ? { ownerHandle: release.ownerHandle } : {}),
        ...(release.verificationTier
          ? { verificationTier: release.verificationTier }
          : {}),
        capabilityTags: Array.isArray(release.capabilityTags)
          ? release.capabilityTags.filter((tag): tag is string => typeof tag === "string")
          : [],
        executesCode: release.executesCode,
        ...(link.skillPack.source === "CLAWHUB" && release.contentDigest
          ? { releaseId: release.id, contentDigest: release.contentDigest }
          : verifiedInstructions),
        enabled: true,
        installStatus: "installed",
      },
    }];
  });
  const publishedSkillLinkIds = new Set(publishedSkillLinks.map((link) => link.linkId));
  const publishedSkillReleasePins = new Map(
    publishedSkillLinks.map((link) => [
      link.linkId,
      {
        linkId: link.linkId,
        skillPackId: link.snapshot.id,
        source: link.snapshot.source,
        slug: link.snapshot.slug,
        version: link.snapshot.version,
      },
    ]),
  );
  const capabilityModes = resolveSnapshotCapabilityModes(
    representative.capabilityProfiles[0],
  );
  const agentBehavior = readAgentBehavior(representative.agentBehavior);
  return {
    ...(agentBehavior ? { agentBehavior } : {}),
    identity: {
      ...(representative.owner ? {ownerName: representative.owner.accountDisplayName ?? representative.owner.displayName} : {}),
      displayName: representative.displayName,
      roleSummary: representative.roleSummary,
      tone: representative.tone,
      avatarUrl: representative.avatarUrl,
      languages: representative.languages,
    },
    publicMode: representative.publicMode,
    humanInLoop: representative.humanInLoop,
    groupActivation: representative.groupActivation.toLowerCase(),
    conversation: {
      freeReplyLimit: representative.freeReplyLimit,
      handoffWindowHours: representative.handoffWindowHours,
      handoffPrompt: normalizeRepresentativeHandoffPrompt(representative.handoffPrompt),
    },
    governance: {
      allowedSkills: representative.allowedSkills,
    },
    compute: {
      enabled: representative.computeEnabled,
      defaultPolicyMode: representative.computeDefaultPolicyMode.toLowerCase(),
      baseImage: representative.computeBaseImage,
      maxSessionMinutes: representative.computeMaxSessionMinutes,
      autoApproveTokenLimit: representative.computeAutoApproveTokenLimit,
      artifactRetentionDays: representative.computeArtifactRetentionDays,
      networkMode: representative.computeNetworkMode.toLowerCase(),
      networkAllowlist: representative.computeNetworkAllowlist,
      filesystemMode: representative.computeFilesystemMode.toLowerCase(),
      capabilityModes,
    },
    knowledge: representative.knowledgePack
      ? {
          identitySummary: representative.knowledgePack.identitySummary,
          faq: representative.knowledgePack.faq,
          materials: representative.knowledgePack.materials,
          policies: representative.knowledgePack.policies,
          ...(representative.knowledgePack.serviceBoundaries ? { serviceBoundaries: representative.knowledgePack.serviceBoundaries } : {}),
        }
      : null,
    knowledgeAssets: representative.knowledgeAssetLinks.map((link) => ({
      assetId: link.assetId,
      checksum: link.asset.checksum,
      processingVersion: link.asset.processingVersion,
      ...(originalChecksum(link.asset) ? { sourceObjectChecksum: originalChecksum(link.asset)! } : {}),
    })),
    skills: publishedSkillLinks.map((link) => link.snapshot),
    ...(publishedSkillLinks.some(link => "contentDigest" in link.snapshot)
      ? { skillMatchingRules: clawHubSkillMatchingRules } : {}),
    mcpBindings: representative.mcpBindings.flatMap((binding) => {
      if (
        !binding.enabled ||
        (
          binding.representativeSkillPackLinkId &&
          !publishedSkillLinkIds.has(binding.representativeSkillPackLinkId)
        )
      ) {
        return [];
      }

      return [{
        id: binding.id,
        slug: binding.slug,
        serverUrl: binding.serverUrl,
        transportKind: binding.transportKind.toLowerCase(),
        allowedToolNames: Array.isArray(binding.allowedToolNames)
          ? binding.allowedToolNames.filter((tool): tool is string => typeof tool === "string")
          : [],
        defaultToolName: binding.defaultToolName,
        enabled: true,
        approvalRequired: binding.approvalRequired,
        estimatedTokensPerCall: binding.estimatedTokensPerCall,
        maxRetries: binding.maxRetries,
        retryBackoffMs: binding.retryBackoffMs,
        skillReleasePin: binding.representativeSkillPackLinkId
          ? publishedSkillReleasePins.get(binding.representativeSkillPackLinkId)!
          : null,
      }];
    }),
    channels: representative.channelBindings.map((binding) => ({
      kind: binding.kind,
      status: binding.status,
      externalUserId: binding.externalUserId,
    })),
  };
}

function resolveSnapshotCapabilityModes(profile: {
  defaultDecision: string;
  rules: Array<{ id: string; capability: string; decision: string }>;
} | undefined): Record<
  "exec" | "read" | "write" | "process" | "browser" | "mcp",
  "allow" | "ask" | "deny"
> {
  const modes: Record<
    "exec" | "read" | "write" | "process" | "browser" | "mcp",
    "allow" | "ask" | "deny"
  > = {
    exec: "ask",
    read: "allow",
    write: "ask",
    process: "ask",
    browser: "ask",
    mcp: "ask",
  };
  if (!profile) return modes;

  for (const capability of Object.keys(modes) as Array<keyof typeof modes>) {
    const rule = profile.rules.find((candidate) =>
      candidate.id.endsWith(`_${capability}_owner_mode`),
    );
    const decision = rule?.decision.toLowerCase();
    if (decision === "allow" || decision === "ask" || decision === "deny") {
      modes[capability] = decision;
    }
  }
  return modes;
}

function normalizeChannel(value: string | null): "web" | "matrix" | "telegram" {
  const normalized = value?.trim().toLowerCase();
  if (normalized === "matrix") return "matrix";
  if (normalized === "telegram") return "telegram";
  return "web";
}

export function normalizeIanaTimeZone(value: string | null | undefined): string {
  const candidate = value?.trim() || "UTC";
  try {
    new Intl.DateTimeFormat("en", { timeZone: candidate }).format(0);
    return candidate;
  } catch {
    return "UTC";
  }
}

function mapChannelKind(value: AcceptInboundMessageInput["channel"]): RepresentativeChannelKind {
  if (value === "matrix") return RepresentativeChannelKind.MATRIX;
  if (value === "telegram") return RepresentativeChannelKind.TELEGRAM;
  return RepresentativeChannelKind.WEB;
}

const acceptedConversationAttachmentMimeTypes = new Set([
  "application/json",
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "text/csv",
  "text/markdown",
  "text/plain",
]);

export function validateInboundConversationPayload(
  input: AcceptInboundMessageInput & { text: string },
) {
  if (!input.text) {
    throw new ConversationIngressValidationError("Message text is required.");
  }
  if (input.text.length > 12_000) {
    throw new ConversationIngressValidationError(
      "Message text exceeds the 12,000 character limit.",
      413,
    );
  }
  if (/\u0000/u.test(input.text)) {
    throw new ConversationIngressValidationError(
      "Message text contains an unsupported control character.",
    );
  }
  if (!input.clientMessageId.trim() || input.clientMessageId.length > 512) {
    throw new ConversationIngressValidationError(
      "clientMessageId is required and must not exceed 512 characters.",
    );
  }
  const attachments = input.attachments ?? [];
  if (attachments.length > 5) {
    throw new ConversationIngressValidationError(
      "A conversation message may contain at most five attachments.",
      413,
    );
  }
  let totalBytes = 0;
  return attachments.map((attachment) => {
    const fileName = attachment.fileName.trim().split(/[\\/]/u).pop()?.slice(0, 180) ?? "";
    const mimeType = attachment.mimeType.trim().toLowerCase();
    if (!fileName) {
      throw new ConversationIngressValidationError(
        "Every attachment must have a file name.",
      );
    }
    if (!acceptedConversationAttachmentMimeTypes.has(mimeType)) {
      throw new ConversationIngressValidationError(
        `Attachment type ${mimeType || "unknown"} is not allowed.`,
      );
    }
    if (
      !Number.isSafeInteger(attachment.sizeBytes)
      || attachment.sizeBytes <= 0
      || attachment.sizeBytes > 10 * 1024 * 1024
    ) {
      throw new ConversationIngressValidationError(
        "Each attachment must be between 1 byte and 10 MB.",
        413,
      );
    }
    if (!attachment.objectKey?.trim() && !attachment.externalUrl?.trim()) {
      throw new ConversationIngressValidationError(
        "Every attachment must have a trusted object key or external URL.",
      );
    }
    const externalUrl = attachment.externalUrl?.trim();
    if (externalUrl) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(externalUrl);
      } catch {
        throw new ConversationIngressValidationError(
          "Attachment external URLs must be valid HTTP or HTTPS URLs.",
        );
      }
      if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
        throw new ConversationIngressValidationError(
          "Attachment external URLs must use HTTP or HTTPS.",
        );
      }
    }
    totalBytes += attachment.sizeBytes;
    if (totalBytes > 20 * 1024 * 1024) {
      throw new ConversationIngressValidationError(
        "Conversation attachments exceed the 20 MB total limit.",
        413,
      );
    }
    return {
      fileName,
      mimeType,
      sizeBytes: attachment.sizeBytes,
      ...(attachment.objectKey?.trim()
        ? { objectKey: attachment.objectKey.trim() }
        : {}),
      ...(externalUrl
        ? { externalUrl }
        : {}),
      ...(attachment.checksum?.trim()
        ? { checksum: attachment.checksum.trim() }
        : {}),
    };
  });
}

function resolveInboundMessageOccurredAt(input: AcceptInboundMessageInput) {
  if (input.channel !== "matrix" && input.channel !== "telegram") {
    return new Date();
  }
  if (!input.occurredAt) {
    throw new Error("Trusted provider event time is required for private channels.");
  }
  const timestamp = input.occurredAt.getTime();
  if (!Number.isFinite(timestamp)) {
    throw new Error("Trusted provider event time is invalid.");
  }
  const maximumClockSkewMilliseconds = 5 * 60 * 1_000;
  if (timestamp > Date.now() + maximumClockSkewMilliseconds) {
    throw new Error("Trusted provider event time is too far in the future.");
  }
  // This timestamp is retained for message chronology/display only. Private
  // memory authorization uses Message.ingressSequence and the immutable
  // disclosure activation boundary assigned by PostgreSQL.
  return new Date(timestamp);
}

function normalizeSenderType(value: MessageSenderType): ConversationInboxItem["lastSenderType"] {
  return value.toLowerCase() as ConversationInboxItem["lastSenderType"];
}

function legacyStateToEpisodeState(value: string): ConversationEpisodeState {
  const normalized = value.trim().toLowerCase();
  if (normalized === "human_active") return "human_active";
  if (normalized === "needs_human" || normalized === "waiting_on_owner") return "needs_human";
  if (normalized === "resolved" || normalized === "closed") return "resolved";
  if (normalized === "archived") return "archived";
  if (normalized === "failed") return "failed";
  if (normalized === "waiting_user") return "waiting_user";
  return "active";
}

function isConversationPlatformUnavailable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /does not exist|Unknown arg|Can't reach database server|connect ECONNREFUSED|P2021|P1001/i.test(
    error.message,
  );
}

function isRetryableMatrixIdentityBindingError(error: unknown): boolean {
  if (isConversationPlatformUnavailable(error)) return true;
  const code =
    typeof error === "object"
    && error !== null
    && "code" in error
    && typeof error.code === "string"
      ? error.code
      : "";
  if (["P1001", "P1002", "P1008", "P2024", "P2034"].includes(code)) {
    return true;
  }
  return error instanceof Error
    && /deadlock|transaction.*(?:conflict|timeout)|connection.*(?:closed|reset)|temporar(?:y|ily)/i.test(
      error.message,
    );
}

async function markMatrixInboxProcessed(
  id: string,
  client: Pick<Prisma.TransactionClient, "channelEventInbox"> = prisma,
) {
  await client.channelEventInbox.update({
    where: { id },
    data: {
      status: "PROCESSED",
      processedAt: new Date(),
      availableAt: new Date(),
      lastError: null,
    },
  });
}

async function deferMatrixInboxEvent(
  id: string,
  reason: string,
  client: Pick<Prisma.TransactionClient, "channelEventInbox"> = prisma,
) {
  await client.channelEventInbox.update({
    where: { id },
    data: {
      status: "FAILED",
      attemptCount: { decrement: 1 },
      processedAt: null,
      availableAt: new Date(Date.now() + matrixEventRetryDelayMs),
      lastError: reason,
    },
  });
}

function isMatrixMemorySafetyControlEvent(
  eventType: string,
  event: MatrixApplicationServiceEvent,
) {
  if (eventType === "m.room.redaction") return true;
  if (eventType !== "m.room.message") return false;
  const relatesTo = isJsonRecord(event.content?.["m.relates_to"])
    ? event.content?.["m.relates_to"]
    : null;
  return relatesTo?.rel_type === "m.replace";
}

function isMatrixSafetyTighteningMembershipEvent(
  event: MatrixApplicationServiceEvent,
) {
  if (event.type !== "m.room.member") return false;
  const membership = event.content?.membership;
  // Encryption, leave and ban events can only make a room less usable, so
  // processing them across an endpoint lifecycle is fail-safe. Invite, join
  // and knock events may create or reactivate access and therefore must prove
  // that they arrived in the current endpoint lifecycle.
  return membership === "leave" || membership === "ban";
}

async function consumeMatrixIdentityBindingChallenge(input: {
  guard: MatrixConversationMessageGuard;
  tokenHash: string;
  providerSubject: string;
  connectionId: string;
  matrixEventId: string;
}, tx: Prisma.TransactionClient) {
  if (!await lockAndVerifyMatrixDirectBinding(tx, {
    id: input.guard.channelBindingId,
    externalConversationId: input.guard.roomId,
    audienceMatrixUserId: input.guard.audienceMatrixUserId,
    representativeMatrixUserId:
      input.guard.representativeMatrixUserId,
  })) {
    throw new ChannelUnavailableError(
      "matrix_private_room_not_verified",
    );
  }
  return consumeIdentityBindingChallenge(
    {
      tokenHash: input.tokenHash,
      provider: privateChannelIdentityProviders.matrix,
      providerSubject: input.providerSubject,
      issuer: matrixHomeserverFromUserId(input.providerSubject),
      connectionId: input.connectionId,
      proofMetadata: {
        matrixRoomId: input.guard.roomId,
        matrixEventId: input.matrixEventId,
        directMessage: true,
      },
    },
    tx as never,
  );
}

/**
 * Matrix MVP deliberately supports only plaintext 1:1 rooms. A missing or
 * malformed safety marker is unsafe too: it may be a legacy/group binding, so
 * it must not reach the generation queue.
 */
function isMatrixDirectBindingSafe(metadata: unknown): boolean {
  if (!isJsonRecord(metadata)) return false;
  return metadata.directMessageOnly === true
    && metadata.encrypted === false
    && metadata.securityState === "ACTIVE"
    && typeof metadata.audienceMatrixUserId === "string"
    && typeof metadata.representativeMatrixUserId === "string";
}

function readMatrixRepresentativeUserId(
  metadata: unknown,
): string | null {
  if (!isJsonRecord(metadata)) return null;
  const matrixUserId = metadata.representativeMatrixUserId;
  return typeof matrixUserId === "string" ? matrixUserId : null;
}

function readMatrixRoomSecurityState(metadata: unknown): string | null {
  if (!isJsonRecord(metadata)) return null;
  return typeof metadata.securityState === "string"
    ? metadata.securityState
    : null;
}

function isTerminalMatrixAvailabilityCode(
  code: ChannelUnavailableError["code"],
): boolean {
  return (
    code === "representative_paused"
    || code === "representative_unpublished"
    || code === "representative_archived"
    || code === "channel_not_connected"
    || code === "channel_paused"
    || code === "channel_disconnected"
    || code === "channel_unhealthy"
    || code === "matrix_private_room_not_verified"
    || code === "matrix_identity_reassigned"
    || code === "matrix_channel_lifecycle_reactivated"
    || code === "identity_provenance_invalid"
    || code === "policy_disabled"
  );
}

async function lockAndVerifyMatrixDirectBinding(
  tx: Prisma.TransactionClient,
  binding: {
    id: string;
    externalConversationId: string;
    audienceMatrixUserId?: string;
    representativeMatrixUserId?: string;
  },
) {
  await lockMatrixRoomSecurityState(tx, binding.externalConversationId);
  const currentBinding = await tx.conversationChannelBinding.findFirst({
    where: {
      id: binding.id,
      kind: RepresentativeChannelKind.MATRIX,
      externalConversationId: binding.externalConversationId,
    },
    select: {
      kind: true,
      externalConversationId: true,
      representativeAssignmentRevision: true,
      metadata: true,
      representativeBinding: {
        select: {
          endpointAssignmentRevision: true,
        },
      },
    },
  });
  const safe = currentBinding?.kind === RepresentativeChannelKind.MATRIX
    && currentBinding.externalConversationId === binding.externalConversationId
    && isMatrixDirectBindingSafe(currentBinding.metadata);
  if (!safe || !isJsonRecord(currentBinding.metadata)) return false;
  const currentAssignmentRevision =
    currentBinding.representativeBinding
      ?.endpointAssignmentRevision ?? 0;
  if (
    currentAssignmentRevision <= 0
    || currentBinding.representativeAssignmentRevision
      !== currentAssignmentRevision
    || currentBinding.metadata.representativeAssignmentRevision
      !== currentAssignmentRevision
  ) {
    return false;
  }
  return (
    (
      binding.audienceMatrixUserId === undefined
      || currentBinding.metadata.audienceMatrixUserId
        === binding.audienceMatrixUserId
    )
    && (
      binding.representativeMatrixUserId === undefined
      || currentBinding.metadata.representativeMatrixUserId
        === binding.representativeMatrixUserId
    )
  );
}

function isExplicitMatrixDirectInvite(event: MatrixApplicationServiceEvent): boolean {
  return event.content?.is_direct === true;
}

type MatrixRoomMembershipUpdate = {
  isolated: boolean;
};

/**
 * Mirror Matrix membership evidence into the Conversation Platform. We cannot
 * safely infer a room's current member list from a single event, therefore any
 * unexpected member or either expected member leaving isolates the binding.
 * The bridge's post-join state check can later provide the positive proof that
 * the room contains exactly the two expected MXIDs.
 */
async function recordMatrixRoomMembership(input: {
  roomId: string;
  memberId: string;
  membership: string;
  eventId: string;
}): Promise<MatrixRoomMembershipUpdate | null> {
  return prisma.$transaction(async (tx) => {
    await lockMatrixRoomSecurityState(tx, input.roomId);
    const binding = await tx.conversationChannelBinding.findFirst({
      where: {
        kind: RepresentativeChannelKind.MATRIX,
        externalConversationId: input.roomId,
      },
      select: {
        id: true,
        conversationId: true,
        metadata: true,
      },
    });
    if (!binding) return null;

    const metadata = isJsonRecord(binding.metadata) ? binding.metadata : {};
    const audienceMatrixUserId = typeof metadata.audienceMatrixUserId === "string"
      ? metadata.audienceMatrixUserId
      : null;
    const representativeMatrixUserId = typeof metadata.representativeMatrixUserId === "string"
      ? metadata.representativeMatrixUserId
      : null;
    const expectedKind = input.memberId === audienceMatrixUserId
      ? ConversationParticipantKind.AUDIENCE
      : input.memberId === representativeMatrixUserId
        ? ConversationParticipantKind.REPRESENTATIVE
        : ConversationParticipantKind.SYSTEM;
    const isExpectedMember = expectedKind !== ConversationParticipantKind.SYSTEM;
    const remainsSafe = isExpectedMember && input.membership === "join";
    const now = new Date();
    const reason = !isMatrixDirectBindingSafe(metadata)
      ? "matrix_room_safety_metadata_missing"
      : !isExpectedMember
        ? "matrix_third_member_observed"
        : input.membership === "leave" || input.membership === "ban"
          ? "matrix_expected_member_left"
          : "matrix_unexpected_membership_state";

    await tx.conversationParticipant.upsert({
      where: {
        conversationId_kind_participantId: {
          conversationId: binding.conversationId,
          kind: expectedKind,
          participantId: input.memberId,
        },
      },
      create: {
        conversationId: binding.conversationId,
        kind: expectedKind,
        participantId: input.memberId,
        metadata: {
          provider: "MATRIX",
          matrixUserId: input.memberId,
          observedMembership: input.membership,
          ...(isExpectedMember ? {} : { untrustedMember: true }),
        },
        ...(remainsSafe ? {} : { leftAt: now }),
      },
      update: {
        ...(remainsSafe ? { leftAt: null } : { leftAt: now }),
        metadata: {
          provider: "MATRIX",
          matrixUserId: input.memberId,
          observedMembership: input.membership,
          ...(isExpectedMember ? {} : { untrustedMember: true }),
        },
      },
    });
    if (!remainsSafe) {
      await tx.conversation.update({
        where: { id: binding.conversationId },
        data: { state: "FAILED" },
      });
      await tx.conversationChannelBinding.update({
        where: { id: binding.id },
        data: {
          metadata: {
            ...metadata,
            securityState: "ISOLATED",
            encrypted: metadata.encrypted === true,
            isolationReason: reason,
            isolationEventId: input.eventId,
            isolatedAt: now.toISOString(),
          },
        },
      });
    }
    return { isolated: !remainsSafe };
  });
}

/** Called by the Application Service for a room-level encryption signal. */
export async function isolateMatrixConversationRoom(input: {
  roomId: string;
  reason: "matrix_room_encrypted" | "matrix_remote_room_validation_failed";
  eventId?: string;
  observedMemberId?: string;
}) {
  return prisma.$transaction(async (tx) => {
    await lockMatrixRoomSecurityState(tx, input.roomId);
    const binding = await tx.conversationChannelBinding.findFirst({
      where: {
        kind: RepresentativeChannelKind.MATRIX,
        externalConversationId: input.roomId,
      },
      select: { id: true, conversationId: true, metadata: true },
    });
    if (!binding) return false;

    const metadata = isJsonRecord(binding.metadata) ? binding.metadata : {};
    const now = new Date();
    if (input.observedMemberId) {
      await tx.conversationParticipant.upsert({
        where: {
          conversationId_kind_participantId: {
            conversationId: binding.conversationId,
            kind: ConversationParticipantKind.SYSTEM,
            participantId: input.observedMemberId,
          },
        },
        create: {
          conversationId: binding.conversationId,
          kind: ConversationParticipantKind.SYSTEM,
          participantId: input.observedMemberId,
          metadata: { provider: "MATRIX", matrixUserId: input.observedMemberId, untrustedMember: true },
        },
        update: {},
      });
    }
    await tx.conversation.update({
      where: { id: binding.conversationId },
      data: { state: "FAILED" },
    });
    await tx.conversationChannelBinding.update({
      where: { id: binding.id },
      data: {
        metadata: {
          ...metadata,
          securityState: "ISOLATED",
          encrypted:
            input.reason === "matrix_room_encrypted"
            || metadata.encrypted === true,
          isolationReason: input.reason,
          ...(input.eventId ? { isolationEventId: input.eventId } : {}),
          isolatedAt: now.toISOString(),
        },
      },
    });
    return true;
  });
}

/**
 * The bridge invokes this only after its homeserver read proves the exact
 * two-member, plaintext state. Keeping this separate from invite provisioning
 * makes a missing AS token/permission fail closed rather than best-effort.
 */
export async function activateVerifiedMatrixDirectConversation(input: {
  roomId: string;
  audienceMatrixUserId: string;
  representativeMatrixUserId: string;
}) {
  return prisma.$transaction(async (tx) => {
    const candidate = await tx.conversationChannelBinding.findFirst({
      where: {
        kind: RepresentativeChannelKind.MATRIX,
        externalConversationId: input.roomId,
      },
      select: {
        conversation: {
          select: { representativeId: true },
        },
      },
    });
    if (!candidate) return false;
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(
        hashtext(${`matrix-virtual-user:${candidate.conversation.representativeId}`})
      )
    `;
    await lockMatrixRoomSecurityState(tx, input.roomId);
    const binding = await tx.conversationChannelBinding.findFirst({
      where: {
        kind: RepresentativeChannelKind.MATRIX,
        externalConversationId: input.roomId,
      },
      select: {
        id: true,
        representativeAssignmentRevision: true,
        metadata: true,
        conversation: {
          select: { representativeId: true },
        },
        representativeBinding: {
          select: {
            desiredState: true,
            externalUserId: true,
            endpointAssignmentRevision: true,
            status: true,
          },
        },
      },
    });
    if (!binding || !isJsonRecord(binding.metadata)) return false;
    const virtualUser = await tx.matrixVirtualUserBinding.findUnique({
      where: {
        matrixUserId: input.representativeMatrixUserId,
      },
      select: {
        representativeId: true,
        kind: true,
        enabled: true,
      },
    });
    if (
      binding.conversation.representativeId
        !== candidate.conversation.representativeId
      || binding.representativeBinding?.desiredState
        !== ChannelDesiredState.ACTIVE
      || binding.representativeBinding.status === "DISCONNECTED"
      || binding.representativeBinding.externalUserId
        !== input.representativeMatrixUserId
      || binding.representativeBinding.endpointAssignmentRevision <= 0
      || binding.representativeAssignmentRevision
        !== binding.representativeBinding.endpointAssignmentRevision
      || binding.metadata.representativeAssignmentRevision
        !== binding.representativeBinding.endpointAssignmentRevision
      || virtualUser?.representativeId
        !== candidate.conversation.representativeId
      || virtualUser.kind !== "REPRESENTATIVE"
      || virtualUser.enabled !== true
    ) {
      return false;
    }
    const metadata = binding.metadata;
    if (
      metadata.directMessageOnly !== true
      || metadata.encrypted !== false
      || metadata.audienceMatrixUserId !== input.audienceMatrixUserId
      || metadata.representativeMatrixUserId !== input.representativeMatrixUserId
      || metadata.securityState !== "PENDING_REMOTE_VALIDATION"
    ) {
      return false;
    }
    await tx.conversationChannelBinding.update({
      where: { id: binding.id },
      data: {
        metadata: {
          ...metadata,
          securityState: "ACTIVE",
          verifiedAt: new Date().toISOString(),
          isolationReason: null,
        },
      },
    });
    return true;
  });
}

function isMatrixAudienceSenderAuthorized(input: {
  sender: string;
  contact: {
    id: string;
    channelUserId: string | null;
    externalUserId: string | null;
  };
  participants: Array<{
    kind: string;
    participantId: string;
    leftAt: Date | null;
    metadata: unknown;
  }>;
}) {
  const allowedSenderIds = new Set<string>();
  addMatrixSenderId(allowedSenderIds, input.contact.channelUserId);
  addMatrixSenderId(allowedSenderIds, input.contact.externalUserId);

  for (const participant of input.participants) {
    if (participant.kind !== "AUDIENCE" || participant.leftAt) continue;
    addMatrixSenderId(allowedSenderIds, participant.participantId);
    addMatrixSenderIdsFromMetadata(allowedSenderIds, participant.metadata);
  }

  return allowedSenderIds.has(input.sender);
}

function addMatrixSenderIdsFromMetadata(target: Set<string>, metadata: unknown) {
  if (!isJsonRecord(metadata)) return;
  for (const key of [
    "matrixUserId",
    "matrix_user_id",
    "audienceMatrixUserId",
    "channelUserId",
    "externalUserId",
  ]) {
    addMatrixSenderId(target, metadata[key]);
  }
  for (const key of ["matrixUserIds", "allowedSenderIds"]) {
    const values = metadata[key];
    if (!Array.isArray(values)) continue;
    for (const value of values) addMatrixSenderId(target, value);
  }
}

function addMatrixSenderId(target: Set<string>, value: unknown) {
  if (typeof value !== "string") return;
  const normalized = value.trim();
  if (normalized) target.add(normalized);
}

function isMatrixMessageOwnedBySender(
  message: { senderId: string | null; senderType: MessageSenderType },
  sender: string,
) {
  return message.senderType === MessageSenderType.AUDIENCE && message.senderId === sender;
}

function parsePrivateChannelBindingCommand(body: string): string | null {
  const match = body.match(/^(?:!|\/)bind\s+([A-Za-z0-9_-]{32,128})$/);
  return match?.[1] ?? null;
}

async function resolveMatrixProviderArrivalFence(input: {
  roomId: string;
  managedMatrixUserId: string | null;
}): Promise<MatrixProviderArrivalFence | null> {
  const currentBinding = await loadCurrentMatrixArrivalBinding(input.roomId);
  const currentFence = buildMatrixProviderArrivalFence(
    currentBinding?.representativeBinding ?? null,
  );
  if (currentFence) return currentFence;
  if (!input.managedMatrixUserId) return null;

  // A direct invite and its first content may share one homeserver
  // transaction before the conversation binding exists. Resolve the managed
  // virtual user to the representative endpoint so every event in that room
  // receives the same immutable arrival lifecycle.
  const managedTarget = await prisma.matrixVirtualUserBinding.findUnique({
    where: { matrixUserId: input.managedMatrixUserId },
    select: {
      enabled: true,
      representativeId: true,
      matrixUserId: true,
      representative: {
        select: {
          channelBindings: {
            where: { kind: RepresentativeChannelKind.MATRIX },
            take: 1,
            select: {
              id: true,
              externalUserId: true,
              endpointAssignmentRevision: true,
              endpointLifecycleRevision: true,
              desiredState: true,
            },
          },
        },
      },
    },
  });
  const representativeBinding =
    managedTarget?.representative?.channelBindings[0];
  if (
    !managedTarget?.enabled
    || !managedTarget.representativeId
    || managedTarget.matrixUserId !== input.managedMatrixUserId
    || representativeBinding?.externalUserId !== input.managedMatrixUserId
  ) return null;
  return buildMatrixProviderArrivalFence(representativeBinding);
}

async function loadCurrentMatrixArrivalBinding(roomId: string) {
  return prisma.conversationChannelBinding.findFirst({
    where: {
      kind: RepresentativeChannelKind.MATRIX,
      externalConversationId: roomId,
    },
    select: {
      id: true,
      representativeBindingId: true,
      representativeAssignmentRevision: true,
      representativeBinding: {
        select: {
          id: true,
          endpointAssignmentRevision: true,
          endpointLifecycleRevision: true,
          desiredState: true,
        },
      },
    },
  });
}

async function loadCurrentMatrixArrivalEndpointBinding(bindingId: string) {
  return prisma.representativeChannelBinding.findUnique({
    where: { id: bindingId },
    select: {
      id: true,
      endpointAssignmentRevision: true,
      endpointLifecycleRevision: true,
      desiredState: true,
    },
  });
}

function buildMatrixProviderArrivalFence(
  binding: {
    id: string;
    endpointAssignmentRevision: number;
    endpointLifecycleRevision: number;
    desiredState: ChannelDesiredState;
  } | null | undefined,
): MatrixProviderArrivalFence | null {
  if (
    !binding?.id
    || !Number.isSafeInteger(binding.endpointAssignmentRevision)
    || binding.endpointAssignmentRevision <= 0
    || !Number.isSafeInteger(binding.endpointLifecycleRevision)
    || binding.endpointLifecycleRevision <= 0
  ) return null;
  return {
    version: 1,
    representativeBindingId: binding.id,
    endpointAssignmentRevision: binding.endpointAssignmentRevision,
    endpointLifecycleRevision: binding.endpointLifecycleRevision,
    arrivedDesiredState: binding.desiredState,
  };
}

function buildMatrixProviderArrivalPayload(
  event: MatrixApplicationServiceEvent,
  arrivalFence: MatrixProviderArrivalFence | null,
): Prisma.InputJsonObject {
  const providerEvent = stripMatrixProviderArrivalFence(event);
  return {
    ...providerEvent,
    ...(arrivalFence
      ? { [matrixProviderArrivalFencePayloadKey]: arrivalFence }
      : {}),
  } as Prisma.InputJsonObject;
}

function stripMatrixProviderArrivalFence(
  event: MatrixApplicationServiceEvent,
): MatrixApplicationServiceEvent {
  const {
    [matrixProviderArrivalFencePayloadKey]: _untrustedArrivalFence,
    ...providerEvent
  } = event;
  return providerEvent;
}

function sanitizeMatrixApplicationServiceEvent(
  event: MatrixApplicationServiceEvent,
): {
  event: MatrixApplicationServiceEvent;
  privateCredentialHash: string | null;
} {
  const providerEvent = stripMatrixProviderArrivalFence(event);
  if (
    providerEvent.type !== "m.room.message"
    || !isJsonRecord(providerEvent.content)
  ) {
    return { event: providerEvent, privateCredentialHash: null };
  }
  const content = removeMatrixBindingCredentialMetadata(providerEvent.content);
  if (!isJsonRecord(content)) {
    return {
      event: { ...providerEvent, content: {} },
      privateCredentialHash: null,
    };
  }
  const sanitizedWithoutCredential = { ...providerEvent, content };
  const msgtype = content.msgtype;
  if (msgtype !== "m.text") {
    return {
      event: sanitizedWithoutCredential,
      privateCredentialHash: null,
    };
  }
  const newContent = isJsonRecord(content["m.new_content"])
    ? content["m.new_content"]
    : null;
  const candidateBodies = [
    content.body,
    newContent?.body,
  ];
  const tokens = candidateBodies.flatMap((body) => {
    if (typeof body !== "string") return [];
    const token = parsePrivateChannelBindingCommand(body.trim());
    return token ? [token] : [];
  });
  if (tokens.length === 0) {
    return {
      event: sanitizedWithoutCredential,
      privateCredentialHash: null,
    };
  }
  const token = tokens[0]!;
  const sanitizedContent = redactMatrixBindingTokens(
    content,
    new Set(tokens),
  );
  if (!isJsonRecord(sanitizedContent)) {
    return {
      event: sanitizedWithoutCredential,
      privateCredentialHash: null,
    };
  }
  return {
    event: {
      ...event,
      content: {
        ...sanitizedContent,
        body: "!bind [redacted]",
      },
    },
    privateCredentialHash:
      createHash("sha256").update(token, "utf8").digest("hex"),
  };
}

function removeMatrixBindingCredentialMetadata(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => removeMatrixBindingCredentialMetadata(item));
  }
  if (!isJsonRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== matrixBindingTokenHashContentKey)
      .map(([key, nestedValue]) => [
        key,
        removeMatrixBindingCredentialMetadata(nestedValue),
      ]),
  );
}

function redactMatrixBindingTokens(
  value: unknown,
  tokens: ReadonlySet<string>,
): unknown {
  if (typeof value === "string") {
    let redacted = value;
    for (const token of tokens) {
      redacted = redacted.split(token).join("[redacted]");
    }
    return redacted;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactMatrixBindingTokens(item, tokens));
  }
  if (!isJsonRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, nestedValue]) => {
      const redactedKey = redactMatrixBindingTokens(key, tokens);
      return [
        typeof redactedKey === "string" ? redactedKey : key,
        redactMatrixBindingTokens(nestedValue, tokens),
      ];
    }),
  );
}

function matrixHomeserverFromUserId(matrixUserId: string): string {
  return matrixServerNameFromUserId(matrixUserId);
}

export function readConversationGenerationRuntimeOutcome(
  contextSnapshot: unknown,
): ConversationGenerationRuntimeOutcome | undefined {
  if (!isJsonRecord(contextSnapshot)) return undefined;
  const outcome = contextSnapshot.runtimeOutcome;
  if (
    !isJsonRecord(outcome)
    || outcome.version !== 1
    || (outcome.mode !== "model" && outcome.mode !== "fallback")
  ) {
    return undefined;
  }
  if (outcome.mode === "model") {
    return {
      mode: "model",
      ...(outcome.verifiedToolEvidence === true
        ? { verifiedToolEvidence: true }
        : {}),
    };
  }

  const fallbackReason =
    outcome.fallbackReason === "model_unavailable"
    || outcome.fallbackReason === "provider_failed"
    || outcome.fallbackReason === "policy_fallback"
      ? outcome.fallbackReason
      : undefined;
  return {
    mode: "fallback",
    ...(fallbackReason ? { fallbackReason } : {}),
  };
}

function isSameConversationRecallMessage(content: unknown) {
  return isJsonRecord(content)
    && content.intent === "conversation_recent_recall";
}

function isUnverifiedToolFallbackMessage(content: unknown, text?: string | null) {
  return (
    isJsonRecord(content)
    && content.intent === "turn_plan_v3_stable_general_fallback"
  ) || Boolean(text?.startsWith(legacyUnverifiedToolFallbackPrefix));
}

const legacyUnverifiedToolFallbackPrefix =
  "来源说明：外部工具本轮未执行，以下内容由通用模型根据已有知识概括；未核验相关项目或仓库的最新内容，也未引用已授权知识或记忆。";

function stripLegacyUnverifiedToolFallbackPrefix(text: string) {
  return text.startsWith(legacyUnverifiedToolFallbackPrefix)
    ? text.slice(legacyUnverifiedToolFallbackPrefix.length).replace(/^\s+/u, "")
    : text;
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deterministicConversationAuditId(prefix: string, source: string) {
  const digest = createHash("sha256")
    .update(`${prefix}:${source}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `audit_${prefix}_${digest}`;
}

function readDeliveredMaterialsFromTurnTrace(value: unknown): Array<{
  id: string;
  title: string;
  url: string;
}> {
  if (!isJsonRecord(value) || !isJsonRecord(value.turnTrace)) return [];
  const actions = value.turnTrace.actions;
  if (!Array.isArray(actions)) return [];
  const materials = actions.flatMap((action) => {
    if (!isJsonRecord(action) || action.kind !== "deliver_public_material") return [];
    const execution = isJsonRecord(action.execution) ? action.execution : null;
    const output = execution && isJsonRecord(execution.output) ? execution.output : null;
    const candidates = output && Array.isArray(output.materials) ? output.materials : [];
    return candidates.flatMap((candidate) => {
      if (
        !isJsonRecord(candidate)
        || typeof candidate.id !== "string"
        || typeof candidate.title !== "string"
        || typeof candidate.url !== "string"
      ) {
        return [];
      }
      return [{ id: candidate.id, title: candidate.title, url: candidate.url }];
    });
  });
  return [...new Map(materials.map((material) => [material.id, material])).values()];
}

function isNeedsHumanDeliveryAuthorized(
  content: unknown,
  generationRunId: string,
): boolean {
  if (!isJsonRecord(content)) return false;
  const deliveryControl = content.deliveryControl;
  return (
    isJsonRecord(deliveryControl)
    && deliveryControl.allowNeedsHuman === true
    && deliveryControl.generationRunId === generationRunId
  );
}

export function isSourceIndependentDeliveryAuthorized(
  content: unknown,
  generationRunId: string,
): boolean {
  if (!isJsonRecord(content)) return false;
  const deliveryControl = content.deliveryControl;
  return (
    isJsonRecord(deliveryControl)
    && deliveryControl.sourceIndependentDelivery === true
    && deliveryControl.generationRunId === generationRunId
    && (
      deliveryControl.evidenceIndependentSystemFailure === true
      || deliveryControl.sourceIndependentPublicRecovery === true
    )
  );
}

export function shouldFailOpenMemoryUseForSourceIndependentResponse(input: {
  evidenceIndependentSystemFailure: boolean;
  sourceIndependentPublicRecovery: boolean;
  memoryUseOutcome?: "completed" | "generation_failed";
}) {
  return input.evidenceIndependentSystemFailure
    || (
      input.sourceIndependentPublicRecovery
      && typeof input.memoryUseOutcome === "undefined"
    );
}

function buildDemoInboxSnapshot(representativeSlug: string): ConversationInboxSnapshot {
  return {
    representative: {
      id: "demo-representative",
      slug: representativeSlug,
      displayName: "Delegate Product Representative",
      timeZone: "UTC",
    },
    metrics: { unread: 3, needsHuman: 1, humanActive: 1, failed: 0, pending: 1, activeLeads: 2 },
    conversations: [
      {
        id: "demo-conversation-alex",
        contactName: "Alex Chen",
        contactHandle: "alex@example.com",
        channel: "matrix",
        state: "needs_human",
        episodeState: "needs_human",
        isPaid: true,
        unreadCount: 2,
        lastMessage: "Could we schedule a short call to discuss the partnership?",
        lastMessageAt: "2026-07-16T06:42:00.000Z",
        lastSenderType: "audience",
        needsHuman: true,
      },
      {
        id: "demo-conversation-mina",
        contactName: "Mina / Acme",
        channel: "web",
        state: "human_active",
        episodeState: "human_active",
        assignedOperatorName: "Neo",
        isPaid: true,
        unreadCount: 1,
        lastMessage: "Our budget is confirmed. Please send the final scope.",
        lastMessageAt: "2026-07-16T05:18:00.000Z",
        lastSenderType: "audience",
        needsHuman: true,
      },
      {
        id: "demo-conversation-visitor",
        contactName: "Visitor #184",
        channel: "web",
        state: "waiting_user",
        episodeState: "waiting_user",
        isPaid: false,
        unreadCount: 0,
        lastMessage: "I can help explain the available service packages.",
        lastMessageAt: "2026-07-16T03:52:00.000Z",
        lastSenderType: "representative",
        needsHuman: false,
      },
    ],
    pending: [
      {
        id: "demo-handoff-alex",
        conversationId: "demo-conversation-alex",
        contactName: "Alex Chen",
        reason: "Partnership follow-up",
        summary: "Requested a short call to discuss partnership scope.",
        priority: 80,
        status: "open",
        createdAt: "2026-07-16T06:42:00.000Z",
      },
    ],
    leads: [
      {
        id: "demo-lead-alex",
        conversationId: "demo-conversation-alex",
        contactName: "Alex Chen",
        title: "Alex Chen · partnership",
        summary: "Qualified partnership inquiry.",
        kind: "collaboration",
        status: "qualified",
        priority: 80,
        updatedAt: "2026-07-16T06:42:00.000Z",
      },
      {
        id: "demo-lead-mina",
        conversationId: "demo-conversation-mina",
        contactName: "Mina / Acme",
        title: "Mina / Acme · quote",
        kind: "pricing",
        status: "following_up",
        priority: 70,
        assignedOperatorName: "Neo",
        updatedAt: "2026-07-16T05:18:00.000Z",
      },
    ],
  };
}

function buildDemoConversationDetail(
  representativeSlug: string,
  conversationId: string,
): ConversationDetailSnapshot {
  const inbox = buildDemoInboxSnapshot(representativeSlug);
  const item = inbox.conversations.find((conversation) => conversation.id === conversationId) ?? inbox.conversations[0]!;
  return {
    id: item.id,
    contact: {
      id: `contact-${item.id}`,
      displayName: item.contactName,
      ...(item.contactHandle ? { username: item.contactHandle } : {}),
      stage: item.needsHuman ? "qualified" : "new",
      role: "partner",
      isPaid: item.isPaid,
    },
    representative: {
      slug: representativeSlug,
      displayName: inbox.representative.displayName,
    },
    channel: item.channel,
    state: item.state,
    episode: { id: `episode-${item.id}`, sequence: 2, status: item.episodeState, representativeVersion: 3 },
    ...(item.assignedOperatorName
      ? { assignment: { operatorId: "demo-operator", operatorName: item.assignedOperatorName } }
      : {}),
    messages: [
      {
        id: "demo-message-1",
        senderType: "audience",
        senderDisplayName: item.contactName,
        text: "We are evaluating Delegate for our partner support workflow.",
        status: "sent",
        createdAt: "2026-07-16T05:55:00.000Z",
        citations: [],
        attachments: [],
      },
      {
        id: "demo-message-2",
        senderType: "representative",
        senderDisplayName: inbox.representative.displayName,
        text: "Delegate can combine a public representative, governed knowledge, and explicit human handoff in one workflow.",
        status: "sent",
        createdAt: "2026-07-16T05:55:08.000Z",
        citations: [
          {
            title: "Delegate service overview",
            excerpt: "Public-facing representatives operate inside explicit knowledge and action boundaries.",
          },
        ],
        attachments: [],
      },
      {
        id: "demo-message-3",
        senderType: "audience",
        senderDisplayName: item.contactName,
        text: item.lastMessage,
        status: "sent",
        createdAt: item.lastMessageAt,
        citations: [],
        attachments: [],
      },
    ],
    runs: [
      {
        id: "demo-run-1",
        status: item.needsHuman ? "waiting_human" : "completed",
        model: "gpt-5-mini",
        createdAt: item.lastMessageAt,
      },
    ],
    tasks: [],
    notes: [],
  };
}

function countRepresentativeSkillIssues(links: Array<{
  skillPack: { source: string };
  workspaceInstall: {
    status: string;
    reviewStatus: string;
    releases: Array<{
      capabilityTags: Prisma.JsonValue;
      executesCode: boolean;
      registryTrustEligible: boolean;
      signatureStatus: string;
    }>;
  } | null;
  mcpBindings: Array<{ enabled: boolean }>;
}>): number {
  return links.filter((link) => {
    const installedRelease = link.workspaceInstall?.releases[0];
    if (
      !link.workspaceInstall
      || !installedRelease
      || !isWorkspaceSkillReleaseRuntimeTrusted({
        source: link.skillPack.source,
        executesCode: installedRelease.executesCode,
        registryTrustEligible: installedRelease.registryTrustEligible,
        signatureStatus: installedRelease.signatureStatus,
      })
    ) return true;
    if (link.workspaceInstall.status === "ARCHIVED") return true;
    if (link.workspaceInstall.reviewStatus !== "APPROVED" && link.workspaceInstall.status !== "UPDATE_AVAILABLE") return true;
    const tags = Array.isArray(installedRelease.capabilityTags)
      ? installedRelease.capabilityTags.filter((tag): tag is string => typeof tag === "string").map((tag) => tag.toLowerCase())
      : [];
    const requiresMcp = tags.some((tag) => tag === "mcp" || tag.startsWith("mcp-") || tag.endsWith("-mcp"));
    return requiresMcp && !link.mcpBindings.some((binding) => binding.enabled);
  }).length;
}

export function buildRepresentativeReadiness(input: {
  agentBehavior?: unknown;
  displayName: string;
  roleSummary: string;
  tone: string;
  publicMode: boolean;
  humanInLoop: boolean;
  handoffPrompt: string;
  knowledgeCount: number;
  knowledgeBlocked?: boolean;
  knowledgePackItemCount: number;
  channelCount: number;
  enabledSkillCount: number;
  skillIssueCount: number;
}): RepresentativeOperationsSnapshot["readiness"] {
  const supportedPolicy = supportsPublicationPolicy(input.agentBehavior);
  return [
    {
      id: "identity",
      label: "Identity and role",
      complete: Boolean(input.displayName.trim() && input.roleSummary.trim() && input.tone.trim()),
      detail: "Name, role summary, and response tone are configured.",
    },
    {
      id: "answer_policy",
      label: "Answer policy",
      complete: supportedPolicy,
      detail: supportedPolicy
        ? "The answer policy is supported."
        : "Review the answer policy in Identity & voice. Publishing requires general answers and public lookups. For specialty evidence, choose materials first or general explanations.",
    },
    {
      id: "knowledge",
      label: "Knowledge scope",
      complete: !input.knowledgeBlocked && (input.knowledgeCount > 0 || input.knowledgePackItemCount > 0),
      detail: "At least one reviewed source or knowledge pack is available.",
    },
    {
      id: "handoff",
      label: "Human handoff",
      complete: !input.humanInLoop || Boolean(input.handoffPrompt.trim()),
      detail: "The owner intervention path is explicit.",
    },
    {
      id: "skills",
      label: "Skills and tools",
      complete: input.skillIssueCount === 0,
      detail: input.skillIssueCount
        ? `${input.skillIssueCount} enabled skill binding(s) have unresolved governance or connection requirements.`
        : `${input.enabledSkillCount} enabled skill binding(s) satisfy the current governance checks.`,
    },
    {
      id: "channel",
      label: "Published channel",
      complete: input.channelCount > 0 || input.publicMode,
      detail: "At least one public or connected channel is enabled.",
    },
  ];
}

function buildDemoRepresentativeOperations(representativeSlug: string): RepresentativeOperationsSnapshot {
  return {
    representative: {
      id: "demo-representative",
      slug: representativeSlug,
      displayName: "Delegate Product Representative",
      roleSummary: "Explains Delegate, qualifies requests, and escalates high-value conversations.",
      lifecycleState: "published",
      publicMode: true,
      activeVersion: 3,
      timeZone: "UTC",
      updatedAt: "2026-07-16T06:00:00.000Z",
    },
    readiness: buildRepresentativeReadiness({
      displayName: "Delegate Product Representative",
      roleSummary: "Product representative",
      tone: "Clear and direct",
      publicMode: true,
      humanInLoop: true,
      handoffPrompt: "Offer a human introduction when intent is qualified.",
      knowledgeCount: 12,
      knowledgePackItemCount: 5,
      channelCount: 3,
      enabledSkillCount: 2,
      skillIssueCount: 0,
    }),
    channels: [
      { kind: "web", status: "connected", externalUserId: `/reps/${representativeSlug}` },
      { kind: "matrix", status: "ready", externalUserId: "@_delegate_rep_demo:delegate.local" },
      { kind: "telegram", status: "connected", externalUserId: "@delegate_demo_bot" },
    ],
    versions: [
      {
        id: "version-3",
        versionNumber: 3,
        changeSummary: "Clarified service boundaries and handoff policy.",
        publishedBy: "Neo",
        publishedAt: "2026-07-16T05:42:00.000Z",
        active: true,
      },
      {
        id: "version-2",
        versionNumber: 2,
        changeSummary: "Added reviewed product knowledge.",
        publishedBy: "Neo",
        publishedAt: "2026-07-12T03:10:00.000Z",
        active: false,
      },
    ],
    metrics: { conversations: 18, knowledgeAssets: 12, enabledSkills: 6, openHandoffs: 2 },
  };
}

function countKnowledgePackItems(
  knowledgePack: { faq: Prisma.JsonValue; materials: Prisma.JsonValue; policies: Prisma.JsonValue } | null,
): number {
  if (!knowledgePack) return 0;
  return [knowledgePack.faq, knowledgePack.materials, knowledgePack.policies].reduce<number>(
    (total, value) => total + (Array.isArray(value) ? value.length : 0),
    0,
  );
}
