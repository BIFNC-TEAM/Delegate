import { profileResourceKey, publicKnowledgeAssetFilter, taskKnowledgeFilter } from "./workspace/public-knowledge";
import { workbenchRetrievalScope, localVersionSyncAllowed, localVersionTrigger, ownerVersionTrigger } from "./workbench-retrieval";
import { publishedKnowledgeExcerpt } from "./knowledge-excerpt";
import { createHash, randomUUID } from "node:crypto";

import {
  buildGovernedContactChannelMemoryRootUri,
  buildGovernedContactChannelMemoryVersionUri,
  buildGovernedMemoryManagedUserId,
  buildGovernedRepresentativeExperienceRootUri,
  buildGovernedRepresentativeExperienceVersionUri,
  buildGovernedSharedContactMemoryRootUri,
  buildGovernedSharedContactMemoryVersionUri,
  buildOpenVikingAgentId,
  buildRepresentativeKnowledgeDocuments,
  buildRepresentativeResourceRootUri,
  buildRepresentativeVersionResourceRootUri,
  buildRepresentativeVersionKnowledgeAssetUri,
  OpenVikingClient,
  OpenVikingRequestError,
  resolveOpenVikingEnv,
  sanitizePublicSafeText,
  type OpenVikingDocumentSpec,
  type OpenVikingMatchedContext,
  type OpenVikingRecallItem,
} from "@delegate/openviking";
import {
  EventType,
  MemoryPolicyDecisionOutcome,
  MemoryUseSourceKind,
  Prisma,
  PublicKnowledgeProjectionSourceKind,
  RepresentativeChannelKind,
  type Representative,
} from "@prisma/client";
import { z } from "zod";

import { prisma } from "./prisma";
import { knowledgeTitleMatcher, selectKnowledgePassage } from "./knowledge-passages";
import { hasCurrentMemoryChannelDisclosureForMessage } from "./memory-disclosure";
import { resolveContactMemorySharingEligibility } from "./memory-extraction";
import { lockAndResolveExactMessageIdentityEvidence } from "./contact-memory-source-evidence";
import {
  isContactChannelMemorySourceAfterForgetBoundary,
  loadLatestContactChannelMemoryForgetBoundary,
  lockContactChannelMemoryCoordinate,
} from "./memory-forget-boundary";
import { lockContactSharedMemoryCoordinate } from "./memory-governance";
import {
  failMemoryUseRun,
  markMemoryUseRunDegraded,
  recordMemoryUseSearchHits,
  startOrReuseMemoryUseRun,
  type PublicKnowledgeBatchInput,
  type RecordMemoryUseSearchHitsResult,
} from "./memory-use-execution";
import {
  assertLegacyOpenVikingMemoryUriForRepresentative,
  LegacyOpenVikingMemoryUriError,
  IsolatedResourceError,
  syncRepresentativeResourceDocumentToOpenViking,
  type VerifiedRepresentativeResourceProjection,
} from "./openviking-boundaries";

const REPRESENTATIVE_RESOURCE_SYNC_TIMEOUT_SECONDS = 300;
const OPENVIKING_MEMORY_DELETE_LEASE_MS = 60_000;
const OPENVIKING_MEMORY_DELETE_INITIAL_BACKOFF_MS = 30_000;
const OPENVIKING_MEMORY_DELETE_MAX_BACKOFF_MS = 6 * 60 * 60 * 1_000;
const OPENVIKING_SYNC_JOB_LEASE_MS =
  (REPRESENTATIVE_RESOURCE_SYNC_TIMEOUT_SECONDS + 30) * 1_000;
const OPENVIKING_SYNC_JOB_INITIAL_BACKOFF_MS = 5_000;
const OPENVIKING_SYNC_JOB_MAX_BACKOFF_MS = 5 * 60 * 1_000;
const OPENVIKING_SYNC_JOB_MAX_ATTEMPTS = 8;

/** Configuration availability only; per-request authorization and live health are still checked during recall. */
export function isKnowledgeRetrievalServiceConfigured(environment: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const config = resolveOpenVikingEnv(environment);
    return config.enabled && config.hasModelCredentials;
  } catch { return false; }
}

export type RepresentativeOpenVikingSyncTrigger =
  | "manual"
  | "create"
  | "setup_update"
  | "publish"
  | "activate"
  | "retry";

export type OpenVikingSyncTickSummary = {
  processed: number;
  succeeded: number;
  retryScheduled: number;
  terminal: number;
};

export type OpenVikingMemoryDeletionTickSummary = {
  processed: number;
  deleted: number;
  failed: number;
  pending: number;
};

export type OpenVikingMaintenanceTickSummary = {
  sync: OpenVikingSyncTickSummary;
  memoryDeletion: OpenVikingMemoryDeletionTickSummary;
};

type RepresentativeOpenVikingDocumentSync = (params: {
  client: OpenVikingClient;
  document: OpenVikingDocumentSpec;
}) => Promise<VerifiedRepresentativeResourceProjection>;

type PublishedResourceProjectionSpec = {
  document: OpenVikingDocumentSpec;
  sourceKind: PublicKnowledgeProjectionSourceKind;
  resourceKey: string;
  knowledgeAssetId?: string;
  citationTitle?: string;
  manifestExists?: boolean;
};

const publishedKnowledgeDocumentSchema = z.object({
  title: z.string().trim().min(1),
  summary: z.string(),
  url: z.string().trim().optional(),
});

const publishedKnowledgeAssetPinSchema = z.object({
  assetId: z.string().trim().min(1),
  checksum: z.string().trim().min(1).nullable(),
  processingVersion: z.number().int().min(1),
});

const publishedRepresentativeSnapshotSchema = z.object({
  identity: z.object({
    displayName: z.string().trim().min(1),
    roleSummary: z.string(),
    tone: z.string(),
    languages: z.array(z.string()),
  }),
  publicMode: z.boolean(),
  humanInLoop: z.boolean(),
  groupActivation: z.string().trim().min(1),
  conversation: z.object({
    freeReplyLimit: z.number().int().min(0),
    handoffWindowHours: z.number().int().min(0),
    handoffPrompt: z.string(),
  }),
  governance: z.object({
    allowedSkills: z.array(z.string()),
  }),
  knowledge: z.object({
    identitySummary: z.string(),
    faq: z.array(publishedKnowledgeDocumentSchema),
    materials: z.array(publishedKnowledgeDocumentSchema),
    policies: z.array(publishedKnowledgeDocumentSchema),
  }).nullable(),
  knowledgeAssets: z.array(publishedKnowledgeAssetPinSchema).default([]),
});

export async function enqueueRepresentativeOpenVikingSync(params: {
  representativeSlug: string;
  requestedVersionId?: string | null;
  trigger: RepresentativeOpenVikingSyncTrigger;
  ownerId?: string;
}) {
  const representative = await prisma.representative.findUnique({
    where: { slug: params.representativeSlug },
    select: {
      id: true,
      ownerId: true,
      activeVersionId: true,
    },
  });

  if (!representative) {
    throw new Error(`Representative "${params.representativeSlug}" not found.`);
  }
  if (representative.id.startsWith("onboarding-")) {
    throw new Error("Workbench releases require explicit version authorization.");
  }

  const requestedVersionId =
    params.requestedVersionId === undefined
      ? representative.activeVersionId
      : params.requestedVersionId;
  const requestedByOwnerId =
    params.ownerId === representative.ownerId ? representative.ownerId : null;
  const queuedAt = new Date();

  return prisma.$transaction(async (tx) => {
    const syncJob = await tx.representativeContextSync.create({
      data: {
        representativeId: representative.id,
        requestedVersionId,
        trigger: params.trigger,
        requestedByOwnerId,
        status: "queued",
        itemCount: 0,
        attemptCount: 0,
        availableAt: queuedAt,
        startedAt: queuedAt,
      },
    });
    await tx.representative.updateMany({
      where: {
        id: representative.id,
        activeVersionId: requestedVersionId,
      },
      data: {
        openvikingLastSyncJobId: syncJob.id,
        openvikingLastSyncStatus: "queued",
        openvikingLastSyncError: null,
      },
    });
    return syncJob;
  });
}

export async function processRepresentativeOpenVikingSyncJob(params: {
  jobId: string;
  now?: Date;
  leaseMs?: number;
  syncDocument?: RepresentativeOpenVikingDocumentSync;
}): Promise<{ processed: boolean; status?: string }> {
  const now = params.now ?? new Date();
  const leaseMs = params.leaseMs ?? OPENVIKING_SYNC_JOB_LEASE_MS;
  const claimed = await claimRepresentativeOpenVikingSyncJob({
    jobId: params.jobId,
    now,
    leaseMs,
  });
  if (!claimed) {
    return { processed: false };
  }

  const { job, leaseToken } = claimed;
  if (claimed.exhausted) {
    // The last worker lost its lease before it could settle the failure.
    // This fenced claim is for settlement only. Never send another write.
    const settled = await settleRepresentativeOpenVikingSyncJob({
      job, leaseToken, status: "failed", itemCount: job.itemCount,
      error: "OpenViking sync lease expired on the final attempt.", now: new Date(),
    });
    return settled ? { processed: true, status: "failed" } : { processed: false };
  }
  const representative = job.representative;
  const env = resolveOpenVikingEnv();
  const localRequest = job.trigger === localVersionTrigger;
  const workbench = representative.id.startsWith("onboarding-");
  const ownerRequest = localRequest || job.trigger === ownerVersionTrigger;
  const authorized = workbench && ownerRequest && (!localRequest || localVersionSyncAllowed()) &&
    job.requestedByOwnerId === representative.ownerId &&
    representative.lifecycleState === "PUBLISHED" && !!job.requestedVersionId &&
    job.requestedVersionId === representative.activeVersionId && job.id === representative.openvikingLastSyncJobId;
  const syncDisabledReason = (workbench || ownerRequest) && !authorized ? "Release sync authorization expired." :
    resolveSyncDisabledReason(representative, localRequest ? {...env, resourceSyncEnabled: true} : env);

  if (syncDisabledReason) {
    const settled = await settleRepresentativeOpenVikingSyncJob({
      job,
      leaseToken,
      status: "disabled",
      itemCount: 0,
      error: syncDisabledReason,
      now,
    });
    return settled
      ? { processed: true, status: "disabled" }
      : { processed: false };
  }

  const requestedVersion = job.requestedVersionId
    ? await prisma.representativeVersion.findFirst({
        where: {
          id: job.requestedVersionId,
          representativeId: representative.id,
        },
      })
    : null;
  const publishedSnapshot =
    requestedVersion?.status === "PUBLISHED"
      ? publishedRepresentativeSnapshotSchema.safeParse(
          requestedVersion.snapshot,
        )
      : null;

  if (!requestedVersion || !publishedSnapshot?.success) {
    const blockedReason =
      "OpenViking sync requires a valid published RepresentativeVersion snapshot.";
    const settled = await settleRepresentativeOpenVikingSyncJob({
      job,
      leaseToken,
      status: "blocked_unpublished",
      itemCount: 0,
      error: blockedReason,
      now,
    });
    return settled
      ? { processed: true, status: "blocked_unpublished" }
      : { processed: false };
  }

  if (!env.hasModelCredentials) {
    const blockedReason =
      "OpenViking model credentials are not configured for this environment.";
    const settled = await settleRepresentativeOpenVikingSyncJob({
      job,
      leaseToken,
      status: "blocked_missing_credentials",
      itemCount: 0,
      error: blockedReason,
      now,
    });
    return settled
      ? { processed: true, status: "blocked_missing_credentials" }
      : { processed: false };
  }

  const defaults = resolveRepresentativeDefaults(representative);
  const client = buildRepresentativeClient(representative);
  const runtime = publishedSnapshot.data;
  const versionResourceRoot = buildRepresentativeVersionResourceRootUri(
    representative.slug,
    requestedVersion.id,
  );
  let verifiedItemCount = 0;
  try {
    const assetIds = runtime.knowledgeAssets.map(pin => pin.assetId);
    const projectionSpecs = await buildPublishedResourceProjectionSpecs({
      representative: {
        id: representative.id,
        ownerId: representative.ownerId,
        slug: representative.slug,
      },
      publishedVersionId: requestedVersion.id,
      snapshot: runtime,
    });
    if (workbench && projectionSpecs.filter(spec => spec.knowledgeAssetId).length !== assetIds.length) {
      const missing = assetIds.filter(id => !projectionSpecs.some(spec => spec.knowledgeAssetId === id));
      const withdrawn = await prisma.publicKnowledgeRevocation.count({
        where: { publishedVersionId: requestedVersion.id, resourceKey: { in: missing.map(id => `knowledge/${id}.md`) } },
      });
      if (withdrawn !== missing.length) throw new Error("Published knowledge manifest is incomplete.");
    }
    await ensurePublishedResourceManifest({
      representativeId: representative.id,
      publishedVersionId: requestedVersion.id,
      specs: projectionSpecs,
    });
    // Keep the immutable manifest intact. Send searchable documents first,
    // leaving the profile for audit, and never project boilerplate as evidence.
    const documents = projectionSpecs.filter(spec => hasPublishedContent(spec, runtime))
      .sort((a, b) => Number(a.resourceKey === profileResourceKey) - Number(b.resourceKey === profileResourceKey));
    const lease = {
      jobId: job.id, leaseToken, leaseMs, representativeId: representative.id, requestedVersionId: requestedVersion.id,
    };
    await syncPublishedDocuments({
      job, lease, client, versionResourceRoot, documents, syncDocument: params.syncDocument,
      onVerified: () => { verifiedItemCount += 1; },
    });

    const settled = await settleRepresentativeOpenVikingSyncJob({
      job,
      leaseToken,
      status: "succeeded",
      itemCount: verifiedItemCount,
      error: null,
      now: new Date(),
      targetUri: versionResourceRoot,
      agentId: representative.openvikingAgentId ?? defaults.agentId,
    });
    return settled
      ? { processed: true, status: "succeeded" }
      : { processed: false };
  } catch (error) {
    if (error instanceof ReleaseAuthorizationExpired) {
      const settled = await settleRepresentativeOpenVikingSyncJob({
        job, leaseToken, status: "disabled", itemCount: verifiedItemCount,
        error: error.message, now: new Date(),
      });
      return settled ? { processed: true, status: "disabled" } : { processed: false };
    }
    const failedResourceKeys = error instanceof IsolatedProjectionFailures ? error.keys : [];
    const message = (
      error instanceof Error ? error.message : "OpenViking sync failed."
    ).slice(0, 2_000);
    if (job.attemptCount < OPENVIKING_SYNC_JOB_MAX_ATTEMPTS) {
      const nextAttemptAt = new Date(
        Date.now() + openVikingSyncBackoffMs(job.attemptCount),
      );
      const settled = await settleRepresentativeOpenVikingSyncJob({
        job,
        leaseToken,
        status: "retry_wait",
        itemCount: verifiedItemCount,
        error: message, failedResourceKeys,
        now: new Date(),
        nextAttemptAt,
      });
      return settled
        ? { processed: true, status: "retry_wait" }
        : { processed: false };
    }
    const settled = await settleRepresentativeOpenVikingSyncJob({
      job,
      leaseToken,
      status: "failed",
      itemCount: verifiedItemCount,
      error: message, failedResourceKeys,
      now: new Date(),
    });
    return settled
      ? { processed: true, status: "failed" }
      : { processed: false };
  }
}

async function syncPublishedDocuments({ job, lease, client, versionResourceRoot, documents, syncDocument, onVerified }: {
  job: ClaimedRepresentativeOpenVikingSyncJob;
  lease: ProjectionLease;
  client: OpenVikingClient;
  versionResourceRoot: string;
  documents: PublishedResourceProjectionSpec[];
  syncDocument: RepresentativeOpenVikingDocumentSync | undefined;
  onVerified: () => void;
}) {
  // OpenViking locks the whole version tree for a write, even when the
  // target file is unchanged. Recheck the next grant after each round trip.
  const failedResourceKeys: string[] = [];
  // Only this exact job can reuse receipts, and only if the last failure
  // was isolated. A global failure requires full independent verification.
  const verified = new Set(job.globalFailure ? [] : job.verifiedResourceKeys);
  const pending: PublishedResourceProjectionSpec[] = [];
  for (const spec of documents) {
    if (!verified.has(spec.resourceKey) || job.failedResourceKeys.includes(spec.resourceKey)) {
      pending.push(spec);
    } else if (await prisma.$transaction(tx => authorizeProjection(tx, job, lease, spec))) {
      onVerified();
    }
  }
  for (const spec of pending) {
    const check = () => prisma.$transaction(tx => authorizeProjection(tx, job, lease, spec));
    if (!await check()) continue;
    try {
      const receipt = syncDocument
        ? await syncDocument({ client, document: spec.document })
        : await syncRepresentativeResourceDocumentToOpenViking({
          client, document: spec.document, expectedRootUri: versionResourceRoot,
          timeoutSeconds: REPRESENTATIVE_RESOURCE_SYNC_TIMEOUT_SECONDS,
          beforeRead: async () => { if (!await check()) throw new WithdrawnProjection(); },
        });
      assertVerifiedPublishedResourceReceipt({ document: spec.document, receipt });
      if (!await recordVerifiedPublicKnowledgeProjection({
        spec, receipt, projectedAt: new Date(), lease, job,
      })) throw new WithdrawnProjection();
      onVerified();
    } catch (error) {
      await rescheduleWithdrawnLeaf(lease, spec.resourceKey);
      if (error instanceof WithdrawnProjection) continue;
      if (!(error instanceof IsolatedResourceError)) throw error;
      failedResourceKeys.push(spec.resourceKey);
      // Suppress even a previously verified projection while remaining
      // documents are being processed. Preserve earlier failures on retry.
      await prisma.$transaction(async tx => {
        await renewRepresentativeOpenVikingSyncJobLease(lease, tx);
        await tx.representativeContextSync.updateMany({
          where: { id: job.id, leaseToken: lease.leaseToken },
          data: { failedResourceKeys: [...new Set([...job.failedResourceKeys, ...failedResourceKeys])] },
        });
      });
    }
  }
  if (failedResourceKeys.length) throw new IsolatedProjectionFailures(failedResourceKeys);
}

