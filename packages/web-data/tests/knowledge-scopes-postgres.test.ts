import { createHash, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

import { enqueueKnowledgeIngestion, enqueueKnowledgeIndexRecovery, runKnowledgeIndexReconciliationTick, runKnowledgeIngestionTick } from "../src/knowledge-ingestion";
import { runKnowledgeMemoryTick } from "../src/knowledge-memory-attempts";
import { prisma } from "../src/prisma";

const enabled = process.env.KNOWLEDGE_SCOPES_PG_TEST === "1";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL!);
  if (url.hostname !== "127.0.0.1" || Number(url.port) < 32768 || url.pathname !== "/c011_scoped_test") {
    throw new Error("Use a dedicated local c011_scoped_test database.");
  }
}

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await prisma.$disconnect();
});

describe.skipIf(!enabled)("database-backed knowledge ingestion scopes", () => {
  it("holds readiness for the representative index while memory progresses independently", async () => {
    let representativeReady = false;
    let verificationHeld = false;
    let startVerification!: () => void;
    const verificationStarted = new Promise<void>((resolve) => { startVerification = resolve; });
    let finishVerification!: () => void;
    const releaseVerification = new Promise<void>((resolve) => { finishVerification = resolve; });
    const sentIndexes = new Map<string, { task_id: string; target_uri: string; content_sha256: string }>();
    const sentMemories = new Map<string, { task_id: string; target_uri: string }>();
    const ok = (result: unknown) => Response.json({ status: "ok", result });
    const status = (record: { task_id: string; target_uri: string; content_sha256: string }) => {
      const verified = !record.target_uri.includes("/reps/") || representativeReady;
      return ok({ ...record, status: verified ? "completed" : "pending", stage: null, index_verified: verified });
    };
    vi.stubEnv("OPENVIKING_ENABLED", "true");
    vi.stubEnv("OPENVIKING_MODEL_CREDENTIALS_CONFIGURED", "true");
    vi.stubEnv("OPENVIKING_INTERNAL_BASE_URL", "http://provider.invalid");
    vi.stubEnv("KNOWLEDGE_VECTOR_BACKEND", "openviking");
    vi.stubGlobal("fetch", vi.fn(async (url: URL | string, options?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/temp_upload")) return ok({ temp_file_id: "shared_fixture" });
      if (path.endsWith("/knowledge-index")) {
        const body = JSON.parse(String(options?.body));
        const record = {
          task_id: randomUUID(), target_uri: body.target_uri, content_sha256: body.content_sha256,
        };
        expect(sentIndexes.has(body.dispatch_id)).toBe(false);
        sentIndexes.set(body.dispatch_id, record);
        return status(record);
      }
      if (path.endsWith("/knowledge-memory")) {
        const body = JSON.parse(String(options?.body));
        const index = sentIndexes.get(body.index_dispatch_id)!;
        const record = { task_id: randomUUID(), target_uri: index.target_uri };
        sentMemories.set(body.dispatch_id, record);
        return ok({ ...record, status: "pending", stage: null, archive_uri: null, association_verified: false });
      }
      if (path.includes("/knowledge-index/")) {
        const record = sentIndexes.get(path.split("/").at(-1)!);
        if (verificationHeld && record?.target_uri.includes("/reps/")) {
          startVerification();
          await releaseVerification;
        }
        return record ? status(record) : new Response(null, { status: 404 });
      }
      if (path.includes("/knowledge-memory/")) {
        const record = sentMemories.get(path.split("/").at(-1)!);
        return record
          ? ok({ ...record, status: "pending", stage: null, archive_uri: null, association_verified: false })
          : new Response(null, { status: 404 });
      }
      throw new Error(`Unexpected Provider fixture request: ${path}`);
    }));

    const owner = await prisma.owner.create({ data: { displayName: "Synthetic c011 workspace" } });
    const representative = await prisma.representative.create({
      data: {
        ownerId: owner.id, slug: `c011-${randomUUID()}`, displayName: "Synthetic representative",
        roleSummary: "Fixture", tone: "neutral", languages: ["zh"], freeScope: [], paywalledIntents: [],
        handoffPrompt: "Fixture", allowedSkills: [], actionGate: {},
      },
    });
    try {
      const a = await prisma.knowledgeAsset.create({
        data: {
          ownerId: owner.id, title: "First document", kind: "TEXT",
          sourceText: "Synthetic first document text for scoped ingestion acceptance.",
          representativeLinks: { create: { representativeId: representative.id } },
        },
      });
      const b = await prisma.knowledgeAsset.create({
        data: {
          ownerId: owner.id, title: "Second document", kind: "TEXT",
          sourceText: "Synthetic second document text for independent ingestion acceptance.",
        },
      });
      const getAsset = (id: string) => prisma.knowledgeAsset.findUniqueOrThrow({ where: { id } });
      const tick = async (assetId: string) => {
        await prisma.knowledgeIngestionJob.updateMany({ where: { assetId }, data: { availableAt: new Date(0) } });
        await prisma.knowledgeIndexScope.updateMany({ where: { assetId }, data: { availableAt: new Date(0) } });
        await runKnowledgeIngestionTick(assetId);
        await runKnowledgeIndexReconciliationTick(assetId);
      };

      await enqueueKnowledgeIngestion(owner.id, a.id);
      await prisma.knowledgeIngestionJob.update({ where: { assetId: a.id }, data: { attempts: 359 } });
      await tick(a.id);
      expect((await getAsset(a.id)).status).toBe("PROCESSING");
      expect(await prisma.knowledgeIngestionJob.findUniqueOrThrow({ where: { assetId: a.id } }))
        .toMatchObject({ status: "reconciling", attempts: 360 });
      expect(await prisma.knowledgeIndexScope.findMany({
        where: { assetId: a.id }, select: { scopeKey: true, status: true }, orderBy: { scopeKey: "asc" },
      })).toEqual([
        { scopeKey: `representative:${representative.id}`, status: "checking" },
        { scopeKey: "workspace", status: "succeeded" },
      ]);
      await runKnowledgeMemoryTick();
      expect(sentMemories.size).toBe(1);

      verificationHeld = true;
      await prisma.knowledgeIngestionJob.update({ where: { assetId: a.id }, data: { availableAt: new Date(0) } });
      await prisma.knowledgeIndexScope.updateMany({ where: { assetId: a.id }, data: { availableAt: new Date(0) } });
      const blockedReconciliation = runKnowledgeIndexReconciliationTick(a.id);
      await verificationStarted;
      await enqueueKnowledgeIngestion(owner.id, b.id);
      await tick(b.id);
      await tick(b.id);
      expect((await getAsset(b.id)).status).toBe("READY");
      expect((await getAsset(a.id)).status).toBe("PROCESSING");

      representativeReady = true;
      verificationHeld = false;
      finishVerification();
      await blockedReconciliation;
      await tick(a.id);
      await tick(a.id);
      expect((await getAsset(a.id)).status).toBe("READY");
      expect(await prisma.knowledgeMemoryAttempt.count({
        where: { indexScope: { assetId: a.id } },
      })).toBe(2);
      expect(sentIndexes.size).toBe(3);
    } finally {
      finishVerification();
      await prisma.knowledgeIngestionJob.deleteMany({ where: { ownerId: owner.id } });
      await prisma.knowledgeAsset.deleteMany({ where: { ownerId: owner.id } });
      await prisma.representative.delete({ where: { id: representative.id } });
      await prisma.owner.delete({ where: { id: owner.id } });
    }
  });

  it("coalesces historical recovery and submits only the representative's terminated index", async () => {
    vi.stubEnv("OPENVIKING_ENABLED", "true");
    vi.stubEnv("OPENVIKING_MODEL_CREDENTIALS_CONFIGURED", "true");
    vi.stubEnv("OPENVIKING_INTERNAL_BASE_URL", "http://provider.invalid");
    vi.stubEnv("KNOWLEDGE_VECTOR_BACKEND", "openviking");
    const owner = await prisma.owner.create({ data: { displayName: "Synthetic historical workspace" } });
    const representative = await prisma.representative.create({
      data: {
        ownerId: owner.id, slug: `c011-legacy-${randomUUID()}`, displayName: "Synthetic representative",
        roleSummary: "Fixture", tone: "neutral", languages: ["zh"], freeScope: [], paywalledIntents: [],
        handoffPrompt: "Fixture", allowedSkills: [], actionGate: {},
      },
    });
    try {
      const text = "This synthetic legacy article has an already indexed workspace scope.";
      const asset = await prisma.knowledgeAsset.create({
        data: {
          ownerId: owner.id, title: "Legacy document", kind: "TEXT", sourceText: text, extractedText: text,
          checksum: createHash("sha256").update(text).digest("hex"), status: "FAILED", processingVersion: 3,
          representativeLinks: { create: { representativeId: representative.id } },
        },
      });
      const workspaceUri = `viking://resources/delegate/workspaces/${owner.id}/knowledge/${asset.id}.md`;
      const representativeUri = `viking://resources/delegate/reps/${representative.slug}/knowledge/${asset.id}.md`;
      const workspaceTaskId = randomUUID();
      const representativeTaskId = randomUUID();
      await prisma.knowledgeIngestionJob.create({
        data: {
          assetId: asset.id, ownerId: owner.id, status: "failed",
          checkpoint: {
            extracted: "yes",
            [`index:${workspaceUri}`]: workspaceTaskId,
            [`index:${representativeUri}`]: representativeTaskId,
          },
        },
      });
      let representativeState = "pending";
      const submissions: Array<{ target_uri: string; retry_of_task_id: string }> = [];
      const ok = (result: unknown) => Response.json({ status: "ok", result });
      vi.stubGlobal("fetch", vi.fn(async (url: URL | string, options?: RequestInit) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/legacy-proof")) {
          const body = JSON.parse(String(options?.body));
          const workspace = body.task_id === workspaceTaskId;
          if (!workspace && representativeState === "unknown") return new Response(null, { status: 404 });
          return ok({ ...body, status: workspace ? "completed" : representativeState, stage: null, index_verified: workspace });
        }
        if (path.endsWith("/temp_upload")) return ok({ temp_file_id: "shared_fixture" });
        if (path.endsWith("/knowledge-index")) {
          const body = JSON.parse(String(options?.body));
          submissions.push(body);
          return ok({ ...body, task_id: randomUUID(), status: "completed", stage: null, index_verified: true });
        }
        if (path.includes("/knowledge-index/")) return new Response(null, { status: 404 });
        throw new Error(`Unexpected Provider fixture request: ${path}`);
      }));

      await Promise.all([
        enqueueKnowledgeIndexRecovery(owner.id, asset.id),
        enqueueKnowledgeIndexRecovery(owner.id, asset.id),
      ]);
      const tick = async () => {
        await prisma.knowledgeIngestionJob.updateMany({ where: { assetId: asset.id }, data: { availableAt: new Date(0) } });
        await prisma.knowledgeIndexScope.updateMany({ where: { assetId: asset.id }, data: { availableAt: new Date(0) } });
        await runKnowledgeIndexReconciliationTick(asset.id);
      };
      await tick();
      representativeState = "unknown";
      await tick();
      expect(submissions).toEqual([]);
      representativeState = "failed";
      await tick();
      await tick();
      await tick();
      expect(submissions).toEqual([expect.objectContaining({
        target_uri: representativeUri, retry_of_task_id: representativeTaskId,
      })]);
      expect(await prisma.knowledgeAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({
        status: "READY", processingVersion: 3, vectorUri: workspaceUri,
      });
      expect(await prisma.knowledgeIndexScope.findFirstOrThrow({
        where: { assetId: asset.id, scopeKey: "workspace" },
      })).toMatchObject({ providerTaskId: workspaceTaskId, targetUri: workspaceUri, status: "succeeded" });
    } finally {
      await prisma.knowledgeIngestionJob.deleteMany({ where: { ownerId: owner.id } });
      await prisma.knowledgeAsset.deleteMany({ where: { ownerId: owner.id } });
      await prisma.representative.delete({ where: { id: representative.id } });
      await prisma.owner.delete({ where: { id: owner.id } });
    }
  });

  it("leaves a replacement queued when a stale reconciliation loses its claim", async () => {
    const owner = await prisma.owner.create({ data: { displayName: "Synthetic claim race workspace" } });
    const asset = await prisma.knowledgeAsset.create({
      data: { ownerId: owner.id, title: "Concurrent replacement", kind: "TEXT", status: "PROCESSING" },
    });
    try {
      await prisma.knowledgeIngestionJob.create({
        data: { assetId: asset.id, ownerId: owner.id, status: "reconciling", attempts: 360, checkpoint: { extracted: "yes" } },
      });
      const replacement = { replacement: "synthetic replacement must be read by the ingestion slot" };
      let reconciliation: Promise<void> | undefined;
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "assetId" FROM "KnowledgeIngestionJob" WHERE "assetId" = ${asset.id} FOR UPDATE`;
        reconciliation = runKnowledgeIndexReconciliationTick(asset.id);
        void reconciliation.catch(() => undefined);
        let claimWaiting: boolean | undefined;
        for (let i = 0; !claimWaiting && i < 120; i += 1) {
          const [observation] = await prisma.$queryRaw<Array<{ waiting: boolean }>>`
            SELECT EXISTS(SELECT 1 FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND query LIKE '%UPDATE%KnowledgeIngestionJob%') AS waiting`;
          claimWaiting = observation?.waiting;
          if (!claimWaiting) await new Promise<void>((resolve) => setTimeout(resolve, 25));
        }
        expect(claimWaiting).toBe(true);
        await tx.knowledgeIngestionJob.update({
          where: { assetId: asset.id }, data: { status: "pending", attempts: 0, checkpoint: replacement },
        });
      });
      await reconciliation;
      expect(await prisma.knowledgeIngestionJob.findUniqueOrThrow({ where: { assetId: asset.id } })).toMatchObject({
        status: "pending", attempts: 0, checkpoint: replacement, leaseToken: null,
      });
    } finally {
      await prisma.knowledgeIngestionJob.deleteMany({ where: { ownerId: owner.id } });
      await prisma.knowledgeAsset.delete({ where: { id: asset.id } });
      await prisma.owner.delete({ where: { id: owner.id } });
    }
  });
});
