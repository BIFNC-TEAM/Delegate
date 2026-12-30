import { publishedAssetVisibilities, taskKnowledgeFilter } from "./workspace/public-knowledge";
import { createHash } from "node:crypto";
import { z } from "zod";

import {
  ConversationEpisodeStatus,
  GovernedMemoryStatus,
  MemoryCandidateStatus,
  MemoryPolicyDecisionOutcome,
  MemoryProjectionLane,
  MemoryProjectionStatus,
  MemorySafetyClass,
  MemorySourceKind,
  MemoryScope,
  MemoryUseRunStatus,
  MemoryUseSourceKind,
  MessageDeliveryStatus,
  MessageSenderType,
  Prisma,
  RepresentativeChannelKind,
  type PrismaClient,
} from "@prisma/client";

import { prisma } from "./prisma";
import { workbenchRetrievalScope } from "./workbench-retrieval";
import { hasCurrentMemoryChannelDisclosureForMessage } from "./memory-disclosure";
import { resolveContactMemorySharingEligibility } from "./memory-extraction";
import {
  lockAndResolveExactMessageIdentityEvidence,
  type ExactMessageIdentityEvidence,
} from "./contact-memory-source-evidence";
import { lockContactSharedMemoryCoordinate } from "./memory-governance";
import {
  type ContactChannelMemoryForgetBoundarySnapshot,
  isContactChannelMemorySourceAfterForgetBoundary,
  loadLatestContactChannelMemoryForgetBoundary,
  lockContactChannelMemoryCoordinate,
} from "./memory-forget-boundary";
import { runWithPrismaWriteConflictRetry } from "./prisma-write-conflict-retry";

type MemoryUseTransaction = Prisma.TransactionClient;

type MemoryRecallPolicy = {
  revision: number;
  longTermMemoryEnabled: boolean;
  contactMemoryEnabled: boolean;
  contactMemoryCrossChannelEnabled: boolean;
  representativeExperienceEnabled: boolean;
  webRecallEnabled: boolean;
  matrixRecallEnabled: boolean;
  telegramRecallEnabled: boolean;
};

const maximumOpaqueIdLength = 191;
const maximumSearchHits = 100;
const maximumUnmappedCandidates = 10_000;
const sha256Pattern = /^[0-9a-f]{64}$/u;
const opaqueIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,190}$/u;

export const memoryUseDegradationReasonCodes = [
  "memory_recall_query_blocked",
  "memory_recall_provider_unavailable",
  "memory_recall_partial",
  "memory_recall_source_changed",
  "memory_context_budget_excluded",
] as const;

export const memoryUseFailureReasonCodes = [
  "memory_generation_failed",
  "memory_ledger_failed",
  "memory_output_invalid",
] as const;

export const memoryUseCancellationReasonCodes = [
  "memory_generation_canceled",
  "memory_handoff_canceled",
] as const;

export type MemoryUseDegradationReasonCode =
  (typeof memoryUseDegradationReasonCodes)[number];
export type MemoryUseFailureReasonCode =
  (typeof memoryUseFailureReasonCodes)[number];
export type MemoryUseCancellationReasonCode =
  (typeof memoryUseCancellationReasonCodes)[number];

const degradationReasonCodeSet = new Set<string>(memoryUseDegradationReasonCodes);
const failureReasonCodeSet = new Set<string>(memoryUseFailureReasonCodes);
const cancellationReasonCodeSet = new Set<string>(memoryUseCancellationReasonCodes);

const terminalRunStatuses = new Set<MemoryUseRunStatus>([
  MemoryUseRunStatus.COMPLETED,
  MemoryUseRunStatus.DEGRADED,
  MemoryUseRunStatus.FAILED,
  MemoryUseRunStatus.CANCELED,
]);

export type MemoryUseExecutionOptions = {
  client?: PrismaClient;
  now?: () => Date;
};

export type MemoryUseDeliveryRevalidationResult =
  | {
      authorized: true;
      checkedItemCount: number;
    }
  | {
      authorized: false;
      checkedItemCount: number;
      reasonCode: "memory_use_delivery_source_revoked";
    };

export type MemoryUseExecutionErrorCode =
  | "memory_use_invalid_input"
  | "memory_use_generation_not_found"
  | "memory_use_run_not_found"
  | "memory_use_scope_conflict"
  | "memory_use_state_conflict"
  | "memory_use_output_not_ready"
  | "memory_use_source_rejected";

export class MemoryUseExecutionError extends Error {
  constructor(
    readonly code: MemoryUseExecutionErrorCode,
    message: string,
    readonly statusCode: 400 | 404 | 409,
  ) {
    super(message);
    this.name = "MemoryUseExecutionError";
  }
}

export type MemoryUseRunSnapshot = {
  id: string;
  generationRunId: string;
  representativeId: string;
  conversationId: string;
  contactId: string;
  sourceChannel: RepresentativeChannelKind;
  representativeVersionId: string;
  inputMessageId: string;
  outputMessageId: string | null;
  status: MemoryUseRunStatus;
  reasonCode: string | null;
  searchedCount: number;
  scopePassedCount: number;
  safetyPassedCount: number;
  injectedCount: number;
  citedCount: number;
  displayedCount: number;
  unmappedCandidateCount: number;
  startedAt: Date;
  completedAt: Date | null;
};

export type StartOrReuseMemoryUseRunInput = {
  generationRunId: string;
  sourceChannel: RepresentativeChannelKind | "web" | "matrix" | "telegram";
};

export type GovernedMemorySearchHit = {
  sourceKind:
    | typeof MemoryUseSourceKind.CONTACT_MEMORY
    | typeof MemoryUseSourceKind.REPRESENTATIVE_EXPERIENCE;
  projectionItemId: string;
  searchRank?: number;
  searchScore?: number;
};

export type PublicKnowledgeSearchHit = {
  sourceKind: typeof MemoryUseSourceKind.PUBLIC_KNOWLEDGE;
  publicKnowledgeProjectionId: string;
  searchRank?: number;
  searchScore?: number;
};

export type MemoryUseSearchHit =
  | GovernedMemorySearchHit
  | PublicKnowledgeSearchHit;

export type RecordMemoryUseSearchHitsInput = {
  useRunId: string;
  hits: MemoryUseSearchHit[];
  /**
   * Absolute cumulative count observed by the caller, not a delta. Keeping
   * this value monotonic makes a retried search batch idempotent without ever
   * persisting an unknown source identifier.
   */
  observedUnmappedCandidateCount?: number;
};

export type RecordMemoryUseSearchHitsResult = {
  run: MemoryUseRunSnapshot;
  /** Server-internal mapping coordinates; never expose through public DTOs. */
  eligibleItems: Array<
    | {
        memoryUseItemId: string;
        sourceKind:
          | typeof MemoryUseSourceKind.CONTACT_MEMORY
          | typeof MemoryUseSourceKind.REPRESENTATIVE_EXPERIENCE;
        projectionItemId: string;
      }
    | {
        memoryUseItemId: string;
        sourceKind: typeof MemoryUseSourceKind.PUBLIC_KNOWLEDGE;
        publicKnowledgeProjectionId: string;
      }
  >;
  anonymousRejectedCount: number;
};

export type PublicKnowledgeBatchInput = {
  hits: PublicKnowledgeSearchHit[];
  observedUnmappedCandidateCount?: number;
  degradationReason?: MemoryUseDegradationReasonCode;
};

export type FinalizeMemoryUseGenerationInput = {
  useRunId: string;
  outputMessageId: string;
  injectedItemIds: string[];
  citedItemIds: string[];
};

export type FinalizeMemoryUseGenerationResult = {
  run: MemoryUseRunSnapshot;
  deliveryReadyCitations: Array<{
    memoryUseItemId: string;
    sourceKind: MemoryUseSourceKind;
  }>;
  webPublicKnowledge?: WebPublicKnowledgeGrant;
};

export const webPublicKnowledgeDeliveryProofSchema = z.object({
  version: z.literal(1), generationRunId: z.string(), conversationId: z.string(), outputMessageId: z.string(), bodyHash: z.string(),
  grant: z.object({
    useRunId: z.string(),
    items: z.array(z.object({ id: z.string(), projectionId: z.string(), assetId: z.string(), contentHash: z.string() })).min(1),
  }),
});
export type WebPublicKnowledgeGrant = z.infer<typeof webPublicKnowledgeDeliveryProofSchema>["grant"];

type PublicKnowledgeCheckOptions = {
  lockPublicKnowledge?: true;
  authorizedWebKnowledge?: WebPublicKnowledgeGrant | undefined;
};

export type MarkMemoryUseItemsDisplayedInput = {
  useRunId: string;
  displayedItemIds: string[];
};

export async function startOrReuseMemoryUseRun(
  input: StartOrReuseMemoryUseRunInput,
  options: MemoryUseExecutionOptions = {},
): Promise<{ replayed: boolean; run: MemoryUseRunSnapshot }> {
  const client = options.client ?? prisma;
  return runWithPrismaWriteConflictRetry(() =>
    client.$transaction((tx) =>
      startOrReuseMemoryUseRunInTransaction(tx, input, options.now?.() ?? new Date()),
    ),
  );
}

