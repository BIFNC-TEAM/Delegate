import { completeSyntheticSetup, reviewSyntheticPublication } from "./publication-fixture";
import crypto from "node:crypto";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  enqueueRepresentativeOpenVikingSync,
  getPublishedKnowledgeReadiness,
  readPublishedKnowledgeByProjectionInTransaction,
  processRepresentativeOpenVikingSyncJob,
  runRepresentativeOpenVikingSyncJobsTick,
  runOpenVikingMemoryDeletionRecoveryTick,
} from "../src/openviking";
import { publishRepresentativeVersion } from "../src/conversation-platform";
import { prisma } from "../src/prisma";

const describePostgres = process.env.DELEGATE_POSTGRES_E2E === "1"
  ? describe
  : describe.skip;

if (process.env.DELEGATE_POSTGRES_E2E === "1") {
  assertSafePostgresE2eTarget();
}

describePostgres("OpenViking durable PostgreSQL operations", () => {
  beforeEach(() => {
    process.env.OPENVIKING_ENABLED = "true";
    process.env.OPENVIKING_RESOURCE_SYNC_ENABLED = "true";
    process.env.OPENVIKING_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "postgres-openviking-test-key";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("commits a version and its durable sync job atomically", async () => {
    const fixture = await createFixture();

    try {
      const version = await publishRepresentativeVersion(await reviewSyntheticPublication(fixture.representativeSlug, fixture.ownerId));
      const [job, representative] = await Promise.all([
        prisma.representativeContextSync.findFirstOrThrow({
          where: {
            representativeId: fixture.representativeId,
            requestedVersionId: version.id,
            trigger: "publish",
          },
        }),
        prisma.representative.findUniqueOrThrow({
          where: { id: fixture.representativeId },
          select: {
            activeVersionId: true,
            openvikingLastSyncJobId: true,
            openvikingLastSyncStatus: true,
          },
        }),
      ]);

      expect(job).toMatchObject({
        status: "queued",
        requestedByOwnerId: fixture.ownerId,
        attemptCount: 0,
      });
      expect(representative).toEqual({
        activeVersionId: version.id,
        openvikingLastSyncJobId: job.id,
        openvikingLastSyncStatus: "queued",
      });
    } finally {
      await deleteFixture(fixture);
    }
  });

  it("does not let an older version job overwrite a newer completed sync", async () => {
    const fixture = await createFixture();
    const syncDocument = vi.fn().mockImplementation(async ({ document }) => ({
      remoteUri: document.uri,
      contentHash: crypto.createHash("sha256").update(document.content).digest("hex"),
    }));

    try {
      const versionOne = await publishRepresentativeVersion(await reviewSyntheticPublication(fixture.representativeSlug, fixture.ownerId));
      await prisma.knowledgePack.update({ where: { representativeId: fixture.representativeId },
        data: { identitySummary: "Updated context for the second sync job." } });
      const versionTwo = await publishRepresentativeVersion(await reviewSyntheticPublication(fixture.representativeSlug, fixture.ownerId));
      const [jobOne, jobTwo] = await Promise.all([
        prisma.representativeContextSync.findFirstOrThrow({
          where: {
            representativeId: fixture.representativeId,
            requestedVersionId: versionOne.id,
          },
        }),
        prisma.representativeContextSync.findFirstOrThrow({
          where: {
            representativeId: fixture.representativeId,
            requestedVersionId: versionTwo.id,
          },
        }),
      ]);

      await expect(
        processRepresentativeOpenVikingSyncJob({
          jobId: jobTwo.id,
          syncDocument,
        }),
      ).resolves.toEqual({ processed: true, status: "succeeded" });
      const idempotentRetry = await enqueueRepresentativeOpenVikingSync({
        representativeSlug: fixture.representativeSlug,
        requestedVersionId: versionTwo.id,
        trigger: "retry",
        ownerId: fixture.ownerId,
      });
      await expect(processRepresentativeOpenVikingSyncJob({
        jobId: idempotentRetry.id,
        syncDocument,
      })).resolves.toEqual({ processed: true, status: "succeeded" });
      const afterNewer = await prisma.representative.findUniqueOrThrow({
        where: { id: fixture.representativeId },
        select: {
          activeVersionId: true,
          openvikingLastSyncJobId: true,
          openvikingTargetUri: true,
          openvikingLastSyncAt: true,
          openvikingLastSyncStatus: true,
          openvikingLastSyncItemCount: true,
        },
      });

      await expect(
        processRepresentativeOpenVikingSyncJob({
          jobId: jobOne.id,
          syncDocument,
        }),
      ).resolves.toEqual({ processed: true, status: "succeeded" });
      const afterOlder = await prisma.representative.findUniqueOrThrow({
        where: { id: fixture.representativeId },
        select: {
          activeVersionId: true,
          openvikingLastSyncJobId: true,
          openvikingTargetUri: true,
          openvikingLastSyncAt: true,
          openvikingLastSyncStatus: true,
          openvikingLastSyncItemCount: true,
        },
      });
      const oldAudit = await prisma.eventAudit.findFirstOrThrow({
        where: {
          representativeId: fixture.representativeId,
          type: "OPENVIKING_RESOURCE_SYNC_COMPLETED",
          payload: {
            path: ["syncJobId"],
            equals: jobOne.id,
          },
        },
        orderBy: { createdAt: "desc" },
      });
      const projectedResources = await prisma.publicKnowledgeProjectionItem.findMany({
        where: {
          representativeId: fixture.representativeId,
          publishedVersionId: versionTwo.id,
        },
        orderBy: { resourceKey: "asc" },
      });

      expect(afterOlder).toEqual(afterNewer);
      expect(afterOlder.activeVersionId).toBe(versionTwo.id);
      expect(afterOlder.openvikingLastSyncJobId).toBe(idempotentRetry.id);
      expect(afterOlder.openvikingTargetUri).toContain(versionTwo.id);
      expect(oldAudit.ownerId).toBe(fixture.ownerId);
      expect(oldAudit.payload).toMatchObject({
        syncJobId: jobOne.id,
        versionId: versionOne.id,
        trigger: "publish",
        aggregateUpdated: false,
      });
      expect(projectedResources).toHaveLength(3);
      expect(projectedResources.map((item) => item.resourceKey)).toEqual([
        "faq/index.md",
        "identity/profile.md",
        `knowledge/${fixture.knowledgeAssetId}.md`,
      ]);
      expect(projectedResources.every((item) =>
        item.remoteUri.includes(`/versions/${versionTwo.id}/`)
        && /^[0-9a-f]{64}$/u.test(item.contentHash)
      )).toBe(true);
      expect(projectedResources.find(
        (item) => item.knowledgeAssetId === fixture.knowledgeAssetId,
      )).toMatchObject({
        sourceKind: "KNOWLEDGE_ASSET",
        contentHash: fixture.knowledgeAssetChecksum,
      });
    } finally {
      await deleteFixture(fixture);
    }
  });

  it("allows one live claimant per version while another root can still be picked up", async () => {
    const fixture = await createFixture();
    try {
      const firstVersion = await publishRepresentativeVersion(await reviewSyntheticPublication(fixture.representativeSlug, fixture.ownerId));
      const first = await prisma.representativeContextSync.findFirstOrThrow({ where: { requestedVersionId: firstVersion.id } });
      const duplicate = await enqueueRepresentativeOpenVikingSync({
        representativeSlug: fixture.representativeSlug, requestedVersionId: firstVersion.id, trigger: "manual",
      });
      await prisma.knowledgePack.update({ where: { representativeId: fixture.representativeId },
        data: { identitySummary: "Independent version root." } });
      const otherVersion = await publishRepresentativeVersion(await reviewSyntheticPublication(fixture.representativeSlug, fixture.ownerId));
      const other = await prisma.representativeContextSync.findFirstOrThrow({ where: { requestedVersionId: otherVersion.id } });
      // Both same-root jobs sort before the independent job, even in a shared test database.
      await prisma.representativeContextSync.updateMany({
        where: { id: { in: [first.id, duplicate.id] } }, data: { availableAt: new Date(0) },
      });
      await prisma.representativeContextSync.update({ where: { id: other.id }, data: { availableAt: new Date(1) } });
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      let firstWriter: string | undefined;
      const attempts = [first, duplicate].map(async job => ({
        id: job.id,
        result: await processRepresentativeOpenVikingSyncJob({
          jobId: job.id,
          syncDocument: async ({ document }) => {
            firstWriter ??= job.id;
            if (job.id === firstWriter) await pending;
            return verified(document);
          },
        }),
      }));
      try {
        // The winning job waits for the provider. The losing job must return
        // without taking its lease, incrementing its attempts or blocking the tick.
        const loser = await Promise.race(attempts);
        expect(loser.result).toEqual({ processed: false });
        expect(await prisma.representativeContextSync.findUniqueOrThrow({ where: { id: loser.id } }))
          .toMatchObject({ status: "queued", attemptCount: 0, leaseToken: null });
        const tick = await runRepresentativeOpenVikingSyncJobsTick({
          limit: 1,
          processJob: async input => {
            expect(input.jobId).toBe(other.id);
            return processRepresentativeOpenVikingSyncJob({ ...input, syncDocument: async ({ document }) => verified(document) });
          },
        });
        expect(tick.succeeded).toBe(1);
      } finally {
        release();
        await Promise.allSettled(attempts);
      }
      const outcomes = await Promise.all(attempts);
      expect(outcomes.filter(o => o.result.status === "succeeded")).toHaveLength(1);
      const loser = outcomes.find(o => !o.result.processed)!;
      await expect(processRepresentativeOpenVikingSyncJob({
        jobId: loser.id, syncDocument: async ({ document }) => verified(document),
      })).resolves.toEqual({ processed: true, status: "succeeded" });
      expect(await prisma.publicKnowledgeProjectionItem.count({ where: { publishedVersionId: firstVersion.id } })).toBe(3);
    } finally {
      await deleteFixture(fixture);
    }
  });

  it("settles the final expired lease without dispatching a ninth attempt", async () => {
    const fixture = await createFixture();
    try {
      const version = await publishRepresentativeVersion(await reviewSyntheticPublication(fixture.representativeSlug, fixture.ownerId));
      const job = await prisma.representativeContextSync.findFirstOrThrow({ where: { requestedVersionId: version.id } });
      await prisma.representativeContextSync.update({ where: { id: job.id }, data: {
        status: "running", leaseToken: "old", leaseExpiresAt: new Date(0), attemptCount: 8,
      } });
      let dispatched = 0;
      const process = () => processRepresentativeOpenVikingSyncJob({
        jobId: job.id, syncDocument: async ({ document }) => { dispatched++; return verified(document); },
      });
      expect(await process()).toEqual({ processed: true, status: "failed" });
      expect(await process()).toEqual({ processed: false });
      expect(dispatched).toBe(0);
      expect(await prisma.representativeContextSync.findUniqueOrThrow({ where: { id: job.id } }))
        .toMatchObject({ status: "failed", attemptCount: 8, leaseToken: null });
    } finally {
      await deleteFixture(fixture);
    }
  });

  it.each(["reclaimed", "expired"] as const)("stops after the first in-flight document loses its lease (%s) and discards its receipt", async reason => {
    const fixture = await createFixture();
    try {
      const version = await publishRepresentativeVersion(await reviewSyntheticPublication(fixture.representativeSlug, fixture.ownerId));
      const job = await prisma.representativeContextSync.findFirstOrThrow({ where: { requestedVersionId: version.id } });
      let dispatched = 0;
      const result = await processRepresentativeOpenVikingSyncJob({
        jobId: job.id,
        syncDocument: async ({ document }) => {
          dispatched += 1;
          await prisma.representativeContextSync.update({
            where: { id: job.id },
            data: reason === "expired" ? { leaseExpiresAt: new Date(0) } : { leaseToken: "reclaimed-by-next-worker" },
          });
          return verified(document);
        },
      });
      expect(result).toEqual({ processed: false });
      expect(dispatched).toBe(1);
      expect(await prisma.publicKnowledgeProjectionItem.count({ where: { publishedVersionId: version.id } })).toBe(0);
      expect(await prisma.representativeContextSync.findUniqueOrThrow({ where: { id: job.id } }))
        .toMatchObject({ status: "running", attemptCount: 1 });
      if (reason === "expired") {
        await expect(processRepresentativeOpenVikingSyncJob({
          jobId: job.id, syncDocument: async ({ document }) => verified(document),
        })).resolves.toEqual({ processed: true, status: "succeeded" });
        expect(await prisma.representativeContextSync.findUniqueOrThrow({ where: { id: job.id } }))
          .toMatchObject({ status: "succeeded", attemptCount: 2, itemCount: 3 });
      }
    } finally {
      await deleteFixture(fixture);
    }
  });

  it("preserves verified receipts on partial failure and rechecks access between writes on retry", async () => {
    const fixture = await createFixture();
    try {
      const version = await publishRepresentativeVersion(await reviewSyntheticPublication(fixture.representativeSlug, fixture.ownerId));
      const job = await prisma.representativeContextSync.findFirstOrThrow({ where: { requestedVersionId: version.id } });
      await expect(processRepresentativeOpenVikingSyncJob({
        jobId: job.id,
        syncDocument: async ({ document }) => {
          if (document.category === "knowledge_asset") throw new Error("Provider busy");
          return verified(document);
        },
      })).resolves.toEqual({ processed: true, status: "retry_wait" });
      const where = { publishedVersionId: version.id };
      const faq = await prisma.publicKnowledgeProjectionItem.findFirstOrThrow({ where });
      expect(faq.resourceKey).toBe("faq/index.md");
      await prisma.representativeContextSync.update({ where: { id: job.id }, data: { availableAt: new Date(0) } });
      const categories: string[] = [];
      await expect(processRepresentativeOpenVikingSyncJob({
        jobId: job.id,
        syncDocument: async ({ document }) => {
          categories.push(document.category);
          if (document.category === "faq") {
            await prisma.knowledgeAsset.update({ where: { id: fixture.knowledgeAssetId }, data: { visibility: "OWNER_ONLY" } });
          }
          return verified(document);
        },
      })).resolves.toEqual({ processed: true, status: "succeeded" });
      expect(categories).toEqual(["faq", "identity"]);
      const receipts = await prisma.publicKnowledgeProjectionItem.findMany({ where });
      expect(receipts).toHaveLength(2);
      expect(receipts).toContainEqual(faq);
    } finally {
      await deleteFixture(fixture);
    }
  });

  it("discards a late provider receipt when the asset was withdrawn in flight", async () => {
    const fixture = await createFixture();
    try {
      const version = await publishRepresentativeVersion(await reviewSyntheticPublication(fixture.representativeSlug, fixture.ownerId));
      const job = await prisma.representativeContextSync.findFirstOrThrow({ where: { requestedVersionId: version.id } });
      let withdrawn = false;
      await expect(processRepresentativeOpenVikingSyncJob({
        jobId: job.id,
        syncDocument: async ({ document }) => {
          if (document.category === "knowledge_asset") {
            await prisma.knowledgeAssetRepresentative.updateMany({
              where: { assetId: fixture.knowledgeAssetId, representativeId: fixture.representativeId }, data: { enabled: false },
            });
            withdrawn = true;
          }
          return verified(document);
        },
      })).resolves.toEqual({ processed: true, status: "succeeded" });
      expect(withdrawn).toBe(true);
      const receipts = await prisma.publicKnowledgeProjectionItem.findMany({
        where: { publishedVersionId: version.id }, orderBy: { resourceKey: "asc" },
      });
      expect(receipts.map(row => row.resourceKey)).toEqual(["faq/index.md", "identity/profile.md"]);
      expect(await prisma.representativeContextSync.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ itemCount: 2 });
    } finally {
      await deleteFixture(fixture);
    }
  });

  it.each(["disabled", "OWNER_ONLY", "ORGANIZATION_SHARED"] as const)("ignores old empty templates and revoked assets (%s) while still exposing the pinned FAQ", async change => {
    const fixture = await createFixture();
    try {
      const version = await publishRepresentativeVersion(await reviewSyntheticPublication(fixture.representativeSlug, fixture.ownerId));
      const job = await prisma.representativeContextSync.findFirstOrThrow({ where: { requestedVersionId: version.id } });
      const representative = { id: fixture.representativeId, ownerId: fixture.ownerId, slug: fixture.representativeSlug };
      const input = { representative, publishedVersionId: version.id, snapshot:
        (await prisma.representativeVersion.findUniqueOrThrow({ where: { id: version.id } })).snapshot };
      expect(await getPublishedKnowledgeReadiness(input)).toMatchObject({ status: "preparing", projected: 0, expected: 2 });
      if (change === "disabled") {
        await prisma.knowledgeAssetRepresentative.updateMany({
          where: { assetId: fixture.knowledgeAssetId, representativeId: representative.id }, data: { enabled: false },
        });
      } else {
        await prisma.knowledgeAsset.update({ where: { id: fixture.knowledgeAssetId }, data: { visibility: change } });
      }
      const categories: string[] = [];
      await expect(processRepresentativeOpenVikingSyncJob({
        jobId: job.id,
        syncDocument: async ({ document }) => {
          categories.push(document.category);
          return { remoteUri: document.uri, contentHash: crypto.createHash("sha256").update(document.content).digest("hex") };
        },
      })).resolves.toEqual({ processed: true, status: "succeeded" });
      expect(categories).toEqual(["faq", "identity"]);
      const manifest = await prisma.representativeVersionResource.findFirstOrThrow({
        where: { publishedVersionId: version.id, resourceKey: "policies/index.md" },
      });
      const historical = await prisma.publicKnowledgeProjectionItem.create({
        data: {
          representativeId: representative.id, publishedVersionId: version.id, resourceKey: manifest.resourceKey,
          sourceKind: manifest.sourceKind, projectedAt: new Date(), contentHash: manifest.contentHash,
          remoteUri: `viking://resources/delegate/reps/${representative.slug}/versions/${version.id}/${manifest.resourceKey}`,
        },
      });
      expect(await prisma.$transaction(tx => readPublishedKnowledgeByProjectionInTransaction(
        tx, representative.id, version.id, [historical.id],
      ))).toEqual([]);
      expect(await getPublishedKnowledgeReadiness(input)).toEqual({ status: "ready", projected: 1, expected: 1, missingKeys: [] });
    } finally {
      await deleteFixture(fixture);
    }
  });

  it("reclaims an expired DELETE_PENDING lease after a worker crash", async () => {
    const fixture = await createFixture();
    const crashedAt = new Date(Date.now() - 5 * 60_000);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ status: "ok", result: {} }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    )));

    try {
      const memory = await prisma.openVikingMemoryRecord.create({
        data: {
          representativeId: fixture.representativeId,
          uri: `viking://user/memories/delegate/${fixture.representativeSlug}/contact/preferences/crash.md`,
          contextType: "memory",
          scope: "contact",
          category: "preference",
          summary: "",
          sourceKind: "collector",
          status: "DELETE_PENDING",
          suppressedAt: crashedAt,
          lastDeleteAttemptAt: crashedAt,
          deletionAttemptCount: 1,
          deletionRequestedByOwnerId: fixture.ownerId,
        },
      });

      const result = await runOpenVikingMemoryDeletionRecoveryTick({
        limit: 4,
      });
      const persisted = await prisma.openVikingMemoryRecord.findUniqueOrThrow({
        where: { id: memory.id },
      });
      const audit = await prisma.eventAudit.findFirstOrThrow({
        where: {
          representativeId: fixture.representativeId,
          type: "OPENVIKING_MEMORY_STATUS_CHANGED",
          payload: {
            path: ["memoryId"],
            equals: memory.id,
          },
        },
        orderBy: { createdAt: "desc" },
      });

      expect(result).toMatchObject({
        processed: 1,
        deleted: 1,
      });
      expect(persisted.status).toBe("DELETED");
      expect(persisted.deletionAttemptCount).toBe(2);
      expect(audit.ownerId).toBe(fixture.ownerId);
      expect(audit.payload).toMatchObject({
        memoryId: memory.id,
        status: "DELETED",
      });
    } finally {
      await deleteFixture(fixture);
    }
  });
});