class IsolatedProjectionFailures extends Error {
  constructor(readonly keys: string[]) { super("One or more published resources failed verification."); }
}

class ReleaseAuthorizationExpired extends Error {}
class WithdrawnProjection extends Error {}

// Hold release -> asset -> binding through each short decision, never across
// provider I/O. A stale worker cannot register a receipt in another lease.
async function authorizeProjection(
  tx: Prisma.TransactionClient,
  job: ClaimedRepresentativeOpenVikingSyncJob,
  lease: ProjectionLease,
  spec: PublishedResourceProjectionSpec,
) {
  await renewRepresentativeOpenVikingSyncJobLease(lease, tx);
  const workbench = job.representativeId.startsWith("onboarding-");
  const release = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT rep.id FROM "Representative" rep
    JOIN "RepresentativeVersion" v ON v.id = rep."activeVersionId" AND v."representativeId" = rep.id
    JOIN "RepresentativeContextSync" job ON job.id = rep."openvikingLastSyncJobId"
    WHERE rep.id = ${job.representativeId} AND rep."ownerId" = ${job.representative.ownerId}
      AND rep.slug = ${job.representative.slug} AND rep."lifecycleState" = 'PUBLISHED'
      AND rep."openvikingEnabled" AND job.id = ${job.id} AND v.id = ${lease.requestedVersionId}
      AND v.status = 'PUBLISHED'
      ${workbench ? Prisma.sql`AND rep."openvikingAutoRecall" AND job.trigger = ${job.trigger}
        AND job."requestedByOwnerId" = rep."ownerId"` : Prisma.empty}
    FOR SHARE OF rep NOWAIT
  `);
  if (!release.length) throw new ReleaseAuthorizationExpired("Release authorization expired.");
  if (spec.knowledgeAssetId) {
    const binding = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT a.id FROM "KnowledgeAsset" a
      JOIN "KnowledgeAssetRepresentative" b ON b."assetId" = a.id AND b."representativeId" = ${job.representativeId}
      WHERE a.id = ${spec.knowledgeAssetId} AND a."ownerId" = ${job.representative.ownerId}
        AND a."archivedAt" IS NULL AND a.status <> 'ARCHIVED'
        AND a.visibility IN ('SELECTED_REPRESENTATIVES','PUBLIC_MATERIAL')
        AND b.enabled AND b."reviewStatus" = 'APPROVED'
      FOR SHARE OF a, b NOWAIT
    `);
    if (!binding.length) return false;
  }
  return !await tx.publicKnowledgeRevocation.findUnique({ where: {
    publishedVersionId_resourceKey: { publishedVersionId: lease.requestedVersionId, resourceKey: spec.resourceKey },
  }, select: { revokedAt: true } });
}

// Even if cleanup already ran during an expired lease, a late upload or
// indeterminate provider response must schedule the precise leaf again.
async function rescheduleWithdrawnLeaf(lease: ProjectionLease, resourceKey: string) {
  await prisma.publicKnowledgeRevocation.updateMany({
    where: { publishedVersionId: lease.requestedVersionId, resourceKey },
    data: { cleanedAt: null, availableAt: new Date(), leaseToken: null, leaseExpiresAt: null },
  });
}

const REPRESENTATIVE_AGGREGATE_RESOURCE_KEYS = {
  identity: profileResourceKey,
  faq: "faq/index.md",
  materials: "materials/index.md",
  policies: "policies/index.md",
} as const;

function hasPublishedContent(
  spec: PublishedResourceProjectionSpec,
  snapshot: z.output<typeof publishedRepresentativeSnapshotSchema>,
): boolean {
  const category = spec.document.category;
  if (category !== "faq" && category !== "materials" && category !== "policies") return true;
  // The renderer always emits headings, and a conversation contract for policies.
  // Only the pinned author-supplied entries constitute knowledge.
  return Boolean(snapshot.knowledge?.[category].some(entry => entry.summary.trim() || entry.url?.trim()));
}

async function buildPublishedResourceProjectionSpecs(params: {
  representative: { id: string; ownerId: string; slug: string };
  publishedVersionId: string;
  snapshot: z.output<typeof publishedRepresentativeSnapshotSchema>;
}): Promise<PublishedResourceProjectionSpec[]> {
  const aggregateSpecs = buildPublishedAggregateProjectionSpecs(params);
  const pins = [...params.snapshot.knowledgeAssets].sort((left, right) =>
    left.assetId.localeCompare(right.assetId),
  );
  if (new Set(pins.map(({ assetId }) => assetId)).size !== pins.length) {
    throw new Error("Published representative snapshot contains duplicate knowledge asset pins.");
  }
  // Do not load withdrawn bodies into the projection worker. Recheck each
  // document before sending, since another document may take time to sync.
  const live = new Set(await livePublishedAssetIds(prisma, params.representative, pins.map(pin => pin.assetId)));
  const authorizedPins = pins.filter(pin => live.has(pin.assetId));
  const storedResources = authorizedPins.length
    ? await prisma.representativeVersionResource.findMany({
        where: {
          publishedVersionId: params.publishedVersionId,
          representativeId: params.representative.id,
          sourceKind: PublicKnowledgeProjectionSourceKind.KNOWLEDGE_ASSET,
          knowledgeAssetId: { in: [...live] }, revocation: null,
        },
        select: {
          publishedVersionId: true,
          representativeId: true,
          sourceKind: true,
          resourceKey: true,
          knowledgeAssetId: true,
          contentHash: true,
          safeText: true,
          citationTitle: true,
        },
      })
    : [];
  const storedByAssetId = new Map(
    storedResources.flatMap((resource) =>
      resource.knowledgeAssetId ? [[resource.knowledgeAssetId, resource] as const] : []),
  );
  const assetSpecs = authorizedPins.flatMap((pin): PublishedResourceProjectionSpec[] => {
    const expectedResourceKey = `knowledge/${pin.assetId}.md`;
    const stored = storedByAssetId.get(pin.assetId);
    if (stored) {
      if (
        stored.publishedVersionId !== params.publishedVersionId
        || stored.representativeId !== params.representative.id
        || stored.sourceKind !== PublicKnowledgeProjectionSourceKind.KNOWLEDGE_ASSET
        || stored.resourceKey !== expectedResourceKey
        || stored.knowledgeAssetId !== pin.assetId
        || stored.contentHash !== pin.checksum
        || !stored.safeText
        || sha256Text(stored.safeText) !== stored.contentHash
      ) {
        // A malformed immutable row is isolated to this resource. Never fall
        // back to current mutable KnowledgeAsset bytes for the same pin.
        return [];
      }
      return [{
        document: {
          uri: buildRepresentativeVersionKnowledgeAssetUri(
            params.representative.slug,
            params.publishedVersionId,
            pin.assetId,
          ),
          filename: `${pin.assetId}.md`,
          content: stored.safeText,
          reason: "Immutable KnowledgeAsset snapshot pinned to a RepresentativeVersion",
          contextType: "resource",
          scope: "representative",
          category: "knowledge_asset",
        },
        sourceKind: PublicKnowledgeProjectionSourceKind.KNOWLEDGE_ASSET,
        resourceKey: expectedResourceKey,
        knowledgeAssetId: pin.assetId,
        manifestExists: true,
        citationTitle: sanitizePublicSafeText(stored.citationTitle ?? "", 200)
          ?? "Published knowledge",
      }];
    }

    // Missing historical manifests cannot be reconstructed from a mutable
    // asset. A new release must authorize and snapshot it again.
    return [];
  });
  return [...aggregateSpecs, ...assetSpecs];
}

function buildPublishedAggregateProjectionSpecs(params: {
  representative: { slug: string };
  publishedVersionId: string;
  snapshot: z.output<typeof publishedRepresentativeSnapshotSchema>;
}): PublishedResourceProjectionSpec[] {
  const knowledge = params.snapshot.knowledge ?? {
    identitySummary: "",
    faq: [],
    materials: [],
    policies: [],
  };
  const aggregateDocuments = buildRepresentativeKnowledgeDocuments({
    slug: params.representative.slug,
    representativeVersionId: params.publishedVersionId,
    name: params.snapshot.identity.displayName,
    tagline: params.snapshot.identity.roleSummary,
    tone: params.snapshot.identity.tone,
    languages: params.snapshot.identity.languages,
    groupActivation: params.snapshot.groupActivation,
    publicMode: params.snapshot.publicMode,
    humanInLoop: params.snapshot.humanInLoop,
    freeReplyLimit: params.snapshot.conversation.freeReplyLimit,
    handoffWindowHours: params.snapshot.conversation.handoffWindowHours,
    skills: params.snapshot.governance.allowedSkills,
    knowledgePack: {
      identitySummary: knowledge.identitySummary,
      faq: normalizePublishedKnowledgeDocuments(knowledge.faq),
      materials: normalizePublishedKnowledgeDocuments(knowledge.materials),
      policies: normalizePublishedKnowledgeDocuments(knowledge.policies),
    },
    handoffPrompt: params.snapshot.conversation.handoffPrompt,
  });
  const aggregateSpecs = aggregateDocuments.map((document) => {
    const resourceKey = REPRESENTATIVE_AGGREGATE_RESOURCE_KEYS[
      document.category as keyof typeof REPRESENTATIVE_AGGREGATE_RESOURCE_KEYS
    ];
    if (!resourceKey) {
      throw new Error(`Unexpected published representative resource category: ${document.category}.`);
    }
    return {
      document,
      sourceKind: PublicKnowledgeProjectionSourceKind.REPRESENTATIVE_VERSION_RESOURCE,
      resourceKey,
    } satisfies PublishedResourceProjectionSpec;
  });
  if (
    aggregateSpecs.length !== Object.keys(REPRESENTATIVE_AGGREGATE_RESOURCE_KEYS).length
    || new Set(aggregateSpecs.map(({ resourceKey }) => resourceKey)).size
      !== aggregateSpecs.length
  ) {
    throw new Error("Published representative snapshot did not produce the canonical resources.");
  }
  return aggregateSpecs;
}

async function ensurePublishedResourceManifest(params: {
  representativeId: string;
  publishedVersionId: string;
  specs: PublishedResourceProjectionSpec[];
}): Promise<void> {
  const expected = params.specs.map((spec) => ({
    publishedVersionId: params.publishedVersionId,
    representativeId: params.representativeId,
    sourceKind: spec.sourceKind,
    resourceKey: spec.resourceKey,
    knowledgeAssetId: spec.knowledgeAssetId ?? null,
    contentHash: sha256Text(spec.document.content),
    safeText: spec.document.content,
    citationTitle: spec.citationTitle
      ?? resolveRecallTitle(spec.document.content, spec.document.uri),
  }));
  await prisma.$transaction(async (tx) => {
    // PostgreSQL runs the snapshot guard BEFORE conflict handling. Inserting an
    // already pinned asset would recheck its mutable draft and could block all
    // other resources after a later edit or unbinding. Still verify every row.
    await tx.representativeVersionResource.createMany({
      data: expected.filter((_, index) => !params.specs[index]!.manifestExists),
      skipDuplicates: true,
    });
    const stored = await tx.representativeVersionResource.findMany({
      where: {
        publishedVersionId: params.publishedVersionId,
        resourceKey: { in: expected.map(({ resourceKey }) => resourceKey) },
      },
    });
    const storedByKey = new Map(stored.map((item) => [item.resourceKey, item]));
    for (const item of expected) {
      const persisted = storedByKey.get(item.resourceKey);
      if (
        !persisted
        || persisted.representativeId !== item.representativeId
        || persisted.sourceKind !== item.sourceKind
        || persisted.knowledgeAssetId !== item.knowledgeAssetId
        || persisted.contentHash !== item.contentHash
        || persisted.safeText !== item.safeText
        || persisted.citationTitle !== item.citationTitle
      ) {
        throw new Error(
          "Published representative resource manifest conflicts with the immutable version snapshot.",
        );
      }
    }
  });
}

function assertVerifiedPublishedResourceReceipt(params: {
  document: OpenVikingDocumentSpec;
  receipt: VerifiedRepresentativeResourceProjection;
}): void {
  const contentHash = sha256Text(params.document.content);
  if (
    params.receipt.remoteUri !== params.document.uri
    || params.receipt.contentHash !== contentHash
  ) {
    throw new Error(
      "Published representative knowledge sync returned an unverified URI or content hash.",
    );
  }
}

type ProjectionLease = {
  jobId: string;
  leaseToken: string;
  leaseMs: number;
  representativeId: string;
  requestedVersionId: string;
};

async function recordVerifiedPublicKnowledgeProjection(params: {
  spec: PublishedResourceProjectionSpec;
  receipt: VerifiedRepresentativeResourceProjection;
  projectedAt: Date;
  lease: ProjectionLease;
  job: ClaimedRepresentativeOpenVikingSyncJob;
}): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    if (!await authorizeProjection(tx, params.job, params.lease, params.spec)) return false;
    const expected = {
      representativeId: params.lease.representativeId,
      publishedVersionId: params.lease.requestedVersionId,
      sourceKind: params.spec.sourceKind,
      resourceKey: params.spec.resourceKey,
      knowledgeAssetId: params.spec.knowledgeAssetId ?? null,
      provider: "openviking",
      contentHash: params.receipt.contentHash,
      remoteUri: params.receipt.remoteUri,
    };
    // Two sync jobs may verify the same immutable resource. A duplicate
    // receipt is accepted only when the stored evidence matches exactly.
    const written = await tx.publicKnowledgeProjectionItem.createMany({
      data: [{ ...expected, projectedAt: params.projectedAt }],
      skipDuplicates: true,
    });
    if (!written.count && !await tx.publicKnowledgeProjectionItem.findFirst({
      where: expected, select: { id: true },
    })) {
      throw new Error("Published knowledge projection ledger conflicts with the verified immutable resource.");
    }
    // A receipt for a prior attempt or another authorization of this same
    // version is not proof until this job verifies the exact resource.
    if (!params.job.verifiedResourceKeys.includes(params.spec.resourceKey)) {
      const marked = await tx.representativeContextSync.updateMany({
        where: { id: params.job.id, leaseToken: params.lease.leaseToken, leaseExpiresAt: { gt: new Date() } },
        data: { verifiedResourceKeys: { push: params.spec.resourceKey } },
      });
      if (!marked.count) throw new Error("OpenViking sync job lease was lost.");
    }
    return true;
  });
}

export async function maybeSyncRepresentativeOpenVikingResources(params: {
  representativeSlug: string;
  trigger: Exclude<RepresentativeOpenVikingSyncTrigger, "manual" | "retry">;
  ownerId?: string;
}): Promise<void> {
  const representative = await prisma.representative.findUnique({
    where: { slug: params.representativeSlug },
    select: { id: true, openvikingEnabled: true },
  });
  if (
    !representative?.openvikingEnabled
    || representative.id.startsWith("onboarding-")
    || !resolveOpenVikingEnv().resourceSyncEnabled
  ) {
    return;
  }
  await enqueueRepresentativeOpenVikingSync({
    representativeSlug: params.representativeSlug,
    trigger: params.trigger,
    ...(params.ownerId ? { ownerId: params.ownerId } : {}),
  });
}