export async function startOrReuseMemoryUseRunInTransaction(
  tx: MemoryUseTransaction,
  input: StartOrReuseMemoryUseRunInput,
  occurredAt = new Date(),
): Promise<{ replayed: boolean; run: MemoryUseRunSnapshot }> {
  const generationRunId = requiredOpaqueId(input.generationRunId, "generationRunId");
  const sourceChannel = normalizeSourceChannel(input.sourceChannel);

  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${generationRunId}))`;
  await tx.$executeRaw`SELECT "id" FROM "GenerationRun" WHERE "id" = ${generationRunId} FOR SHARE`;
  const generation = await tx.generationRun.findUnique({
    where: { id: generationRunId },
    select: {
      id: true,
      conversationId: true,
      episodeId: true,
      inputMessageId: true,
      representativeVersionId: true,
      conversation: {
        select: {
          representativeId: true,
          contactId: true,
          sourceChannel: true,
          activeEpisodeId: true,
          representative: { select: { activeVersionId: true } },
        },
      },
      inputMessage: {
        select: {
          id: true,
          conversationId: true,
          channelBinding: { select: { kind: true } },
        },
      },
      representativeVersion: {
        select: { id: true, representativeId: true, status: true },
      },
      episode: {
        select: {
          id: true,
          conversationId: true,
          representativeVersionId: true,
          status: true,
        },
      },
    },
  });
  if (!generation) {
    throw new MemoryUseExecutionError(
      "memory_use_generation_not_found",
      "Generation run was not found.",
      404,
    );
  }

  const representativeVersionId = generation.representativeVersionId;
  const generationChannel = resolveGenerationChannel(generation);
  if (
    !representativeVersionId
    || !generation.representativeVersion
    || generation.representativeVersion.id !== representativeVersionId
    || generation.representativeVersion.representativeId
      !== generation.conversation.representativeId
    || generation.representativeVersion.status !== "PUBLISHED"
    || !generationPinsRepresentativeVersion(generation, representativeVersionId)
    || generation.inputMessage.id !== generation.inputMessageId
    || generation.inputMessage.conversationId !== generation.conversationId
    || generationChannel !== sourceChannel
  ) {
    throw new MemoryUseExecutionError(
      "memory_use_scope_conflict",
      "Generation run is not pinned to its representative, episode, conversation, message, and channel scope.",
      409,
    );
  }

  await lockMemoryUseSharedSourceFence(tx, {
    representativeId: generation.conversation.representativeId,
    contactId: generation.conversation.contactId,
    conversationId: generation.conversationId,
    inputMessageId: generation.inputMessageId,
    sourceChannel,
  });
  await lockContactChannelMemoryCoordinate(tx, {
    representativeId: generation.conversation.representativeId,
    contactId: generation.conversation.contactId,
    sourceChannel,
  });

  const existing = await tx.memoryUseRun.findFirst({
    where: { generationRunId },
    select: memoryUseRunSnapshotSelect,
  });
  if (existing) {
    assertRunCoordinates(existing, {
      generationRunId,
      representativeId: generation.conversation.representativeId,
      conversationId: generation.conversationId,
      contactId: generation.conversation.contactId,
      sourceChannel,
      representativeVersionId,
      inputMessageId: generation.inputMessageId,
    });
    return { replayed: true, run: toRunSnapshot(existing) };
  }

  const created = await tx.memoryUseRun.create({
    data: {
      generationRunId,
      representativeId: generation.conversation.representativeId,
      conversationId: generation.conversationId,
      contactId: generation.conversation.contactId,
      sourceChannel,
      representativeVersionId,
      inputMessageId: generation.inputMessageId,
      idempotencyKey: `generation:${generationRunId}`,
      startedAt: occurredAt,
    },
    select: memoryUseRunSnapshotSelect,
  });
  return { replayed: false, run: toRunSnapshot(created) };
}

export async function recordMemoryUseSearchHits(
  input: RecordMemoryUseSearchHitsInput,
  options: MemoryUseExecutionOptions = {},
): Promise<RecordMemoryUseSearchHitsResult> {
  const client = options.client ?? prisma;
  return runWithPrismaWriteConflictRetry(() =>
    client.$transaction((tx) =>
      recordMemoryUseSearchHitsInTransaction(tx, input, options.now?.() ?? new Date()),
    ),
  );
}

export async function recordMemoryUseSearchHitsInTransaction(
  tx: MemoryUseTransaction,
  input: RecordMemoryUseSearchHitsInput,
  occurredAt = new Date(),
  options: { checkCurrentPublicAssets?: boolean } = {},
): Promise<RecordMemoryUseSearchHitsResult> {
  const useRunId = requiredOpaqueId(input.useRunId, "useRunId");
  const hits = validateSearchHits(input.hits);
  const observedUnmappedCandidateCount = boundedInteger(
    input.observedUnmappedCandidateCount ?? 0,
    "observedUnmappedCandidateCount",
    0,
    maximumUnmappedCandidates,
  );
  await lockGenerationBeforeLedgerWrite(tx, useRunId);
  const run = await lockAndLoadRun(tx, useRunId);
  assertRunOpen(run);
  await assertRunStillCurrent(tx, run);
  const sharedSourceEvidence = await lockMemoryUseSharedSourceFence(tx, run);
  await lockContactChannelMemoryCoordinate(tx, {
    representativeId: run.representativeId,
    contactId: run.contactId,
    sourceChannel: run.sourceChannel,
  });

  const governedIds = hits
    .filter((hit): hit is GovernedMemorySearchHit =>
      hit.sourceKind !== MemoryUseSourceKind.PUBLIC_KNOWLEDGE)
    .map((hit) => hit.projectionItemId);
  const publicIds = hits
    .filter((hit): hit is PublicKnowledgeSearchHit =>
      hit.sourceKind === MemoryUseSourceKind.PUBLIC_KNOWLEDGE)
    .map((hit) => hit.publicKnowledgeProjectionId);

  const forgetBoundary = await loadLatestContactChannelMemoryForgetBoundary(
    tx,
    {
      representativeId: run.representativeId,
      contactId: run.contactId,
      sourceChannel: run.sourceChannel,
    },
  );
  const inputMessage = forgetBoundary
    ? await tx.message.findUnique({
        where: { id: run.inputMessageId },
        select: { memoryIngressOrdinal: true },
      })
    : null;

  const [governedRows, publicRows, policy, disclosureAllowed] = await Promise.all([
    loadGovernedProjectionSources(tx, governedIds),
    loadPublicProjectionSources(tx, publicIds),
    tx.representativeMemoryPolicy.findUnique({
      where: { representativeId: run.representativeId },
      select: {
        revision: true,
        longTermMemoryEnabled: true,
        contactMemoryEnabled: true,
        contactMemoryCrossChannelEnabled: true,
        representativeExperienceEnabled: true,
        webRecallEnabled: true,
        matrixRecallEnabled: true,
        telegramRecallEnabled: true,
      },
    }),
    hasCurrentMemoryChannelDisclosureForMessage(tx, {
      representativeId: run.representativeId,
      contactId: run.contactId,
      conversationId: run.conversationId,
      messageId: run.inputMessageId,
      channel: run.sourceChannel.toLowerCase() as "web" | "matrix" | "telegram",
      capability: "recall",
    }),
  ]);
  const sharedAudienceIdentityId = await resolveSharedRecallAudienceIdentityId(
    tx,
    run,
    policy,
    sharedSourceEvidence,
  );
  const governedById = new Map(governedRows.map((row) => [row.id, row]));
  const publicById = new Map(publicRows.map((row) => [row.id, row]));
  const release = publicRows.length
    ? await currentPublicRelease(tx, run) : undefined;
  const currentAssets = (options.checkCurrentPublicAssets || release !== undefined) && release !== null
    ? await loadPublicAssetPermissions(tx, run, publicRows)
    : undefined;
  let anonymousRejectedCount = 0;
  const eligibleItems: RecordMemoryUseSearchHitsResult["eligibleItems"] = [];

  for (const hit of hits) {
    if (hit.sourceKind === MemoryUseSourceKind.PUBLIC_KNOWLEDGE) {
      const source = publicById.get(hit.publicKnowledgeProjectionId);
      if (!source || !publicSourceMatchesRun(source, run) || !releaseAllows(release, source)
        || (currentAssets && source.sourceKind === "KNOWLEDGE_ASSET"
          && (!source.knowledgeAssetId || !currentAssets.get(source.knowledgeAssetId)))) {
        anonymousRejectedCount += 1;
        continue;
      }
      const item = await upsertSearchItem(tx, {
        run,
        itemKey: searchItemKey(hit.sourceKind, source.id),
        sourceKind: hit.sourceKind,
        publicKnowledgeProjectionId: source.id,
        contentHash: source.contentHash,
        searchRank: hit.searchRank ?? null,
        searchScore: hit.searchScore ?? null,
        scopePassed: true,
        safetyPassed: true,
        rejectionReasonCode: null,
        occurredAt,
      });
      if (item.safetyPassedAt) {
        eligibleItems.push({
          memoryUseItemId: item.id,
          sourceKind: MemoryUseSourceKind.PUBLIC_KNOWLEDGE,
          publicKnowledgeProjectionId: source.id,
        });
      }
      continue;
    }

    const source = governedById.get(hit.projectionItemId);
    if (!source || !governedSourceMatchesScope(
      source,
      run,
      hit.sourceKind,
      sharedAudienceIdentityId,
    )) {
      anonymousRejectedCount += 1;
      continue;
    }
    const safety = governedSourceSafety(
      source,
      run,
      policy,
      disclosureAllowed,
      sharedAudienceIdentityId,
      forgetBoundary,
      inputMessage?.memoryIngressOrdinal ?? null,
      occurredAt,
    );
    const item = await upsertSearchItem(tx, {
      run,
      itemKey: searchItemKey(hit.sourceKind, source.id),
      sourceKind: hit.sourceKind,
      memoryScope: source.memoryVersion.scope,
      memoryVersionId: source.memoryVersion.id,
      projectionItemId: source.id,
      contentHash: source.contentHash,
      searchRank: hit.searchRank ?? null,
      searchScore: hit.searchScore ?? null,
      scopePassed: true,
      safetyPassed: safety.passed,
      rejectionReasonCode: safety.reasonCode,
      occurredAt,
    });
    if (item.safetyPassedAt) {
      eligibleItems.push({
        memoryUseItemId: item.id,
        sourceKind: hit.sourceKind,
        projectionItemId: source.id,
      });
    }
  }

  const nextUnmappedCount = Math.max(
    run.unmappedCandidateCount,
    observedUnmappedCandidateCount,
    anonymousRejectedCount,
  );
  if (nextUnmappedCount !== run.unmappedCandidateCount) {
    await tx.memoryUseUnmappedObservation.createMany({
      data: [{
        useRunId: run.id,
        representativeId: run.representativeId,
        observationKey: createHash("sha256")
          .update(`unmapped:${nextUnmappedCount}`)
          .digest("hex"),
        candidateCount: nextUnmappedCount,
        createdAt: occurredAt,
      }],
      skipDuplicates: true,
    });
  }

  return {
    run: await loadRunSnapshot(tx, run.id),
    eligibleItems,
    anonymousRejectedCount,
  };
}

export async function finalizeMemoryUseGeneration(
  input: FinalizeMemoryUseGenerationInput,
  options: MemoryUseExecutionOptions = {},
): Promise<FinalizeMemoryUseGenerationResult> {
  const client = options.client ?? prisma;
  return runWithPrismaWriteConflictRetry(() =>
    client.$transaction((tx) =>
      finalizeMemoryUseGenerationInTransaction(tx, input, options.now?.() ?? new Date()),
    ),
  );
}

/**
 * Intended for conversation-platform after it creates the output Message and
 * binds GenerationRun.outputMessageId on the same Prisma transaction. This
 * helper derives and creates MessageCitation rows itself. Any validation
 * failure rolls all of those writes back together with the use-ledger stages.
 */
export async function finalizeMemoryUseGenerationInTransaction(
  tx: MemoryUseTransaction,
  input: FinalizeMemoryUseGenerationInput,
  occurredAt = new Date(),
  options: { lockPublicKnowledge?: true } = {},
): Promise<FinalizeMemoryUseGenerationResult> {
  const useRunId = requiredOpaqueId(input.useRunId, "useRunId");
  const outputMessageId = requiredOpaqueId(input.outputMessageId, "outputMessageId");
  const injectedItemIds = uniqueOpaqueIds(input.injectedItemIds, "injectedItemIds");
  const citedItemIds = uniqueOpaqueIds(input.citedItemIds, "citedItemIds");
  const injectedSet = new Set(injectedItemIds);
  if (citedItemIds.some((id) => !injectedSet.has(id))) {
    throw invalidInput("Every cited item must also be injected.");
  }

  await lockGenerationBeforeLedgerWrite(tx, useRunId);
  const run = await lockAndLoadRun(tx, useRunId);
  if (run.status === MemoryUseRunStatus.COMPLETED) {
    return replayCompletedFinalization(tx, run, {
      outputMessageId,
      injectedItemIds,
      citedItemIds,
    });
  }
  assertRunOpen(run);
  await assertRunStillCurrent(tx, run);
  const sharedSourceEvidence = await lockMemoryUseSharedSourceFence(tx, run);
  await lockContactChannelMemoryCoordinate(tx, {
    representativeId: run.representativeId,
    contactId: run.contactId,
    sourceChannel: run.sourceChannel,
  });

  const outputMessage = await tx.message.findUnique({
    where: { id: outputMessageId },
    select: {
      id: true,
      conversationId: true,
      senderType: true,
      deliveryStatus: true,
    },
  });
  if (
    !outputMessage
    || outputMessage.conversationId !== run.conversationId
    || outputMessage.senderType !== MessageSenderType.REPRESENTATIVE
    || new Set<MessageDeliveryStatus>([
      MessageDeliveryStatus.ACCEPTED,
      MessageDeliveryStatus.QUEUED,
      MessageDeliveryStatus.PROCESSING,
      MessageDeliveryStatus.SENT,
    ]).has(outputMessage.deliveryStatus) === false
  ) {
    throw new MemoryUseExecutionError(
      "memory_use_output_not_ready",
      "Output message is not a deliverable representative reply in this conversation.",
      409,
    );
  }

  const items = await loadItemsForFinalization(tx, run.id, injectedItemIds);
  if (
    items.length !== injectedItemIds.length
    || items.some((item) =>
      !item.safetyPassedAt
      || item.rejectionReasonCode
      || item.injectedAt
      || item.citedAt
      || item.citationId)
  ) {
    throw rejectedSource();
  }
  const publicSources = await authorizedPublicSourcesByItem(tx, run, items, options);
  for (const item of items) {
    await assertItemStillInjectable(
      tx,
      run,
      item,
      occurredAt,
      sharedSourceEvidence,
      publicSources,
    );
  }

  await tx.memoryUseRun.update({
    where: { id: run.id },
    data: { outputMessageId },
  });
  if (injectedItemIds.length) {
    const injected = await tx.memoryUseItem.updateMany({
      where: {
        useRunId: run.id,
        id: { in: injectedItemIds },
        injectedAt: null,
      },
      data: { injectedAt: occurredAt },
    });
    if (injected.count !== injectedItemIds.length) throw rejectedSource();
  }
  const itemById = new Map(items.map((item) => [item.id, item]));
  for (const citedItemId of citedItemIds) {
    const item = itemById.get(citedItemId);
    if (!item) throw rejectedSource();
    const citationId = await createAuthoritativeCitation(
      tx,
      run,
      item,
      outputMessageId,
      publicSources.get(item.id),
    );
    await tx.memoryUseItem.update({
      where: { id: citedItemId },
      data: {
        citedAt: occurredAt,
        citationId,
      },
    });
  }
  await tx.memoryUseRun.update({
    where: { id: run.id },
    data: {
      status: run.reasonCode
        ? MemoryUseRunStatus.DEGRADED
        : MemoryUseRunStatus.COMPLETED,
      completedAt: occurredAt,
    },
  });

  const sourceById = new Map(items.map((item) => [item.id, item.sourceKind]));
  const webItems = options.lockPublicKnowledge ? items.flatMap(item => {
    const assetId = publicSources.get(item.id)?.knowledgeAssetId;
    return item.sourceKind === MemoryUseSourceKind.PUBLIC_KNOWLEDGE && item.publicKnowledgeProjectionId && item.contentHash && assetId
      ? [{ id: item.id, projectionId: item.publicKnowledgeProjectionId, assetId, contentHash: item.contentHash }]
      : [];
  }) : [];
  return {
    run: await loadRunSnapshot(tx, run.id),
    deliveryReadyCitations: citedItemIds.map((memoryUseItemId) => ({
      memoryUseItemId,
      sourceKind: sourceById.get(memoryUseItemId)!,
    })),
    ...(webItems.length ? { webPublicKnowledge: { useRunId: run.id, items: webItems } } : {}),
  };
}

/**
 * Final provider delivery is an external side-effect boundary. Revalidate the
 * exact sources that were injected into the persisted output immediately
 * before that boundary so a failed delivery cannot later replay an answer
 * whose knowledge, memory, policy, disclosure, or forget epoch was revoked.
 */
export async function revalidateMemoryUseDeliverySourcesInTransaction(
  tx: MemoryUseTransaction,
  input: {
    generationRunId: string;
    conversationId: string;
    outputMessageId: string;
  },
  occurredAt = new Date(),
  authorizedWebKnowledge?: WebPublicKnowledgeGrant,
): Promise<MemoryUseDeliveryRevalidationResult> {
  const run = await tx.memoryUseRun.findUnique({
    where: {
      generationRunId_conversationId: {
        generationRunId: input.generationRunId,
        conversationId: input.conversationId,
      },
    },
    select: memoryUseRunSnapshotSelect,
  });
  if (!run) {
    return { authorized: true, checkedItemCount: 0 };
  }

  const sharedSourceEvidence = await lockMemoryUseSharedSourceFence(tx, run);
  await lockContactChannelMemoryCoordinate(tx, {
    representativeId: run.representativeId,
    contactId: run.contactId,
    sourceChannel: run.sourceChannel,
  });

  const deliveryItems = await tx.memoryUseItem.findMany({
    where: {
      useRunId: run.id,
      OR: [
        { injectedAt: { not: null } },
        { citedAt: { not: null } },
      ],
    },
    select: memoryUseItemFinalizationSelect,
  });
  const injectedItems = deliveryItems.filter((item) => item.injectedAt);
  const citedItems = deliveryItems.filter((item) => item.citedAt);
  const blocked = () => ({
    authorized: false as const,
    checkedItemCount: deliveryItems.length,
    reasonCode: "memory_use_delivery_source_revoked" as const,
  });

  if (
    run.outputMessageId !== input.outputMessageId
    || !new Set<MemoryUseRunStatus>([
      MemoryUseRunStatus.COMPLETED,
      MemoryUseRunStatus.DEGRADED,
    ]).has(run.status)
    || run.injectedCount !== injectedItems.length
    || run.citedCount !== citedItems.length
    || citedItems.some((item) => !item.injectedAt)
    || deliveryItems.some((item) =>
      !item.safetyPassedAt
      || item.rejectionReasonCode
    )
  ) {
    return blocked();
  }

  try {
    await assertRunStillCurrent(tx, run, {
      allowedEpisodeStatuses: [
        ConversationEpisodeStatus.ACTIVE,
        ConversationEpisodeStatus.WAITING_USER,
        ConversationEpisodeStatus.NEEDS_HUMAN,
      ],
    });
    const publicSources = await authorizedPublicSourcesByItem(tx, run, deliveryItems, { authorizedWebKnowledge });
    for (const item of deliveryItems) {
      await assertItemStillInjectable(
        tx,
        run,
        item,
        occurredAt,
        sharedSourceEvidence,
        publicSources,
      );
    }
  } catch (error) {
    if (error instanceof MemoryUseExecutionError) {
      return blocked();
    }
    throw error;
  }

  return {
    authorized: true,
    checkedItemCount: deliveryItems.length,
  };
}

/** Reuses the same source checks BEFORE a model/tool request, including items
 * not yet marked injected by output finalization. This reads metadata only. */
export async function revalidateMemoryUseContextSourcesInTransaction(
  tx: MemoryUseTransaction,
  input: { generationRunId: string; conversationId: string; useRunId: string; itemIds: string[] },
  options: PublicKnowledgeCheckOptions & { skipWithdrawnPublicKnowledge?: true } = {},
): Promise<string[]> {
  const run = await tx.memoryUseRun.findUnique({ where: { id: input.useRunId }, select: memoryUseRunSnapshotSelect });
  if (!run || run.generationRunId !== input.generationRunId || run.conversationId !== input.conversationId
    || run.status === "FAILED" || run.status === "CANCELED") throw rejectedSource();
  const evidence = await lockMemoryUseSharedSourceFence(tx, run);
  await lockContactChannelMemoryCoordinate(tx, { representativeId: run.representativeId, contactId: run.contactId, sourceChannel: run.sourceChannel });
  await assertRunStillCurrent(tx, run, { allowedEpisodeStatuses: [ConversationEpisodeStatus.ACTIVE, ConversationEpisodeStatus.WAITING_USER, ConversationEpisodeStatus.NEEDS_HUMAN] });
  const ids = uniqueOpaqueIds(input.itemIds, "itemIds");
  const items = await loadItemsForFinalization(tx, run.id, ids);
  if (items.length !== ids.length || items.some(item => !item.safetyPassedAt || item.rejectionReasonCode)) throw rejectedSource();
  const publicSources = await authorizedPublicSourcesByItem(tx, run, items, options);
  const authorized: string[] = [];
  for (const item of items) {
    if (options.skipWithdrawnPublicKnowledge && item.sourceKind === MemoryUseSourceKind.PUBLIC_KNOWLEDGE
      && !publicSources.has(item.id)) continue;
    await assertItemStillInjectable(tx, run, item, new Date(), evidence, publicSources);
    authorized.push(item.id);
  }
  return authorized;
}

export async function markMemoryUseItemsDisplayed(
  input: MarkMemoryUseItemsDisplayedInput,
  options: MemoryUseExecutionOptions = {},
): Promise<MemoryUseRunSnapshot> {
  const client = options.client ?? prisma;
  return runWithPrismaWriteConflictRetry(() =>
    client.$transaction((tx) =>
      markMemoryUseItemsDisplayedInTransaction(tx, input, options.now?.() ?? new Date()),
    ),
  );
}

export async function markMemoryUseItemsDisplayedInTransaction(
  tx: MemoryUseTransaction,
  input: MarkMemoryUseItemsDisplayedInput,
  occurredAt = new Date(),
): Promise<MemoryUseRunSnapshot> {
  const useRunId = requiredOpaqueId(input.useRunId, "useRunId");
  const displayedItemIds = uniqueOpaqueIds(
    input.displayedItemIds,
    "displayedItemIds",
  );
  const run = await lockAndLoadRun(tx, useRunId);
  if (
    !new Set<MemoryUseRunStatus>([
      MemoryUseRunStatus.COMPLETED,
      MemoryUseRunStatus.DEGRADED,
    ]).has(run.status)
    || run.sourceChannel !== RepresentativeChannelKind.WEB
    || !run.outputMessageId
  ) {
    throw new MemoryUseExecutionError(
      "memory_use_state_conflict",
      "Only finalized Web replies can mark cited sources as displayed.",
      409,
    );
  }
  const output = await tx.message.findUnique({
    where: { id: run.outputMessageId },
    select: { conversationId: true, deliveryStatus: true },
  });
  if (
    !output
    || output.conversationId !== run.conversationId
    || output.deliveryStatus !== MessageDeliveryStatus.SENT
  ) {
    throw new MemoryUseExecutionError(
      "memory_use_output_not_ready",
      "Web output has not been successfully delivered.",
      409,
    );
  }
  if (displayedItemIds.length) {
    const items = await tx.memoryUseItem.findMany({
      where: { useRunId: run.id, id: { in: displayedItemIds } },
      select: {
        id: true,
        citedAt: true,
        citationId: true,
        citation: { select: { messageId: true } },
      },
    });
    if (
      items.length !== displayedItemIds.length
      || items.some((item) => (
        !item.citedAt
        || !item.citationId
        || item.citation?.messageId !== run.outputMessageId
      ))
    ) {
      throw new MemoryUseExecutionError(
        "memory_use_state_conflict",
        "Displayed items must be cited by this completed output.",
        409,
      );
    }
    await tx.memoryUseItem.updateMany({
      where: {
        useRunId: run.id,
        id: { in: displayedItemIds },
        displayedAt: null,
      },
      data: { displayedAt: occurredAt },
    });
  }
  return loadRunSnapshot(tx, run.id);
}

export async function markMemoryUseRunDegraded(
  useRunId: string,
  reasonCode: MemoryUseDegradationReasonCode,
  options: MemoryUseExecutionOptions = {},
) {
  const client = options.client ?? prisma;
  return runWithPrismaWriteConflictRetry(() =>
    client.$transaction((tx) =>
      markMemoryUseRunDegradedInTransaction(tx, useRunId, reasonCode),
    ),
  );
}

/** @deprecated Prefer markMemoryUseRunDegraded with an explicit stable reason. */
export async function degradeMemoryUseRun(
  useRunId: string,
  options: MemoryUseExecutionOptions = {},
) {
  return markMemoryUseRunDegraded(
    useRunId,
    "memory_recall_partial",
    options,
  );
}

export async function markMemoryUseRunDegradedInTransaction(
  tx: MemoryUseTransaction,
  useRunIdInput: string,
  reasonCodeInput: MemoryUseDegradationReasonCode,
): Promise<MemoryUseRunSnapshot> {
  const useRunId = requiredOpaqueId(useRunIdInput, "useRunId");
  const reasonCode = validateReasonCode(
    reasonCodeInput,
    degradationReasonCodeSet,
  );
  await lockGenerationBeforeLedgerWrite(tx, useRunId);
  const run = await lockAndLoadRun(tx, useRunId);
  assertRunOpen(run);
  if (run.reasonCode === reasonCode) return toRunSnapshot(run);
  if (run.reasonCode) {
    throw new MemoryUseExecutionError(
      "memory_use_state_conflict",
      "Memory use degradation reason is immutable once recorded.",
      409,
    );
  }
  const updated = await tx.memoryUseRun.update({
    where: { id: run.id },
    data: { reasonCode },
    select: memoryUseRunSnapshotSelect,
  });
  return toRunSnapshot(updated);
}

export async function failMemoryUseRun(
  useRunId: string,
  reasonCode: MemoryUseFailureReasonCode,
  options: MemoryUseExecutionOptions = {},
) {
  const client = options.client ?? prisma;
  return runWithPrismaWriteConflictRetry(() =>
    client.$transaction((tx) =>
      failMemoryUseRunInTransaction(
        tx,
        useRunId,
        reasonCode,
        options.now?.() ?? new Date(),
      ),
    ),
  );
}

export async function failMemoryUseRunInTransaction(
  tx: MemoryUseTransaction,
  useRunId: string,
  reasonCode: MemoryUseFailureReasonCode,
  occurredAt = new Date(),
) {
  return transitionMemoryUseRunInTransaction(
    tx,
    useRunId,
    MemoryUseRunStatus.FAILED,
    reasonCode,
    failureReasonCodeSet,
    occurredAt,
  );
}

export async function cancelMemoryUseRun(
  useRunId: string,
  reasonCode: MemoryUseCancellationReasonCode,
  options: MemoryUseExecutionOptions = {},
) {
  const client = options.client ?? prisma;
  return runWithPrismaWriteConflictRetry(() =>
    client.$transaction((tx) =>
      cancelMemoryUseRunInTransaction(
        tx,
        useRunId,
        reasonCode,
        options.now?.() ?? new Date(),
      ),
    ),
  );
}

export async function cancelMemoryUseRunInTransaction(
  tx: MemoryUseTransaction,
  useRunId: string,
  reasonCode: MemoryUseCancellationReasonCode,
  occurredAt = new Date(),
) {
  return transitionMemoryUseRunInTransaction(
    tx,
    useRunId,
    MemoryUseRunStatus.CANCELED,
    reasonCode,
    cancellationReasonCodeSet,
    occurredAt,
  );
}

async function transitionMemoryUseRunInTransaction(
  tx: MemoryUseTransaction,
  useRunIdInput: string,
  targetStatus:
    | typeof MemoryUseRunStatus.FAILED
    | typeof MemoryUseRunStatus.CANCELED,
  reasonCodeInput: MemoryUseFailureReasonCode | MemoryUseCancellationReasonCode,
  allowedReasonCodes: ReadonlySet<string>,
  occurredAt = new Date(),
): Promise<MemoryUseRunSnapshot> {
  const useRunId = requiredOpaqueId(useRunIdInput, "useRunId");
  const reasonCode = validateReasonCode(reasonCodeInput, allowedReasonCodes);
  await lockGenerationBeforeLedgerWrite(tx, useRunId);
  const run = await lockAndLoadRun(tx, useRunId);
  if (run.status === targetStatus && run.reasonCode === reasonCode) {
    return toRunSnapshot(run);
  }
  if (terminalRunStatuses.has(run.status)) {
    throw new MemoryUseExecutionError(
      "memory_use_state_conflict",
      "Memory use run already reached a different terminal state.",
      409,
    );
  }
  const updated = await tx.memoryUseRun.update({
    where: { id: run.id },
    data: { status: targetStatus, reasonCode, completedAt: occurredAt },
    select: memoryUseRunSnapshotSelect,
  });
  return toRunSnapshot(updated);
}

const memoryUseRunSnapshotSelect = {
  id: true,
  generationRunId: true,
  representativeId: true,
  conversationId: true,
  contactId: true,
  sourceChannel: true,
  representativeVersionId: true,
  inputMessageId: true,
  outputMessageId: true,
  status: true,
  reasonCode: true,
  searchedCount: true,
  scopePassedCount: true,
  safetyPassedCount: true,
  injectedCount: true,
  citedCount: true,
  displayedCount: true,
  unmappedCandidateCount: true,
  startedAt: true,
  completedAt: true,
} as const;

type RunSnapshotRecord = MemoryUseRunSnapshot;

// Ledger triggers check the generation using FOR SHARE. Take that lock before
// the ledger or channel lock to match generation completion and authorization.
async function lockGenerationBeforeLedgerWrite(tx: MemoryUseTransaction, useRunId: string) {
  await tx.$executeRaw`
    SELECT generation."id"
      FROM "GenerationRun" AS generation
      JOIN "MemoryUseRun" AS ledger
        ON ledger."generationRunId" = generation."id"
       AND ledger."conversationId" = generation."conversationId"
     WHERE ledger."id" = ${useRunId}
       FOR SHARE OF generation
  `;
}

async function lockAndLoadRun(tx: MemoryUseTransaction, useRunId: string) {
  await tx.$executeRaw`SELECT "id" FROM "MemoryUseRun" WHERE "id" = ${useRunId} FOR UPDATE`;
  const run = await tx.memoryUseRun.findUnique({
    where: { id: useRunId },
    select: memoryUseRunSnapshotSelect,
  });
  if (!run) {
    throw new MemoryUseExecutionError(
      "memory_use_run_not_found",
      "Memory use run was not found.",
      404,
    );
  }
  return run;
}

async function loadRunSnapshot(tx: MemoryUseTransaction, useRunId: string) {
  const run = await tx.memoryUseRun.findUniqueOrThrow({
    where: { id: useRunId },
    select: memoryUseRunSnapshotSelect,
  });
  return toRunSnapshot(run);
}

function toRunSnapshot(run: RunSnapshotRecord): MemoryUseRunSnapshot {
  return { ...run };
}

function assertRunOpen(run: { status: MemoryUseRunStatus }) {
  if (run.status !== MemoryUseRunStatus.STARTED) {
    throw new MemoryUseExecutionError(
      "memory_use_state_conflict",
      "Memory use run is no longer open.",
      409,
    );
  }
}

async function assertRunStillCurrent(
  tx: MemoryUseTransaction,
  run: RunSnapshotRecord,
  options: {
    allowedEpisodeStatuses?: readonly ConversationEpisodeStatus[];
  } = {},
) {
  const [representative, conversation, generation] = await Promise.all([
    tx.representative.findUnique({
      where: { id: run.representativeId },
      select: { activeVersionId: true },
    }),
    tx.conversation.findUnique({
      where: { id: run.conversationId },
      select: {
        representativeId: true,
        contactId: true,
        sourceChannel: true,
        activeEpisodeId: true,
      },
    }),
    tx.generationRun.findUnique({
      where: { id: run.generationRunId },
      select: {
        id: true,
        conversationId: true,
        episodeId: true,
        inputMessageId: true,
        representativeVersionId: true,
        episode: {
          select: {
            id: true,
            conversationId: true,
            representativeVersionId: true,
            status: true,
          },
        },
      },
    }),
  ]);
  if (
    !representative
    || !conversation
    || !generation
    || generation.conversationId !== run.conversationId
    || generation.inputMessageId !== run.inputMessageId
    || generation.representativeVersionId !== run.representativeVersionId
    || !generationPinsRepresentativeVersion({
      ...generation,
      conversation: {
        activeEpisodeId: conversation.activeEpisodeId,
        representative,
      },
    }, run.representativeVersionId, options.allowedEpisodeStatuses)
    || conversation.representativeId !== run.representativeId
    || conversation.contactId !== run.contactId
    || normalizeOptionalSourceChannel(conversation.sourceChannel)
      !== run.sourceChannel
  ) {
    throw new MemoryUseExecutionError(
      "memory_use_scope_conflict",
      "Memory use run no longer matches its generation, episode, representative, contact, and channel scope.",
      409,
    );
  }
}

function generationPinsRepresentativeVersion(
  generation: {
    conversationId: string;
    episodeId: string | null;
    conversation: {
      activeEpisodeId: string | null;
      representative: { activeVersionId: string | null };
    };
    episode: {
      id: string;
      conversationId: string;
      representativeVersionId: string | null;
      status: ConversationEpisodeStatus;
    } | null;
  },
  representativeVersionId: string,
  allowedEpisodeStatuses: readonly ConversationEpisodeStatus[] = [
    ConversationEpisodeStatus.ACTIVE,
  ],
) {
  if (!generation.episodeId) {
    // Pre-Episode generation rows are allowed only while they still pin the
    // representative's active release. New conversation runs always carry an
    // Episode pin, which remains authoritative after a later publication.
    return generation.conversation.activeEpisodeId === null
      && generation.conversation.representative.activeVersionId
        === representativeVersionId;
  }
  return generation.conversation.activeEpisodeId === generation.episodeId
    && generation.episode?.id === generation.episodeId
    && generation.episode.conversationId === generation.conversationId
    && generation.episode.representativeVersionId === representativeVersionId
    && allowedEpisodeStatuses.includes(generation.episode.status);
}

async function loadGovernedProjectionSources(
  tx: MemoryUseTransaction,
  ids: string[],
) {
  if (!ids.length) return [];
  return tx.memoryProjectionItem.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      representativeId: true,
      lane: true,
      status: true,
      contentHash: true,
      writeVerifiedAt: true,
      memoryVersion: {
        select: {
          id: true,
          representativeId: true,
          scope: true,
          contentHash: true,
          purgedAt: true,
          deidentifiedAt: true,
          deidentificationMethod: true,
          sourceCandidate: {
            select: {
              id: true,
              sourceKind: true,
              status: true,
              safetyClass: true,
              contactId: true,
              audienceIdentityId: true,
              scope: true,
              scopeChannel: true,
              contentPurgedAt: true,
              sourceMessage: {
                select: { memoryIngressOrdinal: true },
              },
              extractionRun: {
                select: { contactChannelMemoryEpoch: true },
              },
              policyDecision: {
                select: {
                  representativeId: true,
                  memoryId: true,
                  resultVersionId: true,
                  outcome: true,
                  outputHash: true,
                  policyRevision: true,
                },
              },
            },
          },
          memory: {
            select: {
              id: true,
              representativeId: true,
              contactId: true,
              audienceIdentityId: true,
              sourceChannel: true,
              category: true,
              scope: true,
              status: true,
              currentVersionId: true,
              recallDisabledAt: true,
              expiresAt: true,
            },
          },
        },
      },
    },
  });
}

async function loadPublicProjectionSources(
  tx: MemoryUseTransaction,
  ids: string[],
) {
  if (!ids.length) return [];
  return tx.publicKnowledgeProjectionItem.findMany({
    // Covers revalidation of already admitted hits and historical citations too.
    where: { id: { in: ids }, ...taskKnowledgeFilter },
    select: {
      id: true,
      representativeId: true,
      publishedVersionId: true,
      sourceKind: true,
      resourceKey: true,
      knowledgeAssetId: true,
      contentHash: true,
      projectedAt: true,
      publishedVersion: {
        select: { status: true },
      },
      publishedResource: {
        select: {
          revocation: { select: { revokedAt: true } },
          citationTitle: true,
          representativeId: true,
          sourceKind: true,
          resourceKey: true,
          knowledgeAssetId: true,
          contentHash: true,
        },
      },
    },
  });
}

type GovernedProjectionSource = Awaited<
  ReturnType<typeof loadGovernedProjectionSources>
>[number];
type PublicProjectionSource = Awaited<
  ReturnType<typeof loadPublicProjectionSources>
>[number];

function governedSourceMatchesScope(
  source: GovernedProjectionSource,
  run: RunSnapshotRecord,
  requestedKind: GovernedMemorySearchHit["sourceKind"],
  sharedAudienceIdentityId: string | null,
) {
  const memory = source.memoryVersion.memory;
  if (
    source.representativeId !== run.representativeId
    || source.memoryVersion.representativeId !== run.representativeId
    || memory.representativeId !== run.representativeId
    || source.memoryVersion.scope !== memory.scope
  ) return false;

  if (requestedKind === MemoryUseSourceKind.CONTACT_MEMORY) {
    if (memory.scope === MemoryScope.CONTACT_CHANNEL) {
      return memory.contactId === run.contactId
        && memory.sourceChannel === run.sourceChannel;
    }
    return memory.scope === MemoryScope.CONTACT_SHARED
      && sharedAudienceIdentityId !== null
      && memory.audienceIdentityId === sharedAudienceIdentityId
      && memory.contactId === null
      && memory.sourceChannel === null;
  }
  return memory.scope === MemoryScope.REPRESENTATIVE
    && memory.contactId === null
    && memory.sourceChannel === null;
}

function governedSourceSafety(
  source: GovernedProjectionSource,
  run: RunSnapshotRecord,
  policy: MemoryRecallPolicy | null,
  disclosureAllowed: boolean,
  sharedAudienceIdentityId: string | null,
  forgetBoundary: ContactChannelMemoryForgetBoundarySnapshot | null,
  inputMemoryIngressOrdinal: bigint | null,
  occurredAt: Date,
) {
  const version = source.memoryVersion;
  const memory = version.memory;
  const sourceCandidate = version.sourceCandidate;
  if (
    !disclosureAllowed
  ) return rejectedSafety("memory_channel_disclosure_missing");
  if (
    memory.scope === MemoryScope.CONTACT_SHARED
    && (
      !sharedAudienceIdentityId
      || memory.audienceIdentityId !== sharedAudienceIdentityId
      || memory.contactId !== null
      || memory.sourceChannel !== null
      || sourceCandidate?.scope !== MemoryScope.CONTACT_SHARED
      || sourceCandidate.contactId !== null
      || sourceCandidate.scopeChannel !== null
      || sourceCandidate.audienceIdentityId !== sharedAudienceIdentityId
    )
  ) return rejectedSafety("memory_shared_scope_unauthorized");
  if (
    memory.scope === MemoryScope.CONTACT_CHANNEL
    && (
      !isContactChannelMemorySourceAfterForgetBoundary(forgetBoundary, {
        contactChannelMemoryEpoch:
          sourceCandidate?.extractionRun?.contactChannelMemoryEpoch ?? 0,
        memoryIngressOrdinal:
          sourceCandidate?.sourceMessage?.memoryIngressOrdinal ?? null,
      })
      || (
        forgetBoundary
        && (
          inputMemoryIngressOrdinal === null
          || inputMemoryIngressOrdinal
            <= forgetBoundary.cutoffMemoryIngressOrdinal
        )
      )
    )
  ) return rejectedSafety("memory_forget_boundary_stale");
  if (
    !policy
    || !policy.longTermMemoryEnabled
    || !channelRecallEnabled(policy, run.sourceChannel)
    || (
      memory.scope === MemoryScope.CONTACT_CHANNEL
        || memory.scope === MemoryScope.CONTACT_SHARED
        ? !policy.contactMemoryEnabled
        : !policy.representativeExperienceEnabled
    )
  ) return rejectedSafety("memory_policy_disabled");
  if (
    memory.status !== GovernedMemoryStatus.ACTIVE
    || memory.recallDisabledAt
    || memory.currentVersionId !== version.id
    || version.purgedAt
    || (memory.expiresAt && memory.expiresAt <= occurredAt)
    || source.status !== MemoryProjectionStatus.ACTIVE
    || source.lane !== MemoryProjectionLane.RECALL
    || !source.writeVerifiedAt
    || source.contentHash !== version.contentHash
    || !sha256Pattern.test(source.contentHash)
  ) return rejectedSafety("memory_not_recall_active");
  const automaticDecision = sourceCandidate?.policyDecision;
  const hasValidAutomaticDecision = Boolean(
    automaticDecision
    && automaticDecision.representativeId === run.representativeId
    && automaticDecision.memoryId === memory.id
    && automaticDecision.resultVersionId === version.id
    && automaticDecision.outputHash === version.contentHash
    && (
      memory.scope !== MemoryScope.CONTACT_SHARED
      || automaticDecision.policyRevision === policy?.revision
    )
    && new Set<MemoryPolicyDecisionOutcome>([
      MemoryPolicyDecisionOutcome.ACTIVATED,
      MemoryPolicyDecisionOutcome.UPDATED,
    ]).has(automaticDecision.outcome),
  );
  if (
    !sourceCandidate
    || sourceCandidate.sourceKind === MemorySourceKind.OWNER_VERIFIED_CORRECTION
    || sourceCandidate.status !== MemoryCandidateStatus.APPROVED
    || sourceCandidate.contentPurgedAt
    || sourceCandidate.safetyClass !== MemorySafetyClass.LOW_RISK
    || !hasValidAutomaticDecision
  ) return rejectedSafety("memory_automatic_policy_invalid");
  if (
    memory.scope === MemoryScope.CONTACT_SHARED
    && !policy?.contactMemoryCrossChannelEnabled
  ) return rejectedSafety("memory_shared_policy_disabled");
  if (
    memory.scope === MemoryScope.REPRESENTATIVE
    && (
      !version.deidentifiedAt
      || !version.deidentificationMethod
    )
  ) return rejectedSafety("representative_experience_policy_invalid");
  return { passed: true, reasonCode: null } as const;
}

async function resolveSharedRecallAudienceIdentityId(
  tx: MemoryUseTransaction,
  run: Pick<
    RunSnapshotRecord,
    "representativeId" | "contactId" | "sourceChannel"
  >,
  policy: MemoryRecallPolicy | null,
  sourceEvidence: ExactMessageIdentityEvidence | null,
) {
  if (!policy?.contactMemoryCrossChannelEnabled) return null;
  const eligibility = await resolveContactMemorySharingEligibility(tx, {
    representativeId: run.representativeId,
    contactId: run.contactId,
    policy,
    sourceChannel: run.sourceChannel,
    sourceEvidence,
  });
  return eligibility.eligible ? eligibility.audienceIdentityId : null;
}

async function lockMemoryUseSharedSourceFence(
  tx: MemoryUseTransaction,
  run: Pick<
    RunSnapshotRecord,
    | "representativeId"
    | "contactId"
    | "conversationId"
    | "inputMessageId"
    | "sourceChannel"
  >,
) {
  const sourceEvidence = await lockAndResolveExactMessageIdentityEvidence(
    tx,
    {
      representativeId: run.representativeId,
      contactId: run.contactId,
      conversationId: run.conversationId,
      messageId: run.inputMessageId,
      sourceChannel: run.sourceChannel,
    },
  );
  if (!sourceEvidence) return null;
  await lockContactSharedMemoryCoordinate(tx, {
    representativeId: run.representativeId,
    audienceIdentityId: sourceEvidence.canonicalAudienceIdentityId,
  });
  return sourceEvidence;
}

function rejectedSafety(reasonCode: string) {
  return { passed: false, reasonCode } as const;
}

function publicSourceMatchesRun(
  source: PublicProjectionSource,
  run: RunSnapshotRecord,
) {
  return source.representativeId === run.representativeId
    && source.publishedVersionId === run.representativeVersionId
    && source.publishedVersion.status === "PUBLISHED"
    && source.publishedResource.representativeId === run.representativeId
    && source.publishedResource.sourceKind === source.sourceKind
    && source.publishedResource.resourceKey === source.resourceKey
    && source.publishedResource.knowledgeAssetId === source.knowledgeAssetId
    && source.publishedResource.contentHash === source.contentHash
    && source.projectedAt !== null
    && sha256Pattern.test(source.contentHash);
}

async function upsertSearchItem(
  tx: MemoryUseTransaction,
  input: {
    run: RunSnapshotRecord;
    itemKey: string;
    sourceKind: MemoryUseSourceKind;
    memoryScope?: MemoryScope;
    memoryVersionId?: string;
    projectionItemId?: string;
    publicKnowledgeProjectionId?: string;
    contentHash: string;
    searchRank: number | null;
    searchScore: number | null;
    scopePassed: boolean;
    safetyPassed: boolean;
    rejectionReasonCode: string | null;
    occurredAt: Date;
  },
) {
  const existing = await tx.memoryUseItem.findUnique({
    where: {
      useRunId_itemKey: { useRunId: input.run.id, itemKey: input.itemKey },
    },
    select: {
      id: true,
      sourceKind: true,
      contentHash: true,
      safetyPassedAt: true,
    },
  });
  if (existing) {
    if (
      existing.sourceKind !== input.sourceKind
      || existing.contentHash !== input.contentHash
    ) throw rejectedSource();
    return existing;
  }
  return tx.memoryUseItem.create({
    data: {
      useRunId: input.run.id,
      representativeId: input.run.representativeId,
      itemKey: input.itemKey,
      sourceKind: input.sourceKind,
      ...(input.memoryScope ? { memoryScope: input.memoryScope } : {}),
      ...(input.memoryVersionId ? { memoryVersionId: input.memoryVersionId } : {}),
      ...(input.projectionItemId ? { projectionItemId: input.projectionItemId } : {}),
      ...(input.publicKnowledgeProjectionId
        ? { publicKnowledgeProjectionId: input.publicKnowledgeProjectionId }
        : {}),
      contentHash: input.contentHash,
      searchRank: input.searchRank,
      searchScore: input.searchScore,
      searchedAt: input.occurredAt,
      scopeCheckedAt: input.occurredAt,
      scopePassedAt: input.scopePassed ? input.occurredAt : null,
      safetyCheckedAt: input.scopePassed ? input.occurredAt : null,
      safetyPassedAt: input.safetyPassed ? input.occurredAt : null,
      rejectionReasonCode: input.rejectionReasonCode,
    },
    select: {
      id: true,
      sourceKind: true,
      contentHash: true,
      safetyPassedAt: true,
    },
  });
}

const memoryUseItemFinalizationSelect = {
  id: true,
  sourceKind: true,
  safetyPassedAt: true,
  injectedAt: true,
  citedAt: true,
  citationId: true,
  rejectionReasonCode: true,
  memoryVersionId: true,
  projectionItemId: true,
  publicKnowledgeProjectionId: true,
  contentHash: true,
} as const;

async function loadItemsForFinalization(
  tx: MemoryUseTransaction,
  useRunId: string,
  ids: string[],
) {
  if (!ids.length) return [];
  return tx.memoryUseItem.findMany({
    where: { useRunId, id: { in: ids } },
    select: memoryUseItemFinalizationSelect,
  });
}

type FinalizationItem = Awaited<ReturnType<typeof loadItemsForFinalization>>[number];

/** Workbench consent is version-wide, including non-asset projections.
 * Check it once per batch before locking any individual assets. */
async function currentPublicRelease(tx: MemoryUseTransaction, run: RunSnapshotRecord, lock = false) {
  return run.representativeId.startsWith("onboarding-")
    ? workbenchRetrievalScope(tx, run.representativeId, run.representativeVersionId, lock)
    : undefined;
}

function releaseAllows(release: Set<string> | null | undefined, source: PublicProjectionSource) {
  return !source.publishedResource.revocation && (release === undefined || !!release?.has(source.resourceKey));
}

/** Missing means no owner match. A withdrawn asset can only be used with
 * the exact Web enqueue grant, never for a fresh model request or admission. */
async function loadPublicAssetPermissions(
  tx: MemoryUseTransaction,
  run: RunSnapshotRecord,
  sources: PublicProjectionSource[],
  lockForAdmission = false,
) {
  const ids = [...new Set(sources.flatMap(source =>
    source.sourceKind === "KNOWLEDGE_ASSET" && source.knowledgeAssetId && publicSourceMatchesRun(source, run)
      ? [source.knowledgeAssetId] : [],
  ))];
  if (!ids.length) return new Map<string, boolean>();
  const active = Prisma.sql`asset."archivedAt" IS NULL AND asset."status" <> 'ARCHIVED'
    AND asset."visibility"::text IN (${Prisma.join(publishedAssetVisibilities)})
    AND binding."enabled" AND binding."reviewStatus" = 'APPROVED'`;
  // Admission locks every qualifying asset and binding in stable order.
  // NOWAIT avoids reversing lock order against the owner modification paths.
  // Delivery still checks ownership when the binding has since been removed.
  const rows = await tx.$queryRaw<Array<{ id: string; active: boolean }>>`
    SELECT asset."id", ${lockForAdmission ? Prisma.sql`TRUE` : Prisma.sql`(${active}) IS TRUE`} AS active
    FROM "KnowledgeAsset" asset
    JOIN "Representative" rep ON rep."id" = ${run.representativeId} AND rep."ownerId" = asset."ownerId"
    ${lockForAdmission ? Prisma.sql`JOIN` : Prisma.sql`LEFT JOIN`} "KnowledgeAssetRepresentative" binding
      ON binding."assetId" = asset."id" AND binding."representativeId" = rep."id"
    WHERE asset."id" IN (${Prisma.join(ids)})
    ${lockForAdmission ? Prisma.sql`AND ${active} ORDER BY asset."id" FOR SHARE OF asset, binding NOWAIT` : Prisma.empty}
  `;
  return new Map(rows.map(({ id, active }) => [id, active]));
}

/** Scope the batch to this one check. Two projections of one asset may have
 * different hashes, grants or versions, so keep the result keyed by use item. */
async function authorizedPublicSourcesByItem(
  tx: MemoryUseTransaction,
  run: RunSnapshotRecord,
  items: FinalizationItem[],
  options: PublicKnowledgeCheckOptions,
) {
  const ids = items.flatMap(item => item.sourceKind === MemoryUseSourceKind.PUBLIC_KNOWLEDGE
    && item.publicKnowledgeProjectionId ? [item.publicKnowledgeProjectionId] : []);
  const sources = await loadPublicProjectionSources(tx, ids);
  const authorized = new Map<string, PublicProjectionSource>();
  if (!sources.length) return authorized;
  const grant = options.lockPublicKnowledge ? undefined : options.authorizedWebKnowledge;
  const release = await currentPublicRelease(tx, run, options.lockPublicKnowledge);
  if (release === null && grant?.useRunId !== run.id) return authorized;
  const byProjection = new Map(sources.map(source => [source.id, source]));
  const permissions = await loadPublicAssetPermissions(tx, run, sources, options.lockPublicKnowledge);
  // A withdrawal and rebind could both commit between loading the immutable
  // projection and locking its live binding. Re-read after the locks.
  const revoked = options.lockPublicKnowledge ? new Set((await tx.publicKnowledgeRevocation.findMany({
    where: { publishedVersionId: run.representativeVersionId, resourceKey: { in: sources.map(row => row.resourceKey) } },
    select: { resourceKey: true },
  })).map(row => row.resourceKey)) : undefined;
  for (const item of items) {
    if (item.sourceKind !== MemoryUseSourceKind.PUBLIC_KNOWLEDGE || !item.publicKnowledgeProjectionId) continue;
    const source = byProjection.get(item.publicKnowledgeProjectionId);
    if (!source || !publicSourceMatchesRun(source, run) || source.contentHash !== item.contentHash) continue;
    const releaseCurrent = !revoked?.has(source.resourceKey) && releaseAllows(release, source);
    if (source.sourceKind === "KNOWLEDGE_ASSET") {
      const assetId = source.knowledgeAssetId;
      if (!assetId || !permissions.has(assetId)) continue;
      if (!releaseCurrent || !permissions.get(assetId)) {
        const permitsWithdrawal = grant?.useRunId === run.id
          && grant.items.some(verified => verified.id === item.id && verified.projectionId === source.id
            && verified.assetId === assetId && verified.contentHash === source.contentHash);
        if (!permitsWithdrawal) continue;
      }
    } else if (!releaseCurrent) continue;
    authorized.set(item.id, source);
  }
  return authorized;
}

async function assertItemStillInjectable(
  tx: MemoryUseTransaction,
  run: RunSnapshotRecord,
  item: FinalizationItem,
  occurredAt: Date,
  sharedSourceEvidence: ExactMessageIdentityEvidence | null,
  publicSources: ReadonlyMap<string, PublicProjectionSource>,
) {
  if (item.sourceKind === MemoryUseSourceKind.PUBLIC_KNOWLEDGE) {
    if (!publicSources.has(item.id)) throw rejectedSource();
    return;
  }
  if (!item.projectionItemId || !item.memoryVersionId) throw rejectedSource();
  const forgetBoundary = await loadLatestContactChannelMemoryForgetBoundary(
    tx,
    {
      representativeId: run.representativeId,
      contactId: run.contactId,
      sourceChannel: run.sourceChannel,
    },
  );
  const inputMessage = forgetBoundary
    ? await tx.message.findUnique({
        where: { id: run.inputMessageId },
        select: { memoryIngressOrdinal: true },
      })
    : null;
  const [source, policy, disclosureAllowed] = await Promise.all([
    loadGovernedProjectionSources(tx, [item.projectionItemId]).then(
      (sources) => sources[0],
    ),
    tx.representativeMemoryPolicy.findUnique({
      where: { representativeId: run.representativeId },
      select: {
        revision: true,
        longTermMemoryEnabled: true,
        contactMemoryEnabled: true,
        contactMemoryCrossChannelEnabled: true,
        representativeExperienceEnabled: true,
        webRecallEnabled: true,
        matrixRecallEnabled: true,
        telegramRecallEnabled: true,
      },
    }),
    hasCurrentMemoryChannelDisclosureForMessage(tx, {
      representativeId: run.representativeId,
      contactId: run.contactId,
      conversationId: run.conversationId,
      messageId: run.inputMessageId,
      channel: run.sourceChannel.toLowerCase() as "web" | "matrix" | "telegram",
      capability: "recall",
    }),
  ]);
  const sharedAudienceIdentityId = await resolveSharedRecallAudienceIdentityId(
    tx,
    run,
    policy,
    sharedSourceEvidence,
  );
  if (
    !source
    || source.memoryVersion.id !== item.memoryVersionId
    || source.contentHash !== item.contentHash
    || !governedSourceMatchesScope(
      source,
      run,
      item.sourceKind,
      sharedAudienceIdentityId,
    )
    || !governedSourceSafety(
      source,
      run,
      policy,
      disclosureAllowed,
      sharedAudienceIdentityId,
      forgetBoundary,
      inputMessage?.memoryIngressOrdinal ?? null,
      occurredAt,
    ).passed
  ) throw rejectedSource();
}

async function createAuthoritativeCitation(
  tx: MemoryUseTransaction,
  run: RunSnapshotRecord,
  item: FinalizationItem,
  outputMessageId: string,
  projection: PublicProjectionSource | undefined,
) {
  if (item.sourceKind === MemoryUseSourceKind.CONTACT_MEMORY) {
    const citation = await tx.messageCitation.create({
      data: {
        messageId: outputMessageId,
        title: "本人历史信息",
      },
      select: { id: true },
    });
    return citation.id;
  }
  if (item.sourceKind === MemoryUseSourceKind.REPRESENTATIVE_EXPERIENCE) {
    const citation = await tx.messageCitation.create({
      data: {
        messageId: outputMessageId,
        title: "代表经验",
      },
      select: { id: true },
    });
    return citation.id;
  }

  if (
    !projection
    || projection.publishedVersionId !== run.representativeVersionId
  ) throw rejectedSource();

  let title = safePublicCitationTitle(projection.resourceKey);
  // The asset can already contain the Owner's next unpublished draft.
  if (projection.knowledgeAssetId && projection.publishedResource.citationTitle) {
    title = safeCitationTitle(projection.publishedResource.citationTitle, title);
  }
  const citation = await tx.messageCitation.create({
    data: {
      messageId: outputMessageId,
      knowledgeAssetId: projection.knowledgeAssetId,
      knowledgeRevision: projection.publishedVersionId,
      title,
    },
    select: { id: true },
  });
  return citation.id;
}

async function replayCompletedFinalization(
  tx: MemoryUseTransaction,
  run: RunSnapshotRecord,
  input: {
    outputMessageId: string;
    injectedItemIds: string[];
    citedItemIds: string[];
  },
): Promise<FinalizeMemoryUseGenerationResult> {
  const staged = await tx.memoryUseItem.findMany({
    where: {
      useRunId: run.id,
      OR: [{ injectedAt: { not: null } }, { citedAt: { not: null } }],
    },
    select: {
      id: true,
      sourceKind: true,
      injectedAt: true,
      citedAt: true,
      citationId: true,
    },
  });
  const injected = staged.filter((item) => item.injectedAt).map((item) => item.id);
  const cited = staged
    .filter((item) => item.citedAt)
    .map((item) => item.id);
  if (
    run.outputMessageId !== input.outputMessageId
    || !sameStringSet(injected, input.injectedItemIds)
    || !sameStringSet(cited, input.citedItemIds)
  ) {
    throw new MemoryUseExecutionError(
      "memory_use_state_conflict",
      "Completed memory use run cannot be rebound to different generation results.",
      409,
    );
  }
  const sourceById = new Map(staged.map((item) => [item.id, item.sourceKind]));
  return {
    run: toRunSnapshot(run),
    deliveryReadyCitations: input.citedItemIds.map((memoryUseItemId) => ({
      memoryUseItemId,
      sourceKind: sourceById.get(memoryUseItemId)!,
    })),
  };
}

function validateSearchHits(hits: MemoryUseSearchHit[]) {
  if (!Array.isArray(hits) || hits.length > maximumSearchHits) {
    throw invalidInput(`hits must contain at most ${maximumSearchHits} items.`);
  }
  const seen = new Set<string>();
  return hits.map((hit) => {
    const sourceId = hit.sourceKind === MemoryUseSourceKind.PUBLIC_KNOWLEDGE
      ? requiredOpaqueId(hit.publicKnowledgeProjectionId, "publicKnowledgeProjectionId")
      : requiredOpaqueId(hit.projectionItemId, "projectionItemId");
    const key = `${hit.sourceKind}:${sourceId}`;
    if (seen.has(key)) throw invalidInput("Search hits must not contain duplicate sources.");
    seen.add(key);
    return {
      ...hit,
      ...(hit.searchRank === undefined
        ? {}
        : { searchRank: boundedInteger(hit.searchRank, "searchRank", 1, 10_000) }),
      ...(hit.searchScore === undefined
        ? {}
        : { searchScore: boundedNumber(hit.searchScore, "searchScore", 0, 1) }),
    };
  });
}

function uniqueOpaqueIds(values: string[], field: string) {
  if (!Array.isArray(values) || values.length > maximumSearchHits) {
    throw invalidInput(`${field} is invalid.`);
  }
  const normalized = values.map((value) => requiredOpaqueId(value, field));
  if (new Set(normalized).size !== normalized.length) {
    throw invalidInput(`${field} must not contain duplicates.`);
  }
  return normalized;
}

function requiredOpaqueId(value: unknown, field: string) {
  if (
    typeof value !== "string"
    || value.length > maximumOpaqueIdLength
    || !opaqueIdPattern.test(value)
  ) throw invalidInput(`${field} is invalid.`);
  return value;
}

function boundedInteger(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
) {
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    throw invalidInput(`${field} is invalid.`);
  }
  return value as number;
}

function boundedNumber(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number,
) {
  if (
    typeof value !== "number"
    || !Number.isFinite(value)
    || value < minimum
    || value > maximum
  ) throw invalidInput(`${field} is invalid.`);
  return value;
}

function normalizeSourceChannel(
  value: StartOrReuseMemoryUseRunInput["sourceChannel"],
) {
  const normalized = String(value).trim().toUpperCase();
  if (normalized === RepresentativeChannelKind.WEB) return RepresentativeChannelKind.WEB;
  if (normalized === RepresentativeChannelKind.MATRIX) return RepresentativeChannelKind.MATRIX;
  if (normalized === RepresentativeChannelKind.TELEGRAM) {
    return RepresentativeChannelKind.TELEGRAM;
  }
  throw invalidInput("sourceChannel is invalid.");
}

function normalizeOptionalSourceChannel(value: string | null) {
  if (!value) return null;
  try {
    return normalizeSourceChannel(value as StartOrReuseMemoryUseRunInput["sourceChannel"]);
  } catch {
    return null;
  }
}

function resolveGenerationChannel(generation: {
  conversation: { sourceChannel: string | null };
  inputMessage: { channelBinding: { kind: RepresentativeChannelKind } | null };
}) {
  const conversationChannel = normalizeOptionalSourceChannel(
    generation.conversation.sourceChannel,
  );
  const bindingChannel = generation.inputMessage.channelBinding?.kind ?? null;
  if (conversationChannel && bindingChannel && conversationChannel !== bindingChannel) {
    return null;
  }
  return bindingChannel ?? conversationChannel;
}

function channelRecallEnabled(
  policy: {
    webRecallEnabled: boolean;
    matrixRecallEnabled: boolean;
    telegramRecallEnabled: boolean;
  },
  channel: RepresentativeChannelKind,
) {
  if (channel === RepresentativeChannelKind.WEB) return policy.webRecallEnabled;
  if (channel === RepresentativeChannelKind.MATRIX) {
    return policy.matrixRecallEnabled;
  }
  return policy.telegramRecallEnabled;
}

function assertRunCoordinates(
  existing: RunSnapshotRecord,
  expected: Pick<
    MemoryUseRunSnapshot,
    | "generationRunId"
    | "representativeId"
    | "conversationId"
    | "contactId"
    | "sourceChannel"
    | "representativeVersionId"
    | "inputMessageId"
  >,
) {
  if (
    existing.generationRunId !== expected.generationRunId
    || existing.representativeId !== expected.representativeId
    || existing.conversationId !== expected.conversationId
    || existing.contactId !== expected.contactId
    || existing.sourceChannel !== expected.sourceChannel
    || existing.representativeVersionId !== expected.representativeVersionId
    || existing.inputMessageId !== expected.inputMessageId
  ) {
    throw new MemoryUseExecutionError(
      "memory_use_scope_conflict",
      "Existing memory use run has conflicting immutable coordinates.",
      409,
    );
  }
}

function searchItemKey(sourceKind: MemoryUseSourceKind, sourceId: string) {
  return createHash("sha256")
    .update(`${sourceKind}\0${sourceId}`)
    .digest("hex");
}

function sameStringSet(left: string[], right: string[]) {
  return left.length === right.length
    && left.every((value) => right.includes(value));
}

function validateReasonCode(
  value: unknown,
  allowedValues: ReadonlySet<string>,
) {
  if (typeof value !== "string" || !allowedValues.has(value)) {
    throw invalidInput("reasonCode is invalid.");
  }
  return value;
}

function safePublicCitationTitle(resourceKey: string) {
  const normalized = resourceKey.normalize("NFKC").trim();
  const productKey = normalized.toLowerCase();
  if (/(?:^|[._/-])identity(?:$|[._/-])/u.test(productKey)) return "身份";
  if (/(?:^|[._/-])faq(?:$|[._/-])/u.test(productKey)) return "FAQ";
  if (/(?:^|[._/-])materials?(?:$|[._/-])/u.test(productKey)) return "资料";
  if (/(?:^|[._/-])polic(?:y|ies)(?:$|[._/-])/u.test(productKey)) return "政策";
  if (/(?:^|[._/-])pric(?:e|ing)(?:$|[._/-])/u.test(productKey)) return "价格";
  if (/^[\p{L}\p{N} _.-]{1,120}$/u.test(normalized)) return normalized;
  return "已发布知识";
}

function safeCitationTitle(value: string, fallback: string) {
  const normalized = value
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!normalized || /(?:[a-z][a-z0-9+.-]*:\/\/|viking:)/iu.test(normalized)) {
    return fallback;
  }
  return normalized.slice(0, 120);
}

function invalidInput(message: string) {
  return new MemoryUseExecutionError("memory_use_invalid_input", message, 400);
}

function rejectedSource() {
  return new MemoryUseExecutionError(
    "memory_use_source_rejected",
    "One or more memory sources are no longer safe and authoritative.",
    409,
  );
}