function verified(document: { uri: string; content: string }) {
  return { remoteUri: document.uri, contentHash: crypto.createHash("sha256").update(document.content).digest("hex") };
}

async function createFixture() {
  const suffix = crypto.randomUUID();
  const owner = await prisma.owner.create({
    data: {
      displayName: `OpenViking operations ${suffix}`,
    },
    select: { id: true },
  });
  const representative = await prisma.representative.create({
    data: {
      ownerId: owner.id,
      slug: `openviking-operations-${suffix}`,
      displayName: "OpenViking operations representative",
      roleSummary: "Exercises durable sync and deletion recovery.",
      tone: "clear",
      languages: ["en"],
      freeScope: [],
      paywalledIntents: [],
      handoffPrompt: "Escalate to the owner.",
      allowedSkills: [],
      actionGate: {},
      openvikingEnabled: true,
      knowledgePack: {
        create: {
          identitySummary: "Durable context operations.",
          faq: [{
            id: "durability",
            title: "How is context synchronized?",
            summary: "Through a durable worker job.",
          }],
          materials: [],
          policies: [],
        },
      },
    },
    select: { id: true, slug: true },
  });
  await completeSyntheticSetup(representative.slug);
  const assetText = "Authoritative PostgreSQL knowledge asset used by the published snapshot.";
  const assetChecksum = crypto.createHash("sha256").update(assetText).digest("hex");
  const knowledgeAsset = await prisma.knowledgeAsset.create({
    data: {
      ownerId: owner.id,
      kind: "TEXT",
      status: "READY",
      visibility: "SELECTED_REPRESENTATIVES",
      title: "Pinned PostgreSQL knowledge",
      sourceText: assetText,
      extractedText: assetText,
      checksum: assetChecksum,
      processingVersion: 1,
      processedAt: new Date(),
      representativeLinks: {
        create: {
          representativeId: representative.id,
          usageMode: "QA_SOURCE",
          reviewStatus: "APPROVED",
          enabled: true,
        },
      },
    },
    select: { id: true },
  });
  return {
    ownerId: owner.id,
    representativeId: representative.id,
    representativeSlug: representative.slug,
    knowledgeAssetId: knowledgeAsset.id,
    knowledgeAssetChecksum: assetChecksum,
  };
}