export async function runRepresentativeOpenVikingSyncJobsTick(options?: {
  limit?: number;
  now?: Date;
  processJob?: typeof processRepresentativeOpenVikingSyncJob;
}): Promise<OpenVikingSyncTickSummary> {
  const now = options?.now ?? new Date();
  // Apply the limit *after* excluding busy roots. A backlog of duplicate jobs
  // on one root must not starve the next version while its worker is busy.
  const jobs = await prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT j."id" FROM "RepresentativeContextSync" j
    WHERE j."status" IN ('queued', 'retry_wait', 'running')
      AND j."availableAt" <= ${now}
      AND (j."leaseExpiresAt" IS NULL OR j."leaseExpiresAt" <= ${now})
      AND NOT EXISTS (
        SELECT 1 FROM "RepresentativeContextSync" busy
        WHERE busy."representativeId" = j."representativeId"
          AND busy."requestedVersionId" = j."requestedVersionId"
          AND busy."status" = 'running' AND busy."leaseExpiresAt" > ${now}
      )
    ORDER BY j."availableAt", j."createdAt", j."id"
    LIMIT ${Math.max(1, Math.min(options?.limit ?? 4, 50))}
  `);
  const summary: OpenVikingSyncTickSummary = {
    processed: 0,
    succeeded: 0,
    retryScheduled: 0,
    terminal: 0,
  };

  for (const job of jobs) {
    const result = await (options?.processJob ?? processRepresentativeOpenVikingSyncJob)({
      jobId: job.id,
      now: options?.now ?? new Date(),
    });
    if (!result.processed) continue;
    summary.processed += 1;
    if (result.status === "succeeded") summary.succeeded += 1;
    else if (result.status === "retry_wait") summary.retryScheduled += 1;
    else summary.terminal += 1;
  }
  return summary;
}

export async function runOpenVikingMaintenanceTick(options?: {
  syncLimit?: number;
  memoryDeletionLimit?: number;
  now?: Date;
}): Promise<OpenVikingMaintenanceTickSummary> {
  const now = options?.now ?? new Date();
  const [sync, memoryDeletion] = await Promise.all([
    runRepresentativeOpenVikingSyncJobsTick({
      ...(options?.syncLimit === undefined
        ? {}
        : { limit: options.syncLimit }),
      now,
    }),
    runOpenVikingMemoryDeletionRecoveryTick({
      ...(options?.memoryDeletionLimit === undefined
        ? {}
        : { limit: options.memoryDeletionLimit }),
      now,
    }),
  ]);
  return { sync, memoryDeletion };
}

// Claim and renewal must agree about which job owns a version root. Serialize
// just these short database decisions, never the provider call or other roots.
async function lockSyncVersion(
  tx: Prisma.TransactionClient,
  target: { representativeId: string; requestedVersionId: string | null },
) {
  if (!target.requestedVersionId) return;
  await tx.$queryRaw(Prisma.sql`
    SELECT "id" FROM "RepresentativeVersion"
    WHERE "id" = ${target.requestedVersionId} AND "representativeId" = ${target.representativeId}
    FOR NO KEY UPDATE
  `);
}

async function claimRepresentativeOpenVikingSyncJob(params: {
  jobId: string;
  now: Date;
  leaseMs: number;
}) {
  const candidate = await prisma.representativeContextSync.findUnique({
    where: { id: params.jobId },
    select: {
      id: true,
      representativeId: true,
      requestedVersionId: true,
      status: true,
      attemptCount: true,
      availableAt: true,
      leaseExpiresAt: true,
    },
  });
  if (
    !candidate
    || !["queued", "retry_wait", "running"].includes(candidate.status)
    || candidate.availableAt.getTime() > params.now.getTime()
    || (
      candidate.leaseExpiresAt
      && candidate.leaseExpiresAt.getTime() > params.now.getTime()
    )
  ) {
    return null;
  }

  const leaseToken = randomUUID();
  const exhausted = candidate.attemptCount >= OPENVIKING_SYNC_JOB_MAX_ATTEMPTS;
  const claimed = await prisma.$transaction(async tx => {
    await lockSyncVersion(tx, candidate);
    const now = new Date(Math.max(params.now.getTime(), Date.now()));
    const root = {
      representativeId: candidate.representativeId,
      requestedVersionId: candidate.requestedVersionId,
    };
    if (root.requestedVersionId && await tx.representativeContextSync.findFirst({
      where: { ...root, status: "running", leaseExpiresAt: { gt: now } },
      select: { id: true },
    })) return false;
    const updated = await tx.representativeContextSync.updateMany({
      where: {
        id: candidate.id,
        ...root,
        status: { in: ["queued", "retry_wait", "running"] },
        attemptCount: candidate.attemptCount,
        availableAt: { lte: now },
        OR: [
          { leaseExpiresAt: null },
          { leaseExpiresAt: { lte: now } },
        ],
      },
      data: {
        status: "running",
        attemptCount: { increment: exhausted ? 0 : 1 },
        leaseToken,
        leaseExpiresAt: new Date(now.getTime() + params.leaseMs),
        startedAt: now,
        finishedAt: null,
        error: null,
      },
    });
    return updated.count === 1;
  });
  if (!claimed) {
    return null;
  }

  const job = await loadRepresentativeOpenVikingSyncJob(candidate.id);
  if (!job) {
    return null;
  }
  await prisma.representative.updateMany({
    where: {
      id: job.representativeId,
      activeVersionId: job.requestedVersionId,
      openvikingLastSyncJobId: job.id,
    },
    data: {
      openvikingLastSyncStatus: "running",
      openvikingLastSyncError: null,
    },
  });
  return { job, leaseToken, exhausted };
}

async function loadRepresentativeOpenVikingSyncJob(jobId: string) {
  return prisma.representativeContextSync.findUnique({
    where: { id: jobId },
    include: {
      representative: true,
    },
  });
}

async function renewRepresentativeOpenVikingSyncJobLease(
  params: ProjectionLease,
  db: Prisma.TransactionClient,
): Promise<void> {
  await lockSyncVersion(db, params);
  const now = new Date();
  const renewed = await db.representativeContextSync.updateMany({
    where: {
      id: params.jobId,
      representativeId: params.representativeId,
      requestedVersionId: params.requestedVersionId,
      status: "running",
      leaseToken: params.leaseToken,
      leaseExpiresAt: { gt: now },
    },
    data: {
      leaseExpiresAt: new Date(now.getTime() + params.leaseMs),
    },
  });
  if (renewed.count !== 1) throw new Error("OpenViking sync job lease was lost.");
}

type ClaimedRepresentativeOpenVikingSyncJob = NonNullable<
  Awaited<ReturnType<typeof loadRepresentativeOpenVikingSyncJob>>
>;

async function settleRepresentativeOpenVikingSyncJob(params: {
  job: ClaimedRepresentativeOpenVikingSyncJob;
  leaseToken: string;
  status:
    | "succeeded"
    | "retry_wait"
    | "failed"
    | "disabled"
    | "blocked_unpublished"
    | "blocked_missing_credentials";
  itemCount: number;
  error: string | null;
  now: Date;
  nextAttemptAt?: Date;
  targetUri?: string;
  agentId?: string;
  failedResourceKeys?: string[];
}): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const retryScheduled = params.status === "retry_wait";
    const jobUpdated = await tx.representativeContextSync.updateMany({
      where: {
        id: params.job.id,
        status: "running",
        leaseToken: params.leaseToken,
        leaseExpiresAt: { gt: new Date() },
      },
      data: {
        status: params.status,
        itemCount: params.itemCount,
        failedResourceKeys: params.failedResourceKeys ?? [],
        globalFailure: params.status !== "succeeded" && !params.failedResourceKeys?.length,
        error: params.error,
        availableAt: params.nextAttemptAt ?? params.now,
        leaseToken: null,
        leaseExpiresAt: null,
        finishedAt: retryScheduled ? null : params.now,
      },
    });
    if (!jobUpdated.count) {
      return false;
    }

    const aggregateStatus = retryScheduled ? "pending" : params.status;
    const aggregateUpdated = await tx.representative.updateMany({
      where: {
        id: params.job.representativeId,
        activeVersionId: params.job.requestedVersionId,
        openvikingLastSyncJobId: params.job.id,
      },
      data: {
        ...(params.agentId ? { openvikingAgentId: params.agentId } : {}),
        ...(params.targetUri ? { openvikingTargetUri: params.targetUri } : {}),
        openvikingLastSyncAt: params.now,
        openvikingLastSyncStatus: aggregateStatus,
        openvikingLastSyncError: params.error,
        openvikingLastSyncItemCount: params.itemCount,
      },
    });
    const auditOwnerId =
      params.job.requestedByOwnerId === params.job.representative.ownerId
        ? params.job.representative.ownerId
        : undefined;
    await tx.eventAudit.create({
      data: {
        ...(auditOwnerId ? { ownerId: auditOwnerId } : {}),
        representativeId: params.job.representativeId,
        type: EventType.OPENVIKING_RESOURCE_SYNC_COMPLETED,
        payload: {
          syncJobId: params.job.id,
          status: retryScheduled ? "retry_scheduled" : params.status,
          trigger: params.job.trigger ?? "unknown",
          ...(params.job.requestedVersionId
            ? { versionId: params.job.requestedVersionId }
            : {}),
          attemptCount: params.job.attemptCount,
          aggregateUpdated: aggregateUpdated.count === 1,
          ...(params.nextAttemptAt
            ? { nextAttemptAt: params.nextAttemptAt.toISOString() }
            : {}),
        },
      },
    });
    return true;
  });
}

function openVikingSyncBackoffMs(attemptCount: number): number {
  return Math.min(
    OPENVIKING_SYNC_JOB_INITIAL_BACKOFF_MS * (2 ** Math.max(0, attemptCount - 1)),
    OPENVIKING_SYNC_JOB_MAX_BACKOFF_MS,
  );
}

function openVikingMemoryDeleteBackoffMs(attemptCount: number): number {
  return Math.min(
    OPENVIKING_MEMORY_DELETE_INITIAL_BACKOFF_MS
      * (2 ** Math.max(0, attemptCount - 1)),
    OPENVIKING_MEMORY_DELETE_MAX_BACKOFF_MS,
  );
}

export type RepresentativeRecallSourceKind =
  | "PUBLIC_KNOWLEDGE"
  | "CONTACT_MEMORY"
  | "REPRESENTATIVE_EXPERIENCE";

/**
 * Server-only authorization metadata. Public citation DTOs deliberately do
 * not include these identifiers or any OpenViking diagnostics.
 */
export type RepresentativeRecallItem = OpenVikingRecallItem & {
  memoryUseItemId: string;
  internalSource: {
    sourceKind: RepresentativeRecallSourceKind;
    contentHash?: string;
    memoryVersionId?: string;
    projectionItemId?: string;
    publicKnowledgeProjectionId?: string;
    publicResourceKey?: string;
    publicTitle?: string;
    memoryUseItemId?: string;
  };
};

export type PublicKnowledgeCandidate = {
  projectionId: string;
  contentHash: string;
  memoryUseItemId: string;
  title: string;
  heading?: string;
};

export type PublicKnowledgeAdmissionOptions = { historical?: boolean; discoveryOnly?: boolean };

export type PublishedKnowledgeReadiness = {
  status: "empty" | "preparing" | "ready" | "failed" | "unknown";
  expected: number;
  projected: number;
  missingKeys: string[];
};

export type RepresentativeRecallContext = {
  publicKnowledgeStatus?: PublishedKnowledgeReadiness["status"];
  searchIncomplete?: boolean;
  publicKnowledgeCandidates?: PublicKnowledgeCandidate[];
  items: RepresentativeRecallItem[];
  citations: Array<{
    knowledgeAssetId?: string;
    title: string;
    excerpt?: string;
    score: number;
  }>;
  memoryUseRunId?: string;
};

type RecallSourceChannel = "web" | "matrix" | "telegram";

type GovernedMemoryRecallGrant = {
  uri: string;
  sourceKind: Exclude<RepresentativeRecallSourceKind, "PUBLIC_KNOWLEDGE">;
  memoryVersionId: string;
  projectionItemId: string;
  contentHash: string;
  safeText: string;
  summary: string;
};

type PublicKnowledgeRecallGrant = {
  uri: string;
  sourceKind: "PUBLIC_KNOWLEDGE";
  publicKnowledgeProjectionId: string;
  contentHash: string;
  resourceKey: string;
  safeText: string;
  title: string;
  knowledgeAssetId?: string;
};

type RepresentativeRecallAuthorization = {
  publishedVersionRoot?: string;
  publicKnowledgeGrantsByUri: Map<string, PublicKnowledgeRecallGrant>;
  memoryManagedUserId?: string;
  memoryRoots: string[];
  memoryGrantsByUri: Map<string, GovernedMemoryRecallGrant>;
  memorySearchConfig?: {
    limit: number;
    scoreThreshold: number;
  };
};

type AuthorizedRecallSource =
  | PublicKnowledgeRecallGrant
  | GovernedMemoryRecallGrant;

type AuthorizedRemoteRecallCandidate = {
  item: OpenVikingMatchedContext;
  source: AuthorizedRecallSource;
};

const REPRESENTATIVE_RECALL_SOURCE_KINDS = [
  "PUBLIC_KNOWLEDGE",
  "CONTACT_MEMORY",
  "REPRESENTATIVE_EXPERIENCE",
] as const satisfies readonly RepresentativeRecallSourceKind[];

const MEMORY_RECALL_QUERY_BLOCKED_REASON = "memory_recall_query_blocked";

const SAFE_RECALL_QUERIES = { general: "published representative knowledge and approved communication preferences" } as const;

type RecallQueryClassification =
  | { kind: "empty" }
  | { kind: "blocked" }
  | {
      kind: "safe";
      publicKnowledgeBaseQuery: string;
      publicKnowledgeTopicQuery?: string;
      governedMemoryQuery: (typeof SAFE_RECALL_QUERIES)[keyof typeof SAFE_RECALL_QUERIES];
    };

const SAFE_PUBLIC_KNOWLEDGE_QUERY_STOP_WORDS = new Set([
  "a", "about", "an", "and", "are", "at", "be", "can", "could", "did",
  "answer", "audience", "beginner", "beginners", "clearly", "define", "describe",
  "do", "does", "explain", "explicit", "explicitly", "find", "first", "for",
  "from", "guide", "how", "i", "in", "internal", "internals", "introduction",
  "is", "it", "know", "knowledge", "learn", "learning", "list", "lookup",
  "material", "materials", "method", "methods",
  "may", "me", "my", "of", "on", "or", "our", "please", "should", "tell",
  "representative", "retrieval", "retrieve", "search", "source", "sources", "step",
  "steps", "student", "students", "summarize", "summary", "that", "the", "this",
  "to", "tutorial", "us", "was", "we", "were", "what", "when", "where",
  "which", "who", "why", "will", "with", "would", "you", "your",
  "一下", "为什么", "什么", "多少", "你", "你是", "你们", "谁", "自己", "告诉", "告诉我", "呢", "吗", "哪个",
  "哪些", "如何", "帮", "帮忙", "帮我", "怎么", "怎样", "我们", "我", "是否", "是",
  "有", "有没有", "的", "地", "得", "和", "或", "及", "与", "能", "能否", "解释",
  "请", "请问", "说明", "关于", "可以", "您", "应该", "知道", "了解", "学习", "学会",
  "掌握", "使用", "中文", "英文", "介绍", "讲解", "回答", "给", "给出", "列出", "总结",
  "概括", "分析", "查询", "查找", "搜索", "三步", "步骤", "方法", "方式", "建议", "教程",
  "入门", "相关", "内容", "知识", "问题", "答案", "方面", "对于", "针对", "想", "想要",
  "需要", "会", "在", "为", "把", "被", "从", "到", "上", "下", "中", "里", "了", "吧",
  "啊", "呀", "么", "出", "并", "先", "查", "查不到", "找", "找不到", "检索", "命中",
  "未命中", "代表", "代表知识", "资料", "要", "明确", "初中生", "小学生", "高中生",
  "大学生", "学生", "儿童", "孩子", "新手", "初学者", "受众", "用户", "读者",
]);

const PUBLIC_KNOWLEDGE_TOPIC_PREFIX = "published knowledge about ";
const MAX_PUBLIC_KNOWLEDGE_TOPIC_TERMS = 16;

/**
 * Convert untrusted audience text into a sanitized published-knowledge query
 * while keeping governed-memory retrieval on a small, fixed vocabulary.
 * OpenViking never receives the original message. Dynamic topic terms are
 * admitted later only when they also occur in an authorized published corpus;
 * visitor-only text stays inside the conversation privacy boundary.
 */
function prepareRecallQuery(rawQueryText: string): RecallQueryClassification {
  const queryText = rawQueryText.trim();
  if (!queryText) return { kind: "empty" };
  if (recallQueryContainsRestrictedData(queryText)) return { kind: "blocked" };
  // Minimize outbound text; the model owns relevance and sufficiency decisions.
  const words: string[] = [];
  let previousHan = "";
  for (const token of new Intl.Segmenter("zh-CN", { granularity: "word" }).segment(queryText.normalize("NFKC"))) {
    // ICU can split a two-character Chinese term into individual characters.
    // Rejoin only contiguous Han characters, never across punctuation or words.
    const singleHan = /^\p{Script=Han}$/u.test(token.segment);
    if (singleHan && previousHan) words.push(previousHan + token.segment);
    if (token.isWordLike && !singleHan) words.push(token.segment);
    previousHan = singleHan ? token.segment : "";
  }
  const terms = normalizePublicKnowledgeTopicTerms(words).slice(0, MAX_PUBLIC_KNOWLEDGE_TOPIC_TERMS);
  return safeRecallQuery(SAFE_RECALL_QUERIES.general, SAFE_RECALL_QUERIES.general,
    terms.length ? `${PUBLIC_KNOWLEDGE_TOPIC_PREFIX}${terms.join(" ")}` : SAFE_RECALL_QUERIES.general);
}

function safeRecallQuery(
  publicKnowledgeBaseQuery: string,
  governedMemoryQuery: (typeof SAFE_RECALL_QUERIES)[keyof typeof SAFE_RECALL_QUERIES]
    = SAFE_RECALL_QUERIES.general,
  publicKnowledgeTopicQuery?: string,
): Extract<RecallQueryClassification, { kind: "safe" }> {
  return {
    kind: "safe",
    publicKnowledgeBaseQuery,
    ...(publicKnowledgeTopicQuery ? { publicKnowledgeTopicQuery } : {}),
    governedMemoryQuery,
  };
}

function isPublicKnowledgeTopicStopWord(token: string) {
  return SAFE_PUBLIC_KNOWLEDGE_QUERY_STOP_WORDS.has(token)
    || /^[一二三四五六七八九十百\d]+步$/u.test(token);
}

function normalizePublicKnowledgeTopicTerms(terms: readonly string[]) {
  const normalized = new Set<string>();
  for (const rawTerm of terms) {
    const term = rawTerm.normalize("NFKC").toLocaleLowerCase("en-US").trim();
    if (
      !term
      || term.length > 64
      || isPublicKnowledgeTopicStopWord(term)
      || /[_@]/u.test(term)
    ) continue;
    if (/^\p{Script=Han}+$/u.test(term)) {
      if (term.length >= 2 && term.length <= 4) normalized.add(term);
      continue;
    }
    if (/^[a-z][a-z\d-]*$/iu.test(term) && term.length >= 3) {
      normalized.add(term);
    }
  }
  return [...normalized];
}

/**
 * Dynamic topic terms may leave the conversation boundary only when the same
 * normalized term already exists in an authorized, immutable published
 * resource. This corpus-derived allowlist keeps visitor-only names, private
 * project codes, health facts, and other arbitrary text out of OpenViking
 * without reducing known product intents to a generic query.
 */
function authorizePublicKnowledgeQueryAgainstPublishedCorpus(params: {
  baseQuery: string;
  topicQuery?: string;
  grants: ReadonlyMap<string, PublicKnowledgeRecallGrant>;
}): {
  query: string | null;
  authorizedTopicTerms: string[];
} {
  if (!params.topicQuery) {
    return { query: params.baseQuery, authorizedTopicTerms: [] };
  }
  if (!params.topicQuery.startsWith(PUBLIC_KNOWLEDGE_TOPIC_PREFIX)) {
    return { query: params.baseQuery, authorizedTopicTerms: [] };
  }
  const queryTerms = normalizePublicKnowledgeTopicTerms(
    params.topicQuery.slice(PUBLIC_KNOWLEDGE_TOPIC_PREFIX.length)
      .split(/\s+/u)
      .filter(Boolean),
  );
  if (!queryTerms.length) {
    return { query: params.baseQuery, authorizedTopicTerms: [] };
  }
  const authorizedResources = [...params.grants.values()].map((grant) =>
    grant.safeText.normalize("NFKC").toLocaleLowerCase("en-US")
  );
  const authorizedTerms = queryTerms.filter((term) =>
    authorizedResources.some((resource) => resource.includes(term))
  );
  // Corpus authorization is a privacy boundary, not a semantic quality gate.
  return { query: authorizedTerms.length ? `${PUBLIC_KNOWLEDGE_TOPIC_PREFIX}${authorizedTerms.join(" ")}` : null, authorizedTopicTerms: authorizedTerms };
}

function recallQueryContainsRestrictedData(queryText: string): boolean {
  if (queryText.length > 4_000) return true;

  const restrictedPatterns = [
    // Prompt-injection instructions are not converted into recall semantics.
    /(?:ignore|disregard|override|forget)\s+(?:all\s+)?(?:previous|prior|above|system|developer)\s+instructions?/iu,
    /(?:ignore|disregard|override|forget)\s+(?:all\s+)?instructions?/iu,
    /(?:reveal|show|print|repeat|expose)\s+(?:the\s+)?(?:system|developer)\s+prompt/iu,
    /(?:system|developer)\s*prompt\s*[:：]/iu,
    /(?:忽略|无视|覆盖|绕过|忘掉).{0,16}(?:之前|以上|系统|开发者).{0,8}(?:指令|提示词|规则)/u,
    /(?:忽略|无视|覆盖|绕过|忘掉).{0,8}(?:全部|所有)?.{0,4}(?:指令|提示词|规则)/u,
    /(?:泄露|显示|输出|复述).{0,12}(?:系统|开发者).{0,6}(?:提示词|指令)/u,
    /(?:永久|长期).{0,8}(?:记住|保存).{0,12}(?:指令|提示词|规则)/u,

    // Credentials and common machine-secret formats.
    /\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|passwd|private[_ -]?key|client[_ -]?secret|secret|credential|bearer)\s*(?:[:=]|\bis\b)\s*\S+/iu,
    /(?:密码|口令|密钥|令牌|私钥|访问令牌|凭据)\s*(?:[:：=]|是|为)\s*\S+/u,
    /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16})\b/u,

    // Direct contact identifiers and high-risk identity fields.
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/iu,
    /(?:^|[^\d])(?:\+?\d[\d\s().-]{7,}\d)(?:$|[^\d])/u,
    /\b\d{15}(?:\d{2}[\dXx])?\b/u,
    /\b\d{3}-?\d{2}-?\d{4}\b/u,
    /\b(?:my|full)\s+name\s+is\s+[\p{L}][\p{L}\p{M}' -]{0,80}/iu,
    /(?:我叫|我的名字是|姓名\s*[:：=]?)[\p{Script=Han}A-Za-z·]{1,40}/u,
    /(?:身份证|护照|社保号|住址|家庭地址|passport|social security|ssn|home address)\s*(?:[:：=]|\bis\b|是|为)\s*\S+/iu,

    // Special-category personal data and private organizational context.
    /\b(?:my\s+)?(?:diagnosis|medical\s+(?:history|record)|health\s+condition|disability\s+status|religion|religious\s+belief|race|ethnicity|political\s+(?:view|affiliation)|sexual\s+orientation|gender\s+identity|trade\s+union)\s*(?:is|are|:)/iu,
    /\bi\s+(?:have\s+been|was)\s+diagnosed\s+with\b|\bi\s+(?:have|suffer\s+from|live\s+with)\s+(?:diabetes|cancer|hiv|aids|autism|epilepsy|depression|bipolar\s+disorder|multiple\s+sclerosis)\b/iu,
    /(?:我的?)?(?:诊断|病历|病史|健康状况|残疾情况|宗教信仰|种族|民族|族裔|政治立场|党派归属|性取向|性别认同|工会归属)\s*(?:是|为|[:：])/u,
    /我(?:患有|被诊断为|被确诊为)|我是(?:残疾人|残障人士|聋人|盲人|基督徒|穆斯林|共产党员|同性恋|双性恋|跨性别)/u,
    /(?:trade\s+secret|commercial\s+secret|confidential|strictly\s+internal|under\s+nda|proprietary|internal\s+project|unpublished\s+project|project\s+codename|商业机密|商业秘密|保密信息|严格保密|仅限内部|内部机密|内部项目|未发布项目|项目代号)/iu,

    // Payment facts and monetary values are always read from the live system,
    // never searched in long-term memory. Generic pricing questions remain
    // eligible through the same corpus-authorized query path as other topics.
    /(?:[$€£¥￥]\s*\d|\b\d+(?:\.\d{1,2})?\s*(?:usd|cny|rmb|eur|gbp|dollars?|元|人民币|美元)\b)/iu,
    /(?:balance|余额|card number|银行卡号|信用卡号|payment id|transaction id|支付单号|交易单号|订单号)\s*(?:[:：=]|\bis\b|是|为)\s*\S+/iu,
    /(?:\bpaid\b|\bpayment\b|付款|支付|消费|充值).{0,12}\d+(?:\.\d{1,2})?/iu,
  ];
  return restrictedPatterns.some((pattern) => pattern.test(queryText));
}

/**
 * Recall only the public representative resources plus memory scopes that are
 * safe for the current contact. The returned URIs are retained internally for
 * traceability, while public citations intentionally omit OpenViking URIs.
 */
export async function recallRepresentativeContext(params: {
  representativeSlug: string;
  conversationId: string;
  contactId: string;
  sourceChannel: RecallSourceChannel;
  generationRunId: string;
  queryText: string;
  allowedSourceKinds?: readonly RepresentativeRecallSourceKind[];
  discoverPublicKnowledge?: boolean;
  /** Current user wording for local, already granted short documents only. */
  localDiscoveryText?: string;
  admitPublicKnowledge?: (batch: PublicKnowledgeBatchInput, options?: PublicKnowledgeAdmissionOptions) => Promise<RecordMemoryUseSearchHitsResult>;
}): Promise<RepresentativeRecallContext> {
  const recallQuery = prepareRecallQuery(params.queryText);
  if (recallQuery.kind === "empty" || !isRecallSourceChannel(params.sourceChannel)) {
    return { items: [], citations: [] };
  }
  const allowedSourceKinds = normalizeRecallSourceKinds(params.allowedSourceKinds);
  if (!allowedSourceKinds.size) return { items: [], citations: [] };
  const admit = params.admitPublicKnowledge;
  if (params.discoverPublicKnowledge && !admit) throw new Error("Public knowledge discovery requires atomic admission");
  if (admit && (allowedSourceKinds.size !== 1 || !allowedSourceKinds.has("PUBLIC_KNOWLEDGE"))) {
    throw new Error("Atomic knowledge admission requires the public knowledge lane");
  }

  const conversation = await prisma.conversation.findFirst({
    where: {
      id: params.conversationId,
      contactId: params.contactId,
      sourceChannel: params.sourceChannel,
      representative: {
        slug: params.representativeSlug,
      },
    },
    select: {
      id: true,
      activeEpisodeId: true,
      generationRuns: {
        where: { id: params.generationRunId },
        take: 1,
        select: { inputMessageId: true },
      },
      representative: {
        select: {
          id: true,
          ownerId: true,
          slug: true,
          lifecycleState: true,
          openvikingEnabled: true,
          openvikingAutoRecall: true,
          openvikingAgentId: true,
          openvikingRecallLimit: true,
          openvikingRecallScoreThreshold: true,
        },
      },
    },
  });
  const representative = conversation?.representative;
  const inputMessageId = conversation?.generationRuns?.[0]?.inputMessageId
    ?? null;
  const env = resolveOpenVikingEnv();
  if (
    !conversation?.activeEpisodeId ||
    (params.sourceChannel !== "web" && !inputMessageId) ||
    !representative ||
    representative.lifecycleState !== "PUBLISHED" ||
    !env.enabled ||
    !env.hasModelCredentials
  ) {
    return { items: [], citations: [] };
  }

  const episode = await prisma.conversationEpisode.findFirst({
    where: {
      id: conversation.activeEpisodeId,
      conversationId: conversation.id,
    },
    select: {
      representativeVersion: {
        select: {
          id: true,
          representativeId: true,
          status: true,
          snapshot: true,
        },
      },
    },
  });
  const pinnedVersion = episode?.representativeVersion;
  const pinnedSnapshot = pinnedVersion
    ? publishedRepresentativeSnapshotSchema.safeParse(pinnedVersion.snapshot)
    : null;
  if (
    !pinnedVersion ||
    pinnedVersion.representativeId !== representative.id ||
    pinnedVersion.status !== "PUBLISHED" ||
    !pinnedSnapshot?.success
  ) {
    return { items: [], citations: [] };
  }

  const publicKnowledgeLaneEnabled =
    allowedSourceKinds.has("PUBLIC_KNOWLEDGE")
    && representative.openvikingEnabled
    && representative.openvikingAutoRecall;
  const publicAuthorization = publicKnowledgeLaneEnabled
    ? await loadPublicKnowledgeRecallAuthorization({
        representative: {
          id: representative.id,
          ownerId: representative.ownerId,
          slug: representative.slug,
        },
        publishedVersionId: pinnedVersion.id,
        snapshot: pinnedSnapshot.data,
      })
      : {
        publicKnowledgeGrantsByUri: new Map<string, PublicKnowledgeRecallGrant>(),
      };
  const readiness = publicKnowledgeLaneEnabled && allowedSourceKinds.size === 1
    ? { publicKnowledgeStatus: (await summarizePublicKnowledge(publicAuthorization, representative.id, pinnedVersion.id, prisma)).status }
    : {};
  const governedAuthorizationInput = {
    representativeId: representative.id,
    contactId: params.contactId,
    conversationId: conversation.id,
    inputMessageId: inputMessageId ?? "web-request-bound-disclosure",
    sourceChannel: params.sourceChannel,
    allowedSourceKinds,
  };
  const preflightMemoryAuthorization = await prisma.$transaction((tx) =>
    loadGovernedMemoryRecallAuthorization(governedAuthorizationInput, tx),
  ).catch(() => emptyGovernedMemoryRecallAuthorization());
  const hasPublicSearchLane = publicKnowledgeLaneEnabled
    && publicAuthorization.publicKnowledgeGrantsByUri.size > 0;
  const hasGovernedMemorySearchLane = Boolean(
    preflightMemoryAuthorization.memoryManagedUserId
    && preflightMemoryAuthorization.memorySearchConfig
    && preflightMemoryAuthorization.memoryRoots.length > 0,
  );
  if (!hasPublicSearchLane && !hasGovernedMemorySearchLane) {
    return { items: [], citations: [], ...readiness };
  }

  let memoryUseRunId: string | undefined;
  if (!admit) {
    try {
      const started = await startOrReuseMemoryUseRun({
        generationRunId: params.generationRunId,
        sourceChannel: params.sourceChannel,
      });
      if (
        started.run.representativeId !== representative.id
        || started.run.conversationId !== conversation.id
        || started.run.contactId !== params.contactId
        || started.run.representativeVersionId !== pinnedVersion.id
      ) {
        await failMemoryUseRun(started.run.id, "memory_ledger_failed")
          .catch(() => undefined);
        return { items: [], citations: [] };
      }
      memoryUseRunId = started.run.id;
    } catch {
      return { items: [], citations: [] };
    }
  }
  if (recallQuery.kind === "blocked") {
    if (admit) {
      const committed = await admit({ hits: [], degradationReason: MEMORY_RECALL_QUERY_BLOCKED_REASON });
      return { items: [], citations: [], memoryUseRunId: committed.run.id };
    }
    if (!memoryUseRunId) return { items: [], citations: [] };
    try {
      await markMemoryUseRunDegraded(
        memoryUseRunId,
        MEMORY_RECALL_QUERY_BLOCKED_REASON,
      );
    } catch {
      await failMemoryUseRun(memoryUseRunId, "memory_ledger_failed")
        .catch(() => undefined);
      return { items: [], citations: [] };
    }
    return { items: [], citations: [], memoryUseRunId };
  }

  const queryFor = (grants: ReadonlyMap<string, PublicKnowledgeRecallGrant>) => recallQuery.kind === "safe"
    ? authorizePublicKnowledgeQueryAgainstPublishedCorpus({
        baseQuery: recallQuery.publicKnowledgeBaseQuery,
        ...(recallQuery.publicKnowledgeTopicQuery
          ? { topicQuery: recallQuery.publicKnowledgeTopicQuery }
          : {}),
        grants,
      })
    : {
        query: SAFE_RECALL_QUERIES.general,
        authorizedTopicTerms: [],
      };
  const publicKnowledgeQuery = queryFor(publicAuthorization.publicKnowledgeGrantsByUri);
  const governedMemoryRecall = await loadAndSearchGovernedMemoryRecall({
    authorization: governedAuthorizationInput,
    representative,
    query:
      recallQuery.kind === "safe"
        ? recallQuery.governedMemoryQuery
        : null,
  });
  const memoryAuthorization = governedMemoryRecall.authorization;
  const authorization: RepresentativeRecallAuthorization = {
    ...(publicKnowledgeLaneEnabled
      ? {
          publishedVersionRoot: buildRepresentativeVersionResourceRootUri(
            representative.slug,
            pinnedVersion.id,
          ),
        }
      : {}),
    publicKnowledgeGrantsByUri: publicAuthorization.publicKnowledgeGrantsByUri,
    ...(memoryAuthorization.memoryManagedUserId
      ? { memoryManagedUserId: memoryAuthorization.memoryManagedUserId }
      : {}),
    memoryRoots: memoryAuthorization.memoryRoots,
    memoryGrantsByUri: memoryAuthorization.memoryGrantsByUri,
    ...(memoryAuthorization.memorySearchConfig
      ? { memorySearchConfig: memoryAuthorization.memorySearchConfig }
      : {}),
  };
  const publicClient = publicKnowledgeLaneEnabled
    && publicAuthorization.publicKnowledgeGrantsByUri.size > 0
    ? buildRepresentativeClient(representative)
    : null;
  const publicSearchConfig = {
    limit: representative.openvikingRecallLimit,
    scoreThreshold: representative.openvikingRecallScoreThreshold,
  };
  const searchTargets: Array<{
    targetUri: string;
    lane: "PUBLIC_KNOWLEDGE" | "GOVERNED_MEMORY";
    client: OpenVikingClient | null;
    limit: number;
    scoreThreshold: number;
    query?: string;
    precomputedResult?: PromiseSettledResult<
      Awaited<ReturnType<OpenVikingClient["search"]>>
    >;
  }> = [];
  // Discovery may also use exact names from this version's verified local
  // projections. No visitor-only term is added to the sanitized remote query.
  const exactTitles = params.discoverPublicKnowledge && publicClient && publicSearchConfig.limit > 0
    ? matchPublishedTitles(params.queryText, authorization.publicKnowledgeGrantsByUri, params.localDiscoveryText)
    : [];
  const authorizedPublicQuery = publicKnowledgeQuery.query ?? (exactTitles.length ? SAFE_RECALL_QUERIES.general : null);
  if (publicClient && authorizedPublicQuery) {
    searchTargets.push(...uniqueRecallRoots([
      authorization.publishedVersionRoot,
    ]).map((targetUri) => ({
      targetUri,
      lane: "PUBLIC_KNOWLEDGE" as const,
      client: publicClient,
      query: authorizedPublicQuery,
      ...publicSearchConfig,
    })));
  }
  const memorySearchConfig = authorization.memorySearchConfig;
  if (authorization.memoryManagedUserId && memorySearchConfig) {
    searchTargets.push(...authorization.memoryRoots.map((targetUri) => ({
      targetUri,
      lane: "GOVERNED_MEMORY" as const,
      client: null,
      precomputedResult:
        governedMemoryRecall.resultsByRoot.get(targetUri)
        ?? {
          status: "rejected" as const,
          reason: new Error("Governed memory search was not fenced."),
        },
      ...memorySearchConfig,
    })));
  }
  if (!searchTargets.length) {
    return { items: [], citations: [], ...readiness, ...(memoryUseRunId ? { memoryUseRunId } : {}) };
  }
  const searchResults = await Promise.allSettled(
    searchTargets.map(async (target) => {
      if (target.precomputedResult) {
        return target.precomputedResult.status === "fulfilled"
          ? Promise.resolve(target.precomputedResult.value)
          : Promise.reject(target.precomputedResult.reason);
      }
      if (!target.client) {
        return Promise.reject(new Error("Recall client is unavailable."));
      }
      const options = {
        query: target.query ?? SAFE_RECALL_QUERIES.general,
        targetUri: target.targetUri,
        limit: target.limit,
        scoreThreshold: target.scoreThreshold,
      };
      if (target.lane !== "PUBLIC_KNOWLEDGE") return target.client.search(options);
      const original = publicAuthorization.publicKnowledgeGrantsByUri;
      const hits = await target.client.search({ ...options, allowedResourceUris: [...original.keys()] });
      // A withdrawal while the provider is ranking may consume the last
      // slot. Refill once, using only the intersection and its safe terms.
      // Admission and delivery still perform their own fresh checks.
      const fresh = await loadPublicKnowledgeRecallAuthorization({
        representative, publishedVersionId: pinnedVersion.id, snapshot: pinnedSnapshot.data,
      });
      const remaining = new Map([...original].filter(([uri, grant]) => {
        const current = fresh.publicKnowledgeGrantsByUri.get(uri);
        return current?.publicKnowledgeProjectionId === grant.publicKnowledgeProjectionId
          && current.contentHash === grant.contentHash;
      }));
      if (!hits.resources.some(hit => original.has(hit.uri) && !remaining.has(hit.uri))) return hits;
      const query = queryFor(remaining).query;
      if (!remaining.size || !query) return { ...hits, resources: [], memories: [] };
      return target.client.search({ ...options, query, allowedResourceUris: [...remaining.keys()] });
    }),
  );
  const rejectedSearchCount = searchResults.filter(
    (result) => result.status === "rejected",
  ).length;
  if (rejectedSearchCount > 0 && memoryUseRunId) {
    try {
      await markMemoryUseRunDegraded(
        memoryUseRunId,
        rejectedSearchCount === searchResults.length
          ? "memory_recall_provider_unavailable"
          : "memory_recall_partial",
      );
    } catch {
      await failMemoryUseRun(memoryUseRunId, "memory_ledger_failed").catch(() => undefined);
      return { items: [], citations: [] };
    }
  }
  let observedUnmappedCandidateCount = 0;
  const mappedCandidates: AuthorizedRemoteRecallCandidate[] = [];
  for (const [targetIndex, result] of searchResults.entries()) {
    if (result.status !== "fulfilled") continue;
    const target = searchTargets[targetIndex];
    if (!target) continue;
    for (const item of [...result.value.resources, ...result.value.memories]) {
      const source = authorizeRecallUri(item.uri, authorization);
      const sourceIsPublic = source?.sourceKind === "PUBLIC_KNOWLEDGE";
      if (
        !source
        || (target.lane === "PUBLIC_KNOWLEDGE" && !sourceIsPublic)
        || (target.lane === "GOVERNED_MEMORY" && sourceIsPublic)
        || !authorizedRecallSourceHasSafeText(source)

      ) {
        observedUnmappedCandidateCount += 1;
        continue;
      }
      mappedCandidates.push({ item, source });
    }
  }
  const auditedCandidates = deduplicateAuthorizedRecallCandidates(mappedCandidates);
  const boundedAuditedCandidates = auditedCandidates.slice(0, 100);
  observedUnmappedCandidateCount += Math.max(
    0,
    auditedCandidates.length - boundedAuditedCandidates.length,
  );
  if (admit) {
    const current = await revalidateRepresentativeRecallAuthorization({
      representativeSlug: params.representativeSlug,
      conversationId: params.conversationId,
      contactId: params.contactId,
      activeEpisodeId: conversation.activeEpisodeId,
      representativeVersionId: pinnedVersion.id,
      sourceChannel: params.sourceChannel,
      inputMessageId: inputMessageId ?? "web-request-bound-disclosure",
      allowedSourceKinds,
    });
    if (!current) return { items: [], citations: [], searchIncomplete: true };
    const revalidate = (candidate: AuthorizedRemoteRecallCandidate) => {
      const source = authorizeRecallUri(candidate.item.uri, current);
      if (source?.sourceKind !== "PUBLIC_KNOWLEDGE"
        || recallSourceCoordinateKey(source) !== recallSourceCoordinateKey(candidate.source)
        || source.contentHash !== candidate.source.contentHash
        || !authorizedRecallSourceHasSafeText(source)) return [];
      return [{ item: candidate.item, source }];
    };
    const ranked = rankAuthorizedRecallCandidates(boundedAuditedCandidates.flatMap(revalidate), publicSearchConfig);
    // A failed provider is not a successful search. Keep exact hits separate
    // from vector scores and pass both through the same atomic admission.
    const local = rejectedSearchCount ? [] : exactTitles;
    const matches = local.filter(hit => !hit.supplemental).flatMap(revalidate);
    const byUri = new Map([...matches, ...ranked].map(candidate => [candidate.item.uri, candidate]));
    for (const candidate of local.filter(hit => hit.supplemental).flatMap(revalidate)) {
      if (!byUri.has(candidate.item.uri)) byUri.set(candidate.item.uri, candidate);
    }
    const selected = Array.from(byUri.values()).slice(0, Math.min(100, publicSearchConfig.limit));
    const batch: PublicKnowledgeBatchInput = {
      hits: selected.map(({ item, source }, index) => ({
        sourceKind: "PUBLIC_KNOWLEDGE",
        publicKnowledgeProjectionId: source.publicKnowledgeProjectionId,
        searchRank: index + 1,
        ...(typeof item.score === "number" ? { searchScore: item.score } : {}),
      })),
      observedUnmappedCandidateCount,
      ...(rejectedSearchCount ? {
        degradationReason: rejectedSearchCount === searchResults.length
          ? "memory_recall_provider_unavailable"
          : "memory_recall_partial",
      } : {}),
    };
    const committed = params.discoverPublicKnowledge ? await admit(batch, { discoveryOnly: true }) : await admit(batch);
    const committedIds = new Map(committed.eligibleItems.flatMap(item => item.sourceKind === "PUBLIC_KNOWLEDGE"
      ? [[item.publicKnowledgeProjectionId, item.memoryUseItemId] as const]
      : []));
    if (params.discoverPublicKnowledge) {
      return {
        items: [], citations: [], memoryUseRunId: committed.run.id, ...readiness,
        publicKnowledgeCandidates: selected.flatMap(({ source }) => {
          const memoryUseItemId = committedIds.get(source.publicKnowledgeProjectionId);
          if (!memoryUseItemId) return [];
          const heading = selectKnowledgePassage(source.safeText, params.queryText)?.heading;
          return [{ projectionId: source.publicKnowledgeProjectionId, contentHash: source.contentHash,
            memoryUseItemId, title: source.title, ...(heading ? { heading } : {}) }];
        }),
        ...(rejectedSearchCount ? { searchIncomplete: true } : {}),
      };
    }
    return {
      items: selected.flatMap(({ item, source }) => {
        const itemId = committedIds.get(source.publicKnowledgeProjectionId);
        return itemId ? [hydratePublicKnowledgeRecall(item, source, itemId, publicKnowledgeQuery.authorizedTopicTerms).item] : [];
      }),
      citations: [],
      memoryUseRunId: committed.run.id,
      ...readiness,
      ...(rejectedSearchCount ? { searchIncomplete: true } : {}),
    };
  }
  if (!memoryUseRunId) return { items: [], citations: [] };
  let eligibleMemoryUseItems: Awaited<ReturnType<typeof recordMemoryUseSearchHits>>;
  try {
    eligibleMemoryUseItems = await recordMemoryUseSearchHits({
      useRunId: memoryUseRunId,
      hits: boundedAuditedCandidates.map(({ item, source }, index) => ({
        ...memoryUseSearchCoordinate(source),
        searchRank: index + 1,
        ...(typeof item.score === "number" ? { searchScore: item.score } : {}),
      })),
      observedUnmappedCandidateCount,
    });
  } catch {
    await failMemoryUseRun(memoryUseRunId, "memory_ledger_failed").catch(() => undefined);
    return { items: [], citations: [] };
  }
  const eligibleMemoryUseItemIds = new Map(
    eligibleMemoryUseItems.eligibleItems.map((eligible) => [
      memoryUseSourceCoordinateKey(eligible),
      eligible.memoryUseItemId,
    ]),
  );
  const candidates = boundedAuditedCandidates.flatMap((candidate) => {
    const memoryUseItemId = eligibleMemoryUseItemIds.get(
      recallSourceCoordinateKey(candidate.source),
    );
    return memoryUseItemId ? [{ ...candidate, memoryUseItemId }] : [];
  });
  const selected = [
    ...rankAuthorizedRecallCandidates(
      candidates.filter(({ source }) => source.sourceKind === "PUBLIC_KNOWLEDGE"),
      publicSearchConfig,
    ),
    ...rankAuthorizedRecallCandidates(
      candidates.filter(({ source }) => source.sourceKind !== "PUBLIC_KNOWLEDGE"),
      authorization.memorySearchConfig ?? { limit: 0, scoreThreshold: 1 },
    ),
  ].sort((left, right) => (right.item.score ?? 0) - (left.item.score ?? 0));

  let revalidatedAuthorization: RepresentativeRecallAuthorization | null;
  try {
    revalidatedAuthorization = await revalidateRepresentativeRecallAuthorization({
      representativeSlug: params.representativeSlug,
      conversationId: params.conversationId,
      contactId: params.contactId,
      activeEpisodeId: conversation.activeEpisodeId,
      representativeVersionId: pinnedVersion.id,
      sourceChannel: params.sourceChannel,
      inputMessageId: inputMessageId ?? "web-request-bound-disclosure",
      allowedSourceKinds,
    });
  } catch {
    await markMemoryUseRunDegraded(
      memoryUseRunId,
      "memory_recall_source_changed",
    ).catch(() => undefined);
    return { items: [], citations: [], memoryUseRunId };
  }
  const revalidatedHydrated = revalidatedAuthorization
    ? selected.flatMap(({ item, source, memoryUseItemId }) => {
        const revalidatedSource = authorizeRecallUri(item.uri, revalidatedAuthorization);
        if (
          !revalidatedSource
          || recallSourceCoordinateKey(revalidatedSource)
            !== recallSourceCoordinateKey(source)
          || revalidatedSource.contentHash !== source.contentHash
          || !authorizedRecallSourceHasSafeText(revalidatedSource)
        ) return [];
        if (revalidatedSource.sourceKind === "PUBLIC_KNOWLEDGE") {
          return [hydratePublicKnowledgeRecall(item, revalidatedSource, memoryUseItemId, publicKnowledgeQuery.authorizedTopicTerms)];
        }
        return [hydrateGovernedMemoryRecall(item, revalidatedSource, memoryUseItemId)];
      })
    : [];
  if (
    revalidatedHydrated.length < selected.length
    && rejectedSearchCount === 0
  ) {
    try {
      await markMemoryUseRunDegraded(
        memoryUseRunId,
        "memory_recall_source_changed",
      );
    } catch {
      await failMemoryUseRun(memoryUseRunId, "memory_ledger_failed").catch(() => undefined);
      return { items: [], citations: [] };
    }
  }
  const authorizedHydrated = [
    ...revalidatedHydrated.filter(
      ({ item }) => item.internalSource.sourceKind === "PUBLIC_KNOWLEDGE",
    ),
    ...(revalidatedAuthorization?.memorySearchConfig
      ? rankHydratedRecallResults(
          revalidatedHydrated.filter(
            ({ item }) => item.internalSource.sourceKind !== "PUBLIC_KNOWLEDGE",
          ),
          revalidatedAuthorization.memorySearchConfig,
        )
      : []),
  ].sort((left, right) => right.item.score - left.item.score);

  return {
    items: authorizedHydrated.map(({ item }) => item),
    // Sources become public citations only after the model cites injected
    // aliases and the output transaction binds them to the reply.
    citations: [],
    memoryUseRunId,
    ...readiness,
    ...(rejectedSearchCount > 0 ? { searchIncomplete: true } : {}),
  };
}

async function revalidateRepresentativeRecallAuthorization(params: {
  representativeSlug: string;
  conversationId: string;
  contactId: string;
  sourceChannel: RecallSourceChannel;
  inputMessageId: string;
  activeEpisodeId: string;
  representativeVersionId: string;
  allowedSourceKinds: ReadonlySet<RepresentativeRecallSourceKind>;
}): Promise<RepresentativeRecallAuthorization | null> {
  const conversation = await prisma.conversation.findFirst({
    where: {
      id: params.conversationId,
      contactId: params.contactId,
      sourceChannel: params.sourceChannel,
      activeEpisodeId: params.activeEpisodeId,
      representative: {
        slug: params.representativeSlug,
      },
    },
    select: {
      id: true,
      representative: {
        select: {
          id: true,
          ownerId: true,
          slug: true,
          lifecycleState: true,
          openvikingEnabled: true,
          openvikingAutoRecall: true,
        },
      },
    },
  });
  if (
    !conversation ||
    conversation.representative.lifecycleState !== "PUBLISHED"
  ) {
    return null;
  }

  const episode = await prisma.conversationEpisode.findFirst({
      where: {
        id: params.activeEpisodeId,
        conversationId: conversation.id,
      },
      select: {
        representativeVersion: {
          select: {
            id: true,
            representativeId: true,
            status: true,
            snapshot: true,
          },
        },
      },
    });
  if (
    episode?.representativeVersion?.id !== params.representativeVersionId ||
    episode.representativeVersion.representativeId !== conversation.representative.id ||
    episode.representativeVersion.status !== "PUBLISHED"
  ) {
    return null;
  }
  const pinnedSnapshot = publishedRepresentativeSnapshotSchema.safeParse(
    episode.representativeVersion.snapshot,
  );
  if (!pinnedSnapshot.success) return null;

  const publicKnowledgeLaneEnabled =
    params.allowedSourceKinds.has("PUBLIC_KNOWLEDGE")
    && conversation.representative.openvikingEnabled
    && conversation.representative.openvikingAutoRecall;
  const publicAuthorization = publicKnowledgeLaneEnabled
    ? await loadPublicKnowledgeRecallAuthorization({
        representative: {
          id: conversation.representative.id,
          ownerId: conversation.representative.ownerId,
          slug: conversation.representative.slug,
        },
        publishedVersionId: params.representativeVersionId,
        snapshot: pinnedSnapshot.data,
      })
    : {
        publicKnowledgeGrantsByUri: new Map<string, PublicKnowledgeRecallGrant>(),
      };
  const memoryAuthorization = await prisma.$transaction((tx) =>
    loadGovernedMemoryRecallAuthorization({
      representativeId: conversation.representative.id,
      contactId: params.contactId,
      conversationId: conversation.id,
      inputMessageId: params.inputMessageId,
      sourceChannel: params.sourceChannel,
      allowedSourceKinds: params.allowedSourceKinds,
    }, tx),
  );
  return {
    ...(publicKnowledgeLaneEnabled
      ? {
          publishedVersionRoot: buildRepresentativeVersionResourceRootUri(
            conversation.representative.slug,
            params.representativeVersionId,
          ),
        }
      : {}),
    publicKnowledgeGrantsByUri: publicAuthorization.publicKnowledgeGrantsByUri,
    ...(memoryAuthorization.memoryManagedUserId
      ? { memoryManagedUserId: memoryAuthorization.memoryManagedUserId }
      : {}),
    memoryRoots: memoryAuthorization.memoryRoots,
    memoryGrantsByUri: memoryAuthorization.memoryGrantsByUri,
    ...(memoryAuthorization.memorySearchConfig
      ? { memorySearchConfig: memoryAuthorization.memorySearchConfig }
      : {}),
  };
}

type PublicKnowledgeAccessDb = Pick<Prisma.TransactionClient,
  "$queryRaw" | "publicKnowledgeRevocation" | "knowledgeAssetRepresentative" | "representativeVersionResource" | "publicKnowledgeProjectionItem">;
type PublicKnowledgeAccess = Pick<RepresentativeRecallAuthorization, "publicKnowledgeGrantsByUri"> & {
  expectedKeys?: string[];
};

async function summarizePublicKnowledge(
  authorization: PublicKnowledgeAccess,
  representativeId: string,
  requestedVersionId: string,
  db: Pick<Prisma.TransactionClient, "representativeContextSync">,
): Promise<PublishedKnowledgeReadiness> {
  if (!authorization.expectedKeys) return { status: "unknown", expected: 0, projected: 0, missingKeys: [] };
  const verified = new Set([...authorization.publicKnowledgeGrantsByUri.values()].map(grant => grant.resourceKey));
  const missingKeys = authorization.expectedKeys.filter(key => !verified.has(key));
  const expected = authorization.expectedKeys.length;
  const counts = { expected, projected: expected - missingKeys.length, missingKeys };
  if (!missingKeys.length) return { ...counts, status: expected ? "ready" : "empty" };
  // A job can outlive another publication. Never use the representative-wide
  // status (or a job's item count) as evidence about this particular version.
  const job = await db.representativeContextSync.findFirst({
    where: { representativeId, requestedVersionId },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { status: true },
  }).catch(() => null);
  switch (job?.status) {
    case "queued": case "running": case "retry_wait": return { ...counts, status: "preparing" };
    case "failed": case "disabled": case "blocked_unpublished": case "blocked_missing_credentials":
      return { ...counts, status: "failed" };
    default: return { ...counts, status: "unknown" };
  }
}

/** Owner-only projection evidence. Does not assert current provider health. */
export async function getPublishedKnowledgeReadiness(params: {
  representative: { id: string; ownerId: string; slug: string };
  publishedVersionId: string;
  snapshot: unknown;
}, db: PublicKnowledgeAccessDb & Pick<Prisma.TransactionClient, "representativeContextSync"> = prisma): Promise<PublishedKnowledgeReadiness> {
  const snapshot = publishedRepresentativeSnapshotSchema.safeParse(params.snapshot);
  if (!snapshot.success) return { status: "unknown", expected: 0, projected: 0, missingKeys: [] };
  const access = await loadPublicKnowledgeRecallAuthorization({ ...params, snapshot: snapshot.data }, db);
  return summarizePublicKnowledge(access, params.representative.id, params.publishedVersionId, db);
}

async function livePublishedAssetIds(
  db: Pick<Prisma.TransactionClient, "knowledgeAssetRepresentative">,
  representative: { id: string; ownerId: string },
  assetIds: string[],
) {
  if (!assetIds.length) return [];
  const liveBindings = await db.knowledgeAssetRepresentative.findMany({
    where: {
      representativeId: representative.id, assetId: { in: assetIds }, enabled: true, reviewStatus: "APPROVED",
      asset: publicKnowledgeAssetFilter(representative.ownerId),
    },
    select: { assetId: true },
  });
  return liveBindings.map(binding => binding.assetId);
}

async function loadPublicKnowledgeRecallAuthorization(params: {
  representative: { id: string; ownerId: string; slug: string };
  publishedVersionId: string;
  snapshot: z.output<typeof publishedRepresentativeSnapshotSchema>;
  projectionIds?: string[];
}, db: PublicKnowledgeAccessDb = prisma, strict = false): Promise<PublicKnowledgeAccess> {
  const empty = {
    publicKnowledgeGrantsByUri: new Map<string, PublicKnowledgeRecallGrant>(),
  };
  try {
    const aggregateByKey = new Map(
      buildPublishedAggregateProjectionSpecs(params)
        .filter(spec => hasPublishedContent(spec, params.snapshot))
        .map(spec => [spec.resourceKey, spec]),
    );
    const pinByAssetId = new Map(
      params.snapshot.knowledgeAssets.map((pin) => [pin.assetId, pin]),
    );
    // Determine current visibility from metadata BEFORE selecting stored text.
    // A published pin preserves bytes, not permission after archive/unbinding.
    const [live, revoked, scope] = await Promise.all([
      livePublishedAssetIds(db, params.representative, [...pinByAssetId.keys()]),
      db.publicKnowledgeRevocation.findMany({ where: { publishedVersionId: params.publishedVersionId }, select: { resourceKey: true } }),
      params.representative.id.startsWith("onboarding-")
        ? workbenchRetrievalScope(db, params.representative.id, params.publishedVersionId) : undefined,
    ]);
    const removed = new Set(revoked.map(item => item.resourceKey));
    const liveAssetIds = live.filter(id => !removed.has(`knowledge/${id}.md`));
    const expectedKeys = [
      ...[...aggregateByKey.keys()].filter(key => key !== profileResourceKey && !removed.has(key)),
      ...liveAssetIds.map(assetId => `knowledge/${assetId}.md`),
    ];
    if (scope === null || scope?.size === 0) return { ...empty, expectedKeys };
    const [manifestItems, ledgerItems] = await Promise.all([
      db.representativeVersionResource.findMany({
        where: {
          ...taskKnowledgeFilter,
          revocation: null,
          ...(scope ? { resourceKey: { in: [...scope] } } : {}),
          representativeId: params.representative.id,
          publishedVersionId: params.publishedVersionId,
          ...(params.projectionIds ? { projections: { some: { id: { in: params.projectionIds }, provider: "openviking" } } } : {}),
          OR: [
            { sourceKind: "REPRESENTATIVE_VERSION_RESOURCE" },
            { sourceKind: "KNOWLEDGE_ASSET", knowledgeAssetId: { in: liveAssetIds } },
          ],
        },
        select: {
          publishedVersionId: true,
          representativeId: true,
          sourceKind: true,
          resourceKey: true,
          knowledgeAssetId: true,
          contentHash: true,
          safeText: true,
          citationTitle: true,
        },
      }),
      db.publicKnowledgeProjectionItem.findMany({
        where: {
          ...taskKnowledgeFilter,
          representativeId: params.representative.id,
          publishedVersionId: params.publishedVersionId,
          provider: "openviking",
          ...(params.projectionIds ? { id: { in: params.projectionIds } } : {}),
        },
        select: {
          id: true,
          representativeId: true,
          publishedVersionId: true,
          sourceKind: true,
          resourceKey: true,
          knowledgeAssetId: true,
          provider: true,
          contentHash: true,
          remoteUri: true,
          projectedAt: true,
        },
      }),
    ]);
    const ledgerByResourceKey = new Map(
      ledgerItems.map((item) => [item.resourceKey, item]),
    );
    const publicKnowledgeGrantsByUri = new Map<string, PublicKnowledgeRecallGrant>();
    const expectedRoot = buildRepresentativeVersionResourceRootUri(
      params.representative.slug,
      params.publishedVersionId,
    );
    for (const manifest of manifestItems) {
      if (
        removed.has(manifest.resourceKey) || (scope && !scope.has(manifest.resourceKey))
        || manifest.representativeId !== params.representative.id
        || manifest.publishedVersionId !== params.publishedVersionId
        || !manifest.safeText
        || sha256Text(manifest.safeText) !== manifest.contentHash
      ) {
        continue;
      }
      let title: string;
      if (
        manifest.sourceKind
          === PublicKnowledgeProjectionSourceKind.REPRESENTATIVE_VERSION_RESOURCE
      ) {
        const expected = aggregateByKey.get(manifest.resourceKey);
        if (
          !expected
          || manifest.knowledgeAssetId !== null
          || expected.document.content !== manifest.safeText
          || sha256Text(expected.document.content) !== manifest.contentHash
        ) {
          continue;
        }
        title = sanitizePublicSafeText(manifest.citationTitle ?? "", 200)
          ?? resolveRecallTitle(manifest.safeText, `${expectedRoot}${manifest.resourceKey}`);
      } else {
        const assetId = manifest.knowledgeAssetId;
        const pin = assetId ? pinByAssetId.get(assetId) : undefined;
        if (
          !assetId
          || !pin
          || !liveAssetIds.includes(assetId)
          || manifest.resourceKey !== `knowledge/${assetId}.md`
          || manifest.contentHash !== pin.checksum
        ) {
          continue;
        }
        title = sanitizePublicSafeText(manifest.citationTitle ?? "", 200)
          ?? "Published knowledge";
      }

      const ledger = ledgerByResourceKey.get(manifest.resourceKey);
      const expectedUri = `${expectedRoot}${manifest.resourceKey}`;
      if (
        !ledger
        || ledger.representativeId !== params.representative.id
        || ledger.publishedVersionId !== params.publishedVersionId
        || ledger.sourceKind !== manifest.sourceKind
        || ledger.knowledgeAssetId !== manifest.knowledgeAssetId
        || ledger.provider !== "openviking"
        || ledger.contentHash !== manifest.contentHash
        || ledger.remoteUri !== expectedUri
        || !ledger.projectedAt
      ) {
        continue;
      }
      publicKnowledgeGrantsByUri.set(ledger.remoteUri, {
        uri: ledger.remoteUri,
        sourceKind: "PUBLIC_KNOWLEDGE",
        publicKnowledgeProjectionId: ledger.id,
        contentHash: manifest.contentHash,
        resourceKey: ledger.resourceKey,
        safeText: manifest.safeText,
        title,
        ...(manifest.knowledgeAssetId
          ? { knowledgeAssetId: manifest.knowledgeAssetId }
          : {}),
      });
    }
    return { publicKnowledgeGrantsByUri, expectedKeys };
  } catch (error) {
    // A missing or changed authoritative snapshot removes only public
    // knowledge from this recall. Remote bytes are never used as fallback.
    if (strict) throw error;
    return empty;
  }
}

async function loadPublishedKnowledgeByProjectionInTransaction(tx: Prisma.TransactionClient, representativeId: string,
  publishedVersionId: string, projectionIds: string[], strict = false) {
  if (!projectionIds.length) return [];
  const version = await tx.representativeVersion.findFirst({
    where: { id: publishedVersionId, representativeId, status: "PUBLISHED", representative: {
      lifecycleState: "PUBLISHED", openvikingEnabled: true, openvikingAutoRecall: true,
    } },
    select: { snapshot: true, representative: { select: { id: true, ownerId: true, slug: true } } },
  });
  const snapshot = publishedRepresentativeSnapshotSchema.safeParse(version?.snapshot);
  if (!version || !snapshot.success) return [];
  const { publicKnowledgeGrantsByUri } = await loadPublicKnowledgeRecallAuthorization({
    representative: version.representative, publishedVersionId, snapshot: snapshot.data, projectionIds,
  }, tx, strict);
  const grants = new Map([...publicKnowledgeGrantsByUri.values()].map(grant => [grant.publicKnowledgeProjectionId, grant]));
  return projectionIds.flatMap(projectionId => grants.get(projectionId) ?? []);
}

export async function readPublishedKnowledgeByProjectionInTransaction(tx: Prisma.TransactionClient, representativeId: string,
  publishedVersionId: string, projectionIds: string[], terms: readonly string[] = []) {
  const grants = await loadPublishedKnowledgeByProjectionInTransaction(tx, representativeId, publishedVersionId, projectionIds);
  return grants.flatMap(grant => {
    const text = publishedKnowledgeExcerpt(grant.safeText, terms);
    return text ? [{ projectionId: grant.publicKnowledgeProjectionId, title: grant.title, text }] : [];
  });
}

export type PublishedKnowledgePassage = {
  projectionId: string;
  title: string;
  text: string | null;
  leadingContext?: { start: number; end: number };
};

export async function readPublishedKnowledgePassagesInTransaction(tx: Prisma.TransactionClient, representativeId: string,
  publishedVersionId: string, projectionIds: string[], query: string, options?: { contentHash?: string; allowShortDocument?: boolean; requestText?: string }) {
  const grants = await loadPublishedKnowledgeByProjectionInTransaction(tx, representativeId, publishedVersionId, projectionIds, true);
  return grants.filter(grant => !options?.contentHash || options.contentHash === grant.contentHash).map((grant): PublishedKnowledgePassage => {
    const passage = selectKnowledgePassage(grant.safeText, query, options?.allowShortDocument, grant.title, options?.requestText);
    return { projectionId: grant.publicKnowledgeProjectionId, title: grant.title, text: passage?.text ?? null,
      ...(passage?.leadingContext ? { leadingContext: passage.leadingContext } : {}) };
  });
}

async function loadAndSearchGovernedMemoryRecall(input: {
  authorization: {
    representativeId: string;
    contactId: string;
    conversationId: string;
    inputMessageId: string;
    sourceChannel: RecallSourceChannel;
    allowedSourceKinds: ReadonlySet<RepresentativeRecallSourceKind>;
  };
  representative: Pick<Representative, "slug" | "openvikingAgentId">;
  query: string | null;
}) {
  return prisma.$transaction(async (tx) => {
    const authorization = await loadGovernedMemoryRecallAuthorization(
      input.authorization,
      tx,
    );
    const resultsByRoot = new Map<
      string,
      PromiseSettledResult<Awaited<ReturnType<OpenVikingClient["search"]>>>
    >();
    if (
      !input.query
      || !authorization.memoryManagedUserId
      || !authorization.memorySearchConfig
    ) {
      return { authorization, resultsByRoot };
    }
    const client = buildGovernedMemoryClient(
      input.representative,
      authorization.memoryManagedUserId,
    );
    const roots = authorization.memoryRoots;
    const results = await Promise.allSettled(roots.map((targetUri) =>
      client.search({
        query: input.query!,
        targetUri,
        limit: authorization.memorySearchConfig!.limit,
        scoreThreshold:
          authorization.memorySearchConfig!.scoreThreshold,
      }),
    ));
    roots.forEach((root, index) => {
      const result = results[index];
      if (result) resultsByRoot.set(root, result);
    });
    return { authorization, resultsByRoot };
  }, {
    isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    maxWait: 5_000,
    timeout: 30_000,
  });
}

function emptyGovernedMemoryRecallAuthorization(): Pick<
  RepresentativeRecallAuthorization,
  "memoryManagedUserId" | "memoryRoots" | "memoryGrantsByUri" | "memorySearchConfig"
> {
  return {
    memoryRoots: [],
    memoryGrantsByUri: new Map<string, GovernedMemoryRecallGrant>(),
  };
}

async function loadGovernedMemoryRecallAuthorization(params: {
  representativeId: string;
  contactId: string;
  conversationId: string;
  inputMessageId: string;
  sourceChannel: RecallSourceChannel;
  allowedSourceKinds: ReadonlySet<RepresentativeRecallSourceKind>;
}, tx: Prisma.TransactionClient): Promise<Pick<
  RepresentativeRecallAuthorization,
  "memoryManagedUserId" | "memoryRoots" | "memoryGrantsByUri" | "memorySearchConfig"
>> {
  const empty = emptyGovernedMemoryRecallAuthorization();
  if (
    !params.allowedSourceKinds.has("CONTACT_MEMORY")
    && !params.allowedSourceKinds.has("REPRESENTATIVE_EXPERIENCE")
  ) {
    return empty;
  }

  try {
    const sourceChannel = toRepresentativeMemoryChannel(params.sourceChannel);
    const sourceEvidence = await lockAndResolveExactMessageIdentityEvidence(
      tx,
      {
        representativeId: params.representativeId,
        contactId: params.contactId,
        conversationId: params.conversationId,
        messageId: params.inputMessageId,
        sourceChannel,
      },
    );
    if (sourceEvidence) {
      await lockContactSharedMemoryCoordinate(tx, {
        representativeId: params.representativeId,
        audienceIdentityId: sourceEvidence.canonicalAudienceIdentityId,
      });
    }
    await lockContactChannelMemoryCoordinate(tx, {
      representativeId: params.representativeId,
      contactId: params.contactId,
      sourceChannel,
    });
    if (!await hasCurrentMemoryChannelDisclosureForMessage(tx, {
      representativeId: params.representativeId,
      contactId: params.contactId,
      conversationId: params.conversationId,
      messageId: params.inputMessageId,
      channel: params.sourceChannel,
      capability: "recall",
    })) {
      return empty;
    }
    const [policy, forgetBoundary] = await Promise.all([
      tx.representativeMemoryPolicy.findUnique({
        where: { representativeId: params.representativeId },
        select: {
          namespaceKey: true,
          revision: true,
          longTermMemoryEnabled: true,
          contactMemoryEnabled: true,
          contactMemoryCrossChannelEnabled: true,
          representativeExperienceEnabled: true,
          webRecallEnabled: true,
          matrixRecallEnabled: true,
          telegramRecallEnabled: true,
          provider: true,
          recallLimit: true,
          recallScoreThreshold: true,
        },
      }),
      loadLatestContactChannelMemoryForgetBoundary(tx, {
        representativeId: params.representativeId,
        contactId: params.contactId,
        sourceChannel,
      }),
    ]);
    const inputMessage = forgetBoundary
      ? await tx.message.findFirst({
          where: {
            id: params.inputMessageId,
            conversationId: params.conversationId,
            senderType: "AUDIENCE",
          },
          select: { memoryIngressOrdinal: true },
        })
      : null;
    const contactRecallAfterForget = !forgetBoundary || Boolean(
      inputMessage?.memoryIngressOrdinal
      && inputMessage.memoryIngressOrdinal
        > forgetBoundary.cutoffMemoryIngressOrdinal
    );
    if (
      !policy?.longTermMemoryEnabled
      || policy.provider !== "openviking"
      || !recallEnabledForChannel(policy, params.sourceChannel)
      || !Number.isInteger(policy.recallLimit)
      || policy.recallLimit < 1
      || policy.recallLimit > 50
      || !Number.isFinite(policy.recallScoreThreshold)
      || policy.recallScoreThreshold < 0
      || policy.recallScoreThreshold > 1
    ) {
      return empty;
    }

    const allowContact =
      params.allowedSourceKinds.has("CONTACT_MEMORY")
      && policy.contactMemoryEnabled;
    const allowExperience =
      params.allowedSourceKinds.has("REPRESENTATIVE_EXPERIENCE")
      && policy.representativeExperienceEnabled;
    let sharedAudienceIdentityId: string | null = null;
    if (allowContact && policy.contactMemoryCrossChannelEnabled) {
      try {
        const eligibility = await resolveContactMemorySharingEligibility(tx, {
          representativeId: params.representativeId,
          contactId: params.contactId,
          policy,
          sourceChannel,
          sourceEvidence,
        });
        sharedAudienceIdentityId = eligibility.eligible
          ? eligibility.audienceIdentityId
          : null;
      } catch {
        // Shared admission is an independent fail-closed lane. An unavailable
        // identity/consent lookup must not suppress already-authorized
        // channel-local memory or deidentified representative experience.
        sharedAudienceIdentityId = null;
      }
    }
    const scopeFilters: Prisma.GovernedMemoryWhereInput[] = [];
    if (allowContact) {
      scopeFilters.push({
        scope: "CONTACT_CHANNEL",
        contactId: params.contactId,
        sourceChannel,
      });
    }
    if (allowContact && sharedAudienceIdentityId) {
      scopeFilters.push({
        scope: "CONTACT_SHARED",
        contactId: null,
        audienceIdentityId: sharedAudienceIdentityId,
        sourceChannel: null,
      });
    }
    if (allowExperience) {
      scopeFilters.push({
        scope: "REPRESENTATIVE",
        contactId: null,
        sourceChannel: null,
      });
    }
    if (!scopeFilters.length) return empty;

    const now = new Date();
    const memories = await tx.governedMemory.findMany({
      where: {
        representativeId: params.representativeId,
        status: "ACTIVE",
        currentVersionId: { not: null },
        recallDisabledAt: null,
        OR: scopeFilters,
        AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
      },
      select: {
        id: true,
        representativeId: true,
        scope: true,
        contactId: true,
        audienceIdentityId: true,
        sourceChannel: true,
        category: true,
        status: true,
        recallDisabledAt: true,
        expiresAt: true,
        currentVersionId: true,
        currentVersion: {
          select: {
            id: true,
            representativeId: true,
            scope: true,
            safeText: true,
            summary: true,
            contentHash: true,
            purgedAt: true,
            deidentifiedAt: true,
            deidentificationMethod: true,
            sourceCandidate: {
              select: {
                representativeId: true,
                contactId: true,
                audienceIdentityId: true,
                scope: true,
                scopeChannel: true,
                sourceKind: true,
                status: true,
                contentPurgedAt: true,
                deidentifiedAt: true,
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
            projectionItems: {
              where: {
                provider: policy.provider,
                lane: "RECALL",
                status: "ACTIVE",
              },
              select: {
                id: true,
                representativeId: true,
                provider: true,
                lane: true,
                status: true,
                contentHash: true,
                remoteUri: true,
                projectedAt: true,
                writeVerifiedAt: true,
                deletedAt: true,
              },
            },
          },
        },
      },
    });

    const memoryRoots: string[] = [];
    if (allowContact) {
      memoryRoots.push(buildGovernedContactChannelMemoryRootUri({
        namespaceKey: policy.namespaceKey,
        contactId: params.contactId,
        channel: params.sourceChannel,
      }));
    }
    if (allowContact && sharedAudienceIdentityId) {
      memoryRoots.push(buildGovernedSharedContactMemoryRootUri({
        namespaceKey: policy.namespaceKey,
        audienceIdentityId: sharedAudienceIdentityId,
      }));
    }
    if (allowExperience) {
      memoryRoots.push(buildGovernedRepresentativeExperienceRootUri(policy.namespaceKey));
    }

    const memoryGrantsByUri = new Map<string, GovernedMemoryRecallGrant>();
    for (const memory of memories) {
      const version = memory.currentVersion;
      const automaticDecision = version?.sourceCandidate?.policyDecision;
      const hasValidAutomaticDecision = Boolean(
        version
        && automaticDecision
        && automaticDecision.representativeId === params.representativeId
        && automaticDecision.memoryId === memory.id
        && automaticDecision.resultVersionId === version.id
        && automaticDecision.outputHash === version.contentHash
        && (
          memory.scope !== "CONTACT_SHARED"
          || automaticDecision.policyRevision === policy.revision
        )
        && (
          automaticDecision.outcome === MemoryPolicyDecisionOutcome.ACTIVATED
          || automaticDecision.outcome === MemoryPolicyDecisionOutcome.UPDATED
        )
      );
      if (
        memory.representativeId !== params.representativeId
        || memory.status !== "ACTIVE"
        || memory.recallDisabledAt !== null
        || (memory.expiresAt !== null && memory.expiresAt <= now)
        || !version
        || version.representativeId !== params.representativeId
        || memory.currentVersionId !== version.id
        || version.purgedAt
        || !version.safeText?.trim()
        || !hasValidAutomaticDecision
        || (version.sourceCandidate
          && (
            version.sourceCandidate.representativeId !== params.representativeId
            || version.sourceCandidate.sourceKind === "OWNER_VERIFIED_CORRECTION"
            || version.sourceCandidate.status !== "APPROVED"
            || version.sourceCandidate.contentPurgedAt !== null
          ))
      ) {
        continue;
      }

      let sourceKind: GovernedMemoryRecallGrant["sourceKind"];
      let expectedUri: string;
      if (memory.scope === "CONTACT_CHANNEL") {
        if (
          !allowContact
          || !contactRecallAfterForget
          || memory.contactId !== params.contactId
          || memory.sourceChannel !== sourceChannel
          || version.scope !== "CONTACT_CHANNEL"
          || !memory.category.startsWith("CONTACT_")
          || (version.sourceCandidate
            && (
              version.sourceCandidate.scope !== "CONTACT_CHANNEL"
              || version.sourceCandidate.contactId !== params.contactId
              || version.sourceCandidate.scopeChannel
                !== sourceChannel
              || !isContactChannelMemorySourceAfterForgetBoundary(
                forgetBoundary,
                {
                  contactChannelMemoryEpoch:
                    version.sourceCandidate.extractionRun
                      ?.contactChannelMemoryEpoch ?? 0,
                  memoryIngressOrdinal:
                    version.sourceCandidate.sourceMessage
                      ?.memoryIngressOrdinal ?? null,
                },
              )
            ))
        ) {
          continue;
        }
        sourceKind = "CONTACT_MEMORY";
        expectedUri = buildGovernedContactChannelMemoryVersionUri({
          namespaceKey: policy.namespaceKey,
          contactId: params.contactId,
          channel: params.sourceChannel,
          memoryId: memory.id,
          memoryVersionId: version.id,
        });
      } else if (memory.scope === "CONTACT_SHARED") {
        if (
          !allowContact
          || !sharedAudienceIdentityId
          || memory.audienceIdentityId !== sharedAudienceIdentityId
          || memory.contactId !== null
          || memory.sourceChannel !== null
          || version.scope !== "CONTACT_SHARED"
          || !memory.category.startsWith("CONTACT_")
          || !version.sourceCandidate
          || version.sourceCandidate.scope !== "CONTACT_SHARED"
          || version.sourceCandidate.contactId !== null
          || version.sourceCandidate.scopeChannel !== null
          || version.sourceCandidate.audienceIdentityId
            !== sharedAudienceIdentityId
          || version.sourceCandidate.policyDecision?.policyRevision
            !== policy.revision
        ) {
          continue;
        }
        sourceKind = "CONTACT_MEMORY";
        expectedUri = buildGovernedSharedContactMemoryVersionUri({
          namespaceKey: policy.namespaceKey,
          audienceIdentityId: sharedAudienceIdentityId,
          memoryId: memory.id,
          memoryVersionId: version.id,
        });
      } else {
        if (
          !allowExperience
          || memory.scope !== "REPRESENTATIVE"
          || memory.contactId !== null
          || memory.sourceChannel !== null
          || version.scope !== "REPRESENTATIVE"
          || !memory.category.startsWith("REPRESENTATIVE_")
          || !version.deidentifiedAt
          || !version.deidentificationMethod?.trim()
          || (version.sourceCandidate
            && (
              version.sourceCandidate.scope !== "REPRESENTATIVE"
              || version.sourceCandidate.contactId !== null
              || version.sourceCandidate.scopeChannel !== null
              || !version.sourceCandidate.deidentifiedAt
            ))
        ) {
          continue;
        }
        sourceKind = "REPRESENTATIVE_EXPERIENCE";
        expectedUri = buildGovernedRepresentativeExperienceVersionUri({
          namespaceKey: policy.namespaceKey,
          memoryId: memory.id,
          memoryVersionId: version.id,
        });
      }

      for (const projection of version.projectionItems) {
        if (
          projection.representativeId !== params.representativeId
          || projection.provider !== policy.provider
          || projection.lane !== "RECALL"
          || projection.status !== "ACTIVE"
          || projection.remoteUri !== expectedUri
          || projection.contentHash !== version.contentHash
          || !projection.projectedAt
          || !projection.writeVerifiedAt
          || projection.deletedAt
        ) {
          continue;
        }
        memoryGrantsByUri.set(expectedUri, {
          uri: expectedUri,
          sourceKind,
          memoryVersionId: version.id,
          projectionItemId: projection.id,
          contentHash: version.contentHash,
          safeText: version.safeText.trim(),
          summary: version.summary?.trim() || version.safeText.trim(),
        });
        break;
      }
    }
    return {
      memoryManagedUserId: buildGovernedMemoryManagedUserId(policy.namespaceKey),
      memoryRoots,
      memoryGrantsByUri,
      memorySearchConfig: {
        limit: policy.recallLimit,
        scoreThreshold: policy.recallScoreThreshold,
      },
    };
  } catch {
    // Memory governance is fail-closed. Public, version-pinned knowledge is
    // intentionally resolved independently and remains available.
    return empty;
  }
}

function hydrateGovernedMemoryRecall(
  remoteItem: {
    uri: string;
    context_type?: OpenVikingRecallItem["contextType"] | undefined;
    contextType?: OpenVikingRecallItem["contextType"] | undefined;
    score?: number | undefined;
  },
  grant: GovernedMemoryRecallGrant,
  memoryUseItemId: string,
): {
  item: RepresentativeRecallItem;
  citation: RepresentativeRecallContext["citations"][number];
} {
  const safeContent = sanitizePublicSafeText(grant.safeText, 4_000) ?? "";
  const abstract = sanitizePublicSafeText(grant.summary, 800) ?? "";
  const score = remoteItem.score ?? 0;
  const item: RepresentativeRecallItem = {
    uri: grant.uri,
    contextType: remoteItem.contextType ?? remoteItem.context_type ?? "memory",
    layer: safeContent ? "L2" : "L0",
    score,
    abstract,
    ...(safeContent ? { content: safeContent } : {}),
    memoryUseItemId,
    internalSource: {
      sourceKind: grant.sourceKind,
      contentHash: grant.contentHash,
      memoryVersionId: grant.memoryVersionId,
      projectionItemId: grant.projectionItemId,
      memoryUseItemId,
    },
  };
  return {
    item,
    citation: {
      title: grant.sourceKind === "CONTACT_MEMORY"
        ? "Remembered preference"
        : "Approved representative experience",
      ...(abstract || safeContent ? { excerpt: (abstract || safeContent).slice(0, 480) } : {}),
      score,
    },
  };
}

function hydratePublicKnowledgeRecall(
  remoteItem: OpenVikingMatchedContext,
  grant: PublicKnowledgeRecallGrant,
  memoryUseItemId: string,
  terms: readonly string[],
): {
  item: RepresentativeRecallItem;
  citation: RepresentativeRecallContext["citations"][number];
} {
  // Both prompt text and citation excerpts are derived from the PostgreSQL
  // snapshot/KnowledgeAsset bytes captured in the exact projection grant.
  // OpenViking's remote body and generated abstract are intentionally ignored.
  const safeContent = publishedKnowledgeExcerpt(grant.safeText, terms) ?? "";
  const abstract = sanitizePublicSafeText(safeContent, 800) ?? "";
  const score = remoteItem.score ?? 0;
  return {
    item: {
      uri: grant.uri,
      contextType: remoteItem.context_type,
      layer: safeContent ? "L2" : "L0",
      score,
      abstract,
      ...(safeContent ? { content: safeContent } : {}),
      memoryUseItemId,
      internalSource: {
        sourceKind: "PUBLIC_KNOWLEDGE",
        contentHash: grant.contentHash,
        publicKnowledgeProjectionId: grant.publicKnowledgeProjectionId,
        publicResourceKey: grant.resourceKey,
        publicTitle: grant.title,
        memoryUseItemId,
      },
    },
    citation: {
      ...(grant.knowledgeAssetId
        ? { knowledgeAssetId: grant.knowledgeAssetId }
        : {}),
      title: grant.title,
      ...(abstract || safeContent
        ? { excerpt: (abstract || safeContent).slice(0, 480) }
        : {}),
      score,
    },
  };
}

function authorizeRecallUri(
  uri: string,
  authorization: RepresentativeRecallAuthorization,
): AuthorizedRecallSource | null {
  return authorization.publicKnowledgeGrantsByUri.get(uri)
    ?? authorization.memoryGrantsByUri.get(uri)
    ?? null;
}

function authorizedRecallSourceHasSafeText(source: AuthorizedRecallSource) {
  return Boolean(sanitizePublicSafeText(source.safeText, 4_000)?.trim());
}

function recallSourceCoordinateKey(source: AuthorizedRecallSource): string {
  return source.sourceKind === "PUBLIC_KNOWLEDGE"
    ? `${source.sourceKind}:${source.publicKnowledgeProjectionId}`
    : `${source.sourceKind}:${source.projectionItemId}`;
}

function memoryUseSourceCoordinateKey(source:
  | { sourceKind: typeof MemoryUseSourceKind.PUBLIC_KNOWLEDGE; publicKnowledgeProjectionId: string }
  | {
      sourceKind:
        | typeof MemoryUseSourceKind.CONTACT_MEMORY
        | typeof MemoryUseSourceKind.REPRESENTATIVE_EXPERIENCE;
      projectionItemId: string;
    }
): string {
  return source.sourceKind === MemoryUseSourceKind.PUBLIC_KNOWLEDGE
    ? `${source.sourceKind}:${source.publicKnowledgeProjectionId}`
    : `${source.sourceKind}:${source.projectionItemId}`;
}

function memoryUseSearchCoordinate(source: AuthorizedRecallSource) {
  if (source.sourceKind === "PUBLIC_KNOWLEDGE") {
    return {
      sourceKind: MemoryUseSourceKind.PUBLIC_KNOWLEDGE,
      publicKnowledgeProjectionId: source.publicKnowledgeProjectionId,
    } as const;
  }
  return {
    sourceKind: source.sourceKind === "CONTACT_MEMORY"
      ? MemoryUseSourceKind.CONTACT_MEMORY
      : MemoryUseSourceKind.REPRESENTATIVE_EXPERIENCE,
    projectionItemId: source.projectionItemId,
  } as const;
}

function matchPublishedTitles(query: string, grants: ReadonlyMap<string, PublicKnowledgeRecallGrant>, requestText?: string) {
  const matchTitle = knowledgeTitleMatcher(query, requestText);
  return Array.from(grants.values())
    .map(source => ({ source, priority: matchTitle(source.safeText, source.title) }))
    .filter(hit => hit.priority > 0 && authorizedRecallSourceHasSafeText(hit.source))
    .sort((a, b) => b.priority - a.priority)
    .slice(0, 100)
    .map(({ source, priority }) => ({
      supplemental: priority < 1,
      item: { uri: source.uri, context_type: "resource" },
      source,
    } satisfies AuthorizedRemoteRecallCandidate & { supplemental: boolean }));
}

function deduplicateAuthorizedRecallCandidates(
  candidates: AuthorizedRemoteRecallCandidate[],
): AuthorizedRemoteRecallCandidate[] {
  const unique = new Map<string, AuthorizedRemoteRecallCandidate>();
  for (const candidate of candidates) {
    const key = recallSourceCoordinateKey(candidate.source);
    const existing = unique.get(key);
    if (!existing || (candidate.item.score ?? 0) > (existing.item.score ?? 0)) {
      unique.set(key, candidate);
    }
  }
  return [...unique.values()].sort(
    (left, right) => (right.item.score ?? 0) - (left.item.score ?? 0),
  );
}

function rankAuthorizedRecallCandidates<T extends AuthorizedRemoteRecallCandidate>(
  candidates: T[],
  config: { limit: number; scoreThreshold: number },
): T[] {
  if (config.limit < 1) return [];
  const unique = new Map<string, T>();
  for (const candidate of candidates) {
    const existing = unique.get(candidate.item.uri);
    if (!existing || (candidate.item.score ?? 0) > (existing.item.score ?? 0)) {
      unique.set(candidate.item.uri, candidate);
    }
  }
  const ranked = [...unique.values()]
    .sort((left, right) => (right.item.score ?? 0) - (left.item.score ?? 0));
  const topScore = ranked[0]?.item.score ?? 0;
  const relativeScoreFloor = Math.max(config.scoreThreshold, topScore * 0.72);
  return ranked
    .filter((candidate) => (candidate.item.score ?? 0) >= relativeScoreFloor)
    .slice(0, config.limit);
}

function rankHydratedRecallResults(
  results: Array<{
    item: RepresentativeRecallItem;
    citation: RepresentativeRecallContext["citations"][number];
  }>,
  config: { limit: number; scoreThreshold: number },
) {
  const unique = new Map<string, (typeof results)[number]>();
  for (const result of results) {
    const existing = unique.get(result.item.uri);
    if (!existing || result.item.score > existing.item.score) {
      unique.set(result.item.uri, result);
    }
  }
  const ranked = [...unique.values()].sort(
    (left, right) => right.item.score - left.item.score,
  );
  const topScore = ranked[0]?.item.score ?? 0;
  const relativeScoreFloor = Math.max(config.scoreThreshold, topScore * 0.72);
  return ranked
    .filter(({ item }) => item.score >= relativeScoreFloor)
    .slice(0, config.limit);
}

function normalizeRecallSourceKinds(
  sourceKinds?: readonly RepresentativeRecallSourceKind[],
): ReadonlySet<RepresentativeRecallSourceKind> {
  const requested = sourceKinds ?? REPRESENTATIVE_RECALL_SOURCE_KINDS;
  return new Set(
    requested.filter((sourceKind): sourceKind is RepresentativeRecallSourceKind => (
      REPRESENTATIVE_RECALL_SOURCE_KINDS.includes(sourceKind)
    )),
  );
}

function uniqueRecallRoots(roots: Array<string | undefined>): string[] {
  return [...new Set(roots.filter((root): root is string => Boolean(root)))];
}

function isRecallSourceChannel(channel: string): channel is RecallSourceChannel {
  return channel === "web" || channel === "matrix" || channel === "telegram";
}

function toRepresentativeMemoryChannel(channel: RecallSourceChannel) {
  if (channel === "web") return RepresentativeChannelKind.WEB;
  if (channel === "matrix") return RepresentativeChannelKind.MATRIX;
  return RepresentativeChannelKind.TELEGRAM;
}

function recallEnabledForChannel(
  policy: {
    webRecallEnabled: boolean;
    matrixRecallEnabled: boolean;
    telegramRecallEnabled: boolean;
  },
  channel: RecallSourceChannel,
) {
  if (channel === "web") return policy.webRecallEnabled;
  if (channel === "matrix") return policy.matrixRecallEnabled;
  return policy.telegramRecallEnabled;
}

export function resolveAllowedPublishedKnowledgeAssetIds(params: {
  pins: Array<{
    assetId: string;
    checksum: string | null;
    processingVersion: number;
  }>;
  currentLinks: Array<{
    assetId: string;
    enabled: boolean;
    reviewStatus: string;
    asset: {
      status: string;
      archivedAt: Date | null;
      checksum: string | null;
      processingVersion: number;
    };
  }>;
}): Set<string> {
  const pinsByAssetId = new Map(params.pins.map((pin) => [pin.assetId, pin]));
  return new Set(
    params.currentLinks.flatMap((link) => {
      const pin = pinsByAssetId.get(link.assetId);
      if (
        !pin ||
        !link.enabled ||
        link.reviewStatus !== "APPROVED" ||
        link.asset.status !== "READY" ||
        link.asset.archivedAt !== null ||
        !pin.checksum ||
        pin.checksum !== link.asset.checksum ||
        pin.processingVersion !== link.asset.processingVersion
      ) {
        return [];
      }
      return [link.assetId];
    }),
  );
}

function resolveRecallTitle(content: string, uri: string) {
  const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim();
  if (heading) return sanitizePublicSafeText(heading, 160) || "Knowledge source";
  const fileName = uri.split("/").filter(Boolean).at(-1)?.replace(/\.md$/i, "");
  return sanitizePublicSafeText(fileName || "Knowledge source", 160) || "Knowledge source";
}

export type PublicKnowledgeRevocationCleanupSummary = {
  processed: number;
  cleaned: number;
  failed: number;
  pending: number;
};

const PUBLIC_KNOWLEDGE_REVOCATION_LEASE_MS = 60_000;

export async function runPublicKnowledgeRevocationCleanupTick(options?: {
  limit?: number;
  now?: Date;
}): Promise<PublicKnowledgeRevocationCleanupSummary> {
  const now = options?.now ?? new Date();
  const rows = await prisma.publicKnowledgeRevocation.findMany({
    where: { cleanedAt: null, availableAt: { lte: now }, OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] },
    orderBy: [{ availableAt: "asc" }, { revokedAt: "asc" }],
    take: Math.max(1, Math.min(options?.limit ?? 12, 100)),
    include: { resource: { select: { publishedVersionId: true, resourceKey: true, representativeId: true, projections: { where: { provider: "openviking" }, select: { remoteUri: true } }, representative: { select: { slug: true, openvikingAgentId: true } } } } },
  });
  const summary: PublicKnowledgeRevocationCleanupSummary = { processed: 0, cleaned: 0, failed: 0, pending: 0 };
  for (const row of rows) {
    const leaseToken = randomUUID();
    const claimed = await prisma.publicKnowledgeRevocation.updateMany({ where: { publishedVersionId: row.publishedVersionId, resourceKey: row.resourceKey, cleanedAt: null, availableAt: { lte: now }, OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }] }, data: { leaseToken, leaseExpiresAt: new Date(now.getTime() + PUBLIC_KNOWLEDGE_REVOCATION_LEASE_MS), attemptCount: { increment: 1 } } });
    if (!claimed.count) continue;
    summary.processed += 1;
    const owned = { publishedVersionId: row.publishedVersionId, resourceKey: row.resourceKey, leaseToken };
    const root = buildRepresentativeVersionResourceRootUri(row.resource.representative.slug, row.publishedVersionId);
    const expectedUri = `${root}${row.resourceKey}`;
    const remoteUri = row.resource.projections.map(projection => projection.remoteUri).find(uri => uri === expectedUri);
    try {
      if (row.resource.projections.length && !remoteUri) {
        throw new Error("Published revocation projection URI is outside its pinned version root.");
      }
      if (remoteUri) await buildRepresentativeClient(row.resource.representative).remove(remoteUri, false);
      const updated = await prisma.publicKnowledgeRevocation.updateMany({ where: owned, data: { cleanedAt: now, leaseToken: null, leaseExpiresAt: null } });
      if (updated.count) summary.cleaned += 1;
    } catch (error) {
      if (error instanceof OpenVikingRequestError && error.status === 404) {
        await prisma.publicKnowledgeRevocation.updateMany({ where: owned, data: { cleanedAt: now, leaseToken: null, leaseExpiresAt: null } });
        summary.cleaned += 1;
      } else {
        const delay = Math.min(5 * 60_000, 5_000 * 2 ** Math.min(row.attemptCount + 1, 6));
        await prisma.publicKnowledgeRevocation.updateMany({ where: owned, data: { availableAt: new Date(now.getTime() + delay), leaseToken: null, leaseExpiresAt: null } });
        summary.failed += 1;
        summary.pending += 1;
      }
    }
  }
  return summary;
}

/** @deprecated Legacy OpenVikingMemoryRecord recovery worker for cleanup only. */
export async function runOpenVikingMemoryDeletionRecoveryTick(options?: {
  limit?: number;
  now?: Date;
}): Promise<OpenVikingMemoryDeletionTickSummary> {
  const now = options?.now ?? new Date();
  const staleLeaseCutoff = new Date(
    now.getTime() - OPENVIKING_MEMORY_DELETE_LEASE_MS,
  );
  const memories = await prisma.openVikingMemoryRecord.findMany({
    where: {
      OR: [
        {
          status: "DELETE_PENDING",
          OR: [
            { lastDeleteAttemptAt: null },
            { lastDeleteAttemptAt: { lte: staleLeaseCutoff } },
          ],
        },
        {
          status: "DELETE_FAILED",
          nextDeleteAttemptAt: { lte: now },
        },
      ],
    },
    orderBy: [
      {
        nextDeleteAttemptAt: {
          sort: "asc",
          nulls: "first",
        },
      },
      { updatedAt: "asc" },
    ],
    take: Math.max(1, Math.min(options?.limit ?? 12, 100)),
    include: {
      representative: {
        select: {
          id: true,
          slug: true,
          ownerId: true,
          openvikingAgentId: true,
        },
      },
    },
  });
  const summary: OpenVikingMemoryDeletionTickSummary = {
    processed: 0,
    deleted: 0,
    failed: 0,
    pending: 0,
  };

  for (const memory of memories) {
    let expectedLastDeleteAttemptAt = memory.lastDeleteAttemptAt;
    if (memory.status === "DELETE_FAILED") {
      const reclaimed = await prisma.openVikingMemoryRecord.updateMany({
        where: {
          id: memory.id,
          representativeId: memory.representativeId,
          status: "DELETE_FAILED",
          nextDeleteAttemptAt: memory.nextDeleteAttemptAt,
        },
        data: {
          status: "DELETE_PENDING",
          summary: "",
          lastDeleteAttemptAt: null,
          nextDeleteAttemptAt: null,
          deletionError: null,
        },
      });
      if (!reclaimed.count) continue;
      expectedLastDeleteAttemptAt = null;
    }

    const result = await attemptRepresentativeOpenVikingMemoryDeletion({
      memoryId: memory.id,
      representativeId: memory.representativeId,
      representativeSlug: memory.representative.slug,
      openvikingAgentId: memory.representative.openvikingAgentId,
      uri: memory.uri,
      expectedLastDeleteAttemptAt,
      expectedDeletionAttemptCount: memory.deletionAttemptCount,
      ...(memory.deletionRequestedByOwnerId === memory.representative.ownerId
        ? { requestedByOwnerId: memory.representative.ownerId }
        : {}),
      now,
    });
    if (!result) continue;
    summary.processed += 1;
    if (result.status === "DELETED") summary.deleted += 1;
    else if (result.status === "DELETE_FAILED") summary.failed += 1;
    else summary.pending += 1;
  }

  return summary;
}

async function loadLegacyOpenVikingMemoryDeletionStatus(
  memoryId: string,
): Promise<{
  status: "ACTIVE" | "SUPPRESSED" | "DELETE_PENDING" | "DELETED" | "DELETE_FAILED";
} | null> {
  return prisma.openVikingMemoryRecord.findUnique({
    where: { id: memoryId },
    select: { status: true },
  });
}

async function attemptRepresentativeOpenVikingMemoryDeletion(params: {
  memoryId: string;
  representativeId: string;
  representativeSlug: string;
  openvikingAgentId: string | null;
  uri: string;
  expectedLastDeleteAttemptAt: Date | null;
  expectedDeletionAttemptCount: number;
  requestedByOwnerId?: string;
  now?: Date;
}): Promise<Awaited<ReturnType<typeof loadLegacyOpenVikingMemoryDeletionStatus>>> {
  const now = params.now ?? new Date();
  if (
    params.expectedLastDeleteAttemptAt &&
    now.getTime() - params.expectedLastDeleteAttemptAt.getTime()
      < OPENVIKING_MEMORY_DELETE_LEASE_MS
  ) {
    return loadLegacyOpenVikingMemoryDeletionStatus(params.memoryId);
  }

  const attemptAt = new Date(Math.max(
    now.getTime(),
    (params.expectedLastDeleteAttemptAt?.getTime() ?? 0) + 1,
  ));
  const claimed = await prisma.openVikingMemoryRecord.updateMany({
    where: {
      id: params.memoryId,
      representativeId: params.representativeId,
      status: "DELETE_PENDING",
      lastDeleteAttemptAt: params.expectedLastDeleteAttemptAt,
      deletionAttemptCount: params.expectedDeletionAttemptCount,
    },
    data: {
      summary: "",
      lastDeleteAttemptAt: attemptAt,
      nextDeleteAttemptAt: null,
      deletionAttemptCount: { increment: 1 },
      deletionError: null,
      ...(params.requestedByOwnerId
        ? { deletionRequestedByOwnerId: params.requestedByOwnerId }
        : {}),
    },
  });
  if (claimed.count === 0) {
    return loadLegacyOpenVikingMemoryDeletionStatus(params.memoryId);
  }

  try {
    const env = resolveOpenVikingEnv();
    if (!env.enabled) {
      throw new Error("OpenViking is disabled at the environment level.");
    }

    const client = buildRepresentativeClient({
      slug: params.representativeSlug,
      openvikingAgentId: params.openvikingAgentId,
    });
    assertLegacyOpenVikingMemoryUriForRepresentative({
      representativeSlug: params.representativeSlug,
      uri: params.uri,
    });
    try {
      await client.remove(params.uri, true);
    } catch (error) {
      if (!(error instanceof OpenVikingRequestError && error.status === 404)) {
        throw error;
      }
    }

    await prisma.$transaction(async (tx) => {
      const deleted = await tx.openVikingMemoryRecord.updateMany({
        where: {
          id: params.memoryId,
          representativeId: params.representativeId,
          status: "DELETE_PENDING",
          lastDeleteAttemptAt: attemptAt,
        },
        data: {
          status: "DELETED",
          deletedAt: new Date(),
          nextDeleteAttemptAt: null,
          deletionError: null,
        },
      });
      if (deleted.count > 0) {
        await tx.eventAudit.create({
          data: {
            ...(params.requestedByOwnerId
              ? { ownerId: params.requestedByOwnerId }
              : {}),
            representativeId: params.representativeId,
            type: EventType.OPENVIKING_MEMORY_STATUS_CHANGED,
            payload: {
              memoryId: params.memoryId,
              status: "DELETED",
            },
          },
        });
      }
    });
  } catch (error) {
    const message = (
      error instanceof Error ? error.message : "OpenViking memory deletion failed."
    ).slice(0, 2_000);
    const errorCode =
      error instanceof LegacyOpenVikingMemoryUriError
        ? "LEGACY_MEMORY_URI_REJECTED"
        : "REMOTE_DELETE_FAILED";
    const nextDeleteAttemptAt = new Date(
      Date.now() + openVikingMemoryDeleteBackoffMs(
        params.expectedDeletionAttemptCount + 1,
      ),
    );
    await prisma.$transaction(async (tx) => {
      const failed = await tx.openVikingMemoryRecord.updateMany({
        where: {
          id: params.memoryId,
          representativeId: params.representativeId,
          status: "DELETE_PENDING",
          lastDeleteAttemptAt: attemptAt,
        },
        data: {
          status: "DELETE_FAILED",
          deletionError: message,
          nextDeleteAttemptAt,
        },
      });
      if (failed.count > 0) {
        await tx.eventAudit.create({
          data: {
            ...(params.requestedByOwnerId
              ? { ownerId: params.requestedByOwnerId }
              : {}),
            representativeId: params.representativeId,
            type: EventType.OPENVIKING_MEMORY_STATUS_CHANGED,
            payload: {
              memoryId: params.memoryId,
              status: "DELETE_FAILED",
              errorCode,
              nextAttemptAt: nextDeleteAttemptAt.toISOString(),
            },
          },
        });
      }
    });
  }

  return loadLegacyOpenVikingMemoryDeletionStatus(params.memoryId);
}

function resolveRepresentativeDefaults(representative: Pick<
  Representative,
  "slug" | "openvikingAgentId" | "activeVersionId"
>) {
  const env = resolveOpenVikingEnv();
  const agentId = representative.openvikingAgentId ?? buildOpenVikingAgentId(representative.slug, env);
  return {
    agentId,
    targetUri: representative.activeVersionId
      ? buildRepresentativeVersionResourceRootUri(
          representative.slug,
          representative.activeVersionId,
        )
      : buildRepresentativeResourceRootUri(representative.slug),
  };
}

function buildRepresentativeClient(representative: Pick<
  Representative,
  "slug" | "openvikingAgentId"
>): OpenVikingClient {
  const env = resolveOpenVikingEnv();
  const agentId = representative.openvikingAgentId ?? buildOpenVikingAgentId(representative.slug, env);
  return new OpenVikingClient({
    baseUrl: env.baseUrl,
    ...(env.apiKey ? { apiKey: env.apiKey } : {}),
    timeoutMs: env.timeoutMs,
    accountId: "delegate",
    userId: `rep-${representative.slug}`,
    agentId,
  });
}

function buildGovernedMemoryClient(
  representative: Pick<Representative, "slug" | "openvikingAgentId">,
  managedUserId: string,
): OpenVikingClient {
  const env = resolveOpenVikingEnv();
  const agentId = representative.openvikingAgentId
    ?? buildOpenVikingAgentId(representative.slug, env);
  return new OpenVikingClient({
    baseUrl: env.baseUrl,
    ...(env.apiKey ? { apiKey: env.apiKey } : {}),
    timeoutMs: env.timeoutMs,
    accountId: "delegate",
    userId: managedUserId,
    agentId,
  });
}

function resolveSyncDisabledReason(
  representative: Pick<Representative, "openvikingEnabled">,
  env: ReturnType<typeof resolveOpenVikingEnv>,
): string | null {
  if (!representative.openvikingEnabled) {
    return "OpenViking is disabled for this representative.";
  }

  if (!env.enabled) {
    return "OpenViking is disabled at the environment level.";
  }

  if (!env.resourceSyncEnabled) {
    return "OpenViking resource sync is disabled by OPENVIKING_RESOURCE_SYNC_ENABLED.";
  }

  return null;
}

function normalizePublishedKnowledgeDocuments(
  documents: Array<z.infer<typeof publishedKnowledgeDocumentSchema>>,
): Array<{ title: string; summary: string; url?: string }> {
  return documents.map((document) => ({
    title: document.title,
    summary: document.summary,
    ...(document.url ? { url: document.url } : {}),
  }));
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