async function deleteFixture(
  fixture: Awaited<ReturnType<typeof createFixture>>,
) {
  await prisma.eventAudit.deleteMany({
    where: {
      OR: [
        { representativeId: fixture.representativeId },
        { ownerId: fixture.ownerId },
      ],
    },
  });
  await prisma.openVikingMemoryRecord.deleteMany({
    where: { representativeId: fixture.representativeId },
  });
  await prisma.representativeContextSync.deleteMany({
    where: { representativeId: fixture.representativeId },
  });
  const [immutableReceiptCount, immutableResourceCount] = await Promise.all([
    prisma.publicKnowledgeProjectionItem.count({
      where: { representativeId: fixture.representativeId },
    }),
    prisma.representativeVersionResource.count({
      where: { representativeId: fixture.representativeId },
    }),
  ]);
  if (immutableReceiptCount > 0 || immutableResourceCount > 0 ||
    await prisma.workspaceRevision.count({ where: { representativeId: fixture.representativeId } })) {
    // Published resource snapshots and projection receipts intentionally
    // outlive mutable sync jobs. This database is disposable, so retain their
    // restricted parent rows instead of weakening the append-only invariant.
    return;
  }
  await prisma.representativeChannelBinding.deleteMany({
    where: { representativeId: fixture.representativeId },
  });
  await prisma.knowledgePack.deleteMany({
    where: { representativeId: fixture.representativeId },
  });
  await prisma.representative.updateMany({
    where: { id: fixture.representativeId },
    data: { activeVersionId: null },
  });
  await prisma.representativeVersion.deleteMany({
    where: { representativeId: fixture.representativeId },
  });
  await prisma.representative.deleteMany({
    where: { id: fixture.representativeId },
  });
  await prisma.owner.deleteMany({
    where: { id: fixture.ownerId },
  });
}

function assertSafePostgresE2eTarget() {
  const rawUrl = process.env.DATABASE_URL?.trim();
  if (!rawUrl) {
    throw new Error("DATABASE_URL is required for the OpenViking PostgreSQL E2E.");
  }
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const database = parsed.pathname.replace(/^\/+/, "").toLowerCase();
  const safeHost = host === "localhost" || host === "127.0.0.1" || host === "::1";
  const safeDatabase =
    database.includes("test")
    || database.includes("e2e")
    || database.includes("delegate");
  if (!safeHost || !safeDatabase) {
    throw new Error(
      `Refusing OpenViking PostgreSQL E2E against ${host}/${database}.`,
    );
  }
}
