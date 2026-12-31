import { createHash, randomUUID } from "node:crypto";
import { S3Client } from "@aws-sdk/client-s3";
import { afterAll, describe, expect, it, vi } from "vitest";

import { enqueueKnowledgeIngestion, enqueueKnowledgeIndexRecovery, runKnowledgeIndexReconciliationTick, runKnowledgeIngestionTick } from "../src/knowledge-ingestion";
import { deleteKnowledgeAsset, listWorkbenchKnowledgeFiles, setRepresentativeKnowledgeAssetBindings, updateKnowledgeAsset } from "../src/knowledge-library";
import { getKnowledgeTaskDetails, runKnowledgeMemoryTick } from "../src/knowledge-memory-attempts";
import { knowledgeBindingKey } from "../src/knowledge-scoped-index";
import { runKnowledgeSourceCleanupTick } from "../src/knowledge-source-cleanup";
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
          ? ok({ ...record, status: "completed", stage: null, archive_uri: null, association_verified: false })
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
      for (let i = 0; i < 4; i += 1) {
        await prisma.knowledgeMemoryAttempt.updateMany({
          where: { indexScope: { assetId: a.id } }, data: { availableAt: new Date(0) },
        });
        await runKnowledgeMemoryTick();
      }

      verificationHeld = true;
      await prisma.knowledgeIngestionJob.update({ where: { assetId: a.id }, data: { availableAt: new Date(0) } });
      await prisma.knowledgeIndexScope.updateMany({ where: { assetId: a.id }, data: { availableAt: new Date(0) } });
      const blockedReconciliation = runKnowledgeIndexReconciliationTick(a.id);
      await verificationStarted;
      await enqueueKnowledgeIngestion(owner.id, b.id);
      await tick(b.id);
      // A verified provider receipt should not wait for another 10 s foreground poll.
      expect((await getAsset(b.id)).status).toBe("READY");
      expect((await getAsset(a.id)).status).toBe("PROCESSING");

      representativeReady = true;
      verificationHeld = false;
      finishVerification();
      await blockedReconciliation;
      // The same applies to the 30 s recovery lane.
      expect((await getAsset(a.id)).status).toBe("READY");
      expect((await getKnowledgeTaskDetails(owner.id, a.id)).memory).toEqual(expect.arrayContaining([
        expect.objectContaining({ status: "needs_verification", failure: "记忆任务已结束，关联结果待核对。" }),
      ]));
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

      expect(await listWorkbenchKnowledgeFiles(owner.id)).toMatchObject([{ id: asset.id, retryAction: "retry_index" }]);
      await Promise.all([
        enqueueKnowledgeIndexRecovery(owner.id, asset.id),
        enqueueKnowledgeIndexRecovery(owner.id, asset.id),
      ]);
      expect(await listWorkbenchKnowledgeFiles(owner.id)).toMatchObject([{ id: asset.id, status: "processing", stage: "vectorize" }]);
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

  it.each([false, true])("recovers a new grant independently (legacy placeholder: %s)", async (legacyPlaceholder) => {
    vi.stubEnv("OPENVIKING_ENABLED", "true");
    vi.stubEnv("OPENVIKING_MODEL_CREDENTIALS_CONFIGURED", "true");
    vi.stubEnv("OPENVIKING_INTERNAL_BASE_URL", "http://provider.invalid");
    vi.stubEnv("KNOWLEDGE_VECTOR_BACKEND", "openviking");
    const submissions: Array<{ target_uri: string; retry_of_task_id?: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: URL | string, options?: RequestInit) => {
      const path = new URL(url).pathname;
      const ok = (result: unknown) => Response.json({ status: "ok", result });
      if (path.endsWith("/temp_upload")) return ok({ temp_file_id: "shared_fixture" });
      if (path.endsWith("/knowledge-index")) {
        const body = JSON.parse(String(options?.body));
        submissions.push(body);
        return ok({ ...body, task_id: randomUUID(), status: "completed", stage: null, index_verified: true });
      }
      if (path.includes("/knowledge-index/")) return new Response(null, { status: 404 });
      throw new Error(`Unexpected Provider fixture request: ${path}`);
    }));
    const owner = await prisma.owner.create({ data: { displayName: "Synthetic grant recovery workspace" } });
    const representative = await prisma.representative.create({
      data: {
        ownerId: owner.id, slug: `c011-grant-${randomUUID()}`, displayName: "Synthetic representative",
        roleSummary: "Fixture", tone: "neutral", languages: ["zh"], freeScope: [], paywalledIntents: [],
        handoffPrompt: "Fixture", allowedSkills: [], actionGate: {},
      },
    });
    try {
      const asset = await prisma.knowledgeAsset.create({
        data: {
          ownerId: owner.id, title: "Grant test", kind: "TEXT",
          sourceText: "Synthetic document to verify a revoked grant cannot be reused on recovery.",
          visibility: "SELECTED_REPRESENTATIVES",
          representativeLinks: { create: { representativeId: representative.id } },
        },
      });
      const tick = async () => {
        await prisma.knowledgeIngestionJob.updateMany({ where: { assetId: asset.id }, data: { availableAt: new Date(0) } });
        await runKnowledgeIngestionTick(asset.id);
        await runKnowledgeIndexReconciliationTick(asset.id);
      };
      const representativeScope = { assetId: asset.id, scopeKey: `representative:${representative.id}` };
      const workspaceScope = { assetId: asset.id, scopeKey: "workspace" };
      await enqueueKnowledgeIngestion(owner.id, asset.id);
      await tick();
      await tick();
      const old = await prisma.knowledgeIndexScope.findFirstOrThrow({ where: representativeScope });
      const workspace = await prisma.knowledgeIndexScope.findFirstOrThrow({ where: workspaceScope });
      await setRepresentativeKnowledgeAssetBindings(owner.id, representative.slug, []);
      await tick();
      await setRepresentativeKnowledgeAssetBindings(owner.id, representative.slug, [asset.id]);

      // Hand recovery a regrant for which the foreground job ended before the
      // new grant had any Provider dispatch to inspect.
      await prisma.knowledgeAsset.update({ where: { id: asset.id }, data: { status: "FAILED" } });
      await prisma.knowledgeIngestionJob.update({ where: { assetId: asset.id }, data: {
        status: "failed", checkpoint: { extracted: "yes" },
      } });
      await Promise.all([
        enqueueKnowledgeIndexRecovery(owner.id, asset.id),
        enqueueKnowledgeIndexRecovery(owner.id, asset.id),
      ]);
      if (legacyPlaceholder) {
        const binding = await prisma.knowledgeAssetRepresentative.findFirstOrThrow({
          where: { assetId: asset.id, representativeId: representative.id },
        });
        await prisma.knowledgeIndexScope.create({ data: {
          ...representativeScope, version: old.version, bindingKey: knowledgeBindingKey(binding.id, binding.updatedAt),
          checksum: old.checksum, contentHash: old.contentHash, dispatchId: randomUUID(), status: "legacy_checking",
          targetUri: `viking://resources/delegate/reps/${representative.slug}/knowledge/${asset.id}.md`,
        } });
      }
      await tick();
      await tick();
      const current = await prisma.knowledgeIndexScope.findFirstOrThrow({
        where: { ...representativeScope, bindingKey: { not: old.bindingKey } },
      });
      expect(current).toMatchObject({ status: "succeeded", retryOfTaskId: null });
      expect(current.targetUri).not.toBe(old.targetUri);
      expect(submissions.slice(2)).toEqual([expect.objectContaining({ target_uri: current.targetUri })]);
      expect(await prisma.knowledgeIndexScope.findFirstOrThrow({ where: workspaceScope })).toMatchObject({
        id: workspace.id, providerTaskId: workspace.providerTaskId, targetUri: workspace.targetUri,
      });
      expect(await prisma.knowledgeAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({ status: "READY" });
      expect(await getKnowledgeTaskDetails(owner.id, asset.id)).toMatchObject({ reconciling: false });
    } finally {
      await prisma.knowledgeIndexCleanup.deleteMany({ where: { ownerId: owner.id } });
      await prisma.knowledgeIngestionJob.deleteMany({ where: { ownerId: owner.id } });
      await prisma.knowledgeAsset.deleteMany({ where: { ownerId: owner.id } });
      await prisma.representative.delete({ where: { id: representative.id } });
      await prisma.owner.delete({ where: { id: owner.id } });
    }
  });

  it("requeues a title edit when the previous configuration is being reconciled", async () => {
    const owner = await prisma.owner.create({ data: { displayName: "Synthetic configuration workspace" } });
    const asset = await prisma.knowledgeAsset.create({
      data: { ownerId: owner.id, title: "First title", kind: "TEXT", status: "PROCESSING" },
    });
    try {
      await prisma.knowledgeIngestionJob.create({
        data: { assetId: asset.id, ownerId: owner.id, status: "reconciling", attempts: 360, checkpoint: { extracted: "yes" } },
      });
      await updateKnowledgeAsset(owner.id, asset.id, { title: "Second title" });
      const queued = await prisma.knowledgeIngestionJob.findUniqueOrThrow({ where: { assetId: asset.id } });
      expect(queued).toMatchObject({ status: "pending", attempts: 0 });
      expect(queued.checkpoint).toEqual({ indexProtocol: "scoped" });
    } finally {
      await prisma.knowledgeIngestionJob.deleteMany({ where: { assetId: asset.id } });
      await prisma.knowledgeAsset.delete({ where: { id: asset.id } });
      await prisma.owner.delete({ where: { id: owner.id } });
    }
  });

  it("locks the asset before changing its representative bindings", async () => {
    const owner = await prisma.owner.create({ data: { displayName: "Synthetic binding lock workspace" } });
    const representative = () => prisma.representative.create({ data: {
      ownerId: owner.id, slug: `c011-lock-${randomUUID()}`, displayName: "Synthetic representative",
      roleSummary: "Fixture", tone: "neutral", languages: ["zh"], freeScope: [], paywalledIntents: [],
      handoffPrompt: "Fixture", allowedSkills: [], actionGate: {},
    } });
    const revoked = await representative();
    const retained = await representative();
    const asset = await prisma.knowledgeAsset.create({ data: {
      ownerId: owner.id, title: "Concurrent binding fixture", kind: "TEXT", status: "PROCESSING",
      visibility: "SELECTED_REPRESENTATIVES",
      representativeLinks: { create: [{ representativeId: revoked.id }, { representativeId: retained.id }] },
    } });
    let revocation: ReturnType<typeof setRepresentativeKnowledgeAssetBindings> | undefined;
    try {
      await prisma.knowledgeIngestionJob.create({ data: {
        assetId: asset.id, ownerId: owner.id, status: "reconciling", attempts: 360,
      } });
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "KnowledgeAsset" WHERE id = ${asset.id} FOR UPDATE`;
        const [backend] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        if (!backend) throw new Error("Missing PostgreSQL backend PID");
        revocation = setRepresentativeKnowledgeAssetBindings(owner.id, revoked.slug, []);
        void revocation.catch(() => undefined);
        let waiting = false;
        for (let i = 0; !waiting && i < 120; i += 1) {
          const [observation] = await prisma.$queryRaw<Array<{ waiting: boolean }>>`
            SELECT EXISTS(SELECT 1 FROM pg_stat_activity
              WHERE ${backend.pid}::integer = ANY(pg_blocking_pids(pid))) AS waiting`;
          waiting = observation?.waiting ?? false;
          if (!waiting) await new Promise<void>((resolve) => setTimeout(resolve, 25));
        }
        expect(waiting).toBe(true);
        // A file edit takes the asset lock first, then rewrites its bindings.
        await tx.knowledgeAssetRepresentative.deleteMany({ where: { assetId: asset.id, representativeId: revoked.id } });
      }, { timeout: 10_000 });
      await revocation;
      expect(await prisma.knowledgeAssetRepresentative.findMany({ where: { assetId: asset.id }, select: { representativeId: true } }))
        .toEqual([{ representativeId: retained.id }]);
    } finally {
      await revocation?.catch(() => undefined);
      await prisma.knowledgeIndexCleanup.deleteMany({ where: { ownerId: owner.id } });
      await prisma.knowledgeIngestionJob.delete({ where: { assetId: asset.id } });
      await prisma.knowledgeAsset.delete({ where: { id: asset.id } });
      await prisma.representative.deleteMany({ where: { ownerId: owner.id } });
      await prisma.owner.delete({ where: { id: owner.id } });
    }
  });

  it("does not log an old memory query failure after its asset is replaced", async () => {
    vi.stubEnv("OPENVIKING_INTERNAL_BASE_URL", "http://provider.invalid");
    const owner = await prisma.owner.create({ data: { displayName: "Synthetic memory polling workspace" } });
    const asset = await prisma.knowledgeAsset.create({
      data: { ownerId: owner.id, title: "Polling race", kind: "TEXT", processingVersion: 1, checksum: "v1" },
    });
    try {
      const scope = await prisma.knowledgeIndexScope.create({ data: {
        assetId: asset.id, version: 1, checksum: "v1", scopeKey: "workspace", bindingKey: "",
        targetUri: "viking://resources/delegate/workspaces/fixture/knowledge/old.md",
        contentHash: "old", dispatchId: randomUUID(), status: "succeeded",
      } });
      const attempt = await prisma.knowledgeMemoryAttempt.create({
        data: { indexScopeId: scope.id, attempt: 1, dispatchId: randomUUID(), reason: "Synthetic query", detailedLogs: false },
      });
      const fetchMock = vi.fn(async () => {
        await prisma.knowledgeAsset.update({ where: { id: asset.id }, data: { processingVersion: 2, checksum: "v2" } });
        throw new Error("Synthetic transport failure");
      });
      vi.stubGlobal("fetch", fetchMock);
      await runKnowledgeMemoryTick();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(await prisma.knowledgeMemoryAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).toMatchObject({
        failure: null, leaseToken: null,
      });
      expect((await getKnowledgeTaskDetails(owner.id, asset.id)).memory).toEqual([]);
    } finally {
      await prisma.knowledgeAsset.delete({ where: { id: asset.id } });
      await prisma.owner.delete({ where: { id: owner.id } });
    }
  });

  it("can recover a current ingestion that failed before dispatching an index", async () => {
    vi.stubEnv("OPENVIKING_ENABLED", "false");
    vi.stubEnv("OPENVIKING_MODEL_CREDENTIALS_CONFIGURED", "true");
    vi.stubEnv("OPENVIKING_INTERNAL_BASE_URL", "http://provider.invalid");
    const owner = await prisma.owner.create({ data: { displayName: "Synthetic pre-dispatch workspace" } });
    const asset = await prisma.knowledgeAsset.create({ data: {
      ownerId: owner.id, title: "Pre-dispatch failure", kind: "TEXT",
      sourceText: "Synthetic source with enough text to reach the scoped index stage.",
    } });
    try {
      await enqueueKnowledgeIngestion(owner.id, asset.id);
      await runKnowledgeIngestionTick(asset.id);
      expect(await prisma.knowledgeAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({
        status: "FAILED", extractedText: asset.sourceText,
      });
      expect(await prisma.knowledgeIndexScope.count({ where: { assetId: asset.id } })).toBe(0);
      expect(await listWorkbenchKnowledgeFiles(owner.id)).toMatchObject([{ id: asset.id, retryAction: "retry_index" }]);

      vi.stubEnv("OPENVIKING_ENABLED", "true");
      const submissions: Array<{ target_uri: string; retry_of_task_id?: string }> = [];
      vi.stubGlobal("fetch", vi.fn(async (url: URL | string, options?: RequestInit) => {
        const path = new URL(url).pathname;
        const ok = (result: unknown) => Response.json({ status: "ok", result });
        if (path.endsWith("/temp_upload")) return ok({ temp_file_id: "shared_fixture" });
        if (path.endsWith("/knowledge-index")) {
          const body = JSON.parse(String(options?.body));
          submissions.push(body);
          return ok({ ...body, task_id: randomUUID(), status: "completed", stage: null, index_verified: true });
        }
        return new Response(null, { status: 404 });
      }));
      await enqueueKnowledgeIndexRecovery(owner.id, asset.id);
      for (let i = 0; i < 2; i++) {
        await prisma.knowledgeIngestionJob.update({ where: { assetId: asset.id }, data: { availableAt: new Date(0) } });
        await runKnowledgeIndexReconciliationTick(asset.id);
      }
      expect(submissions).toHaveLength(1);
      expect(submissions[0]?.target_uri).toMatch(/-v\d+\.md$/);
      expect(submissions[0]?.retry_of_task_id).toBeUndefined();
      expect(await prisma.knowledgeAsset.findUniqueOrThrow({ where: { id: asset.id } })).toMatchObject({ status: "READY" });
    } finally {
      await prisma.knowledgeIngestionJob.delete({ where: { assetId: asset.id } });
      await prisma.knowledgeAsset.delete({ where: { id: asset.id } });
      await prisma.owner.delete({ where: { id: owner.id } });
    }
  });

  it("only submits fresh memory attempts, backs off unknown work and checks late receipts", async () => {
    vi.stubEnv("OPENVIKING_INTERNAL_BASE_URL", "http://provider.invalid");
    const owner = await prisma.owner.create({ data: { displayName: "Synthetic memory queue" } });
    const asset = await prisma.knowledgeAsset.create({ data: {
      ownerId: owner.id, title: "Dispatch evidence", kind: "TEXT", processingVersion: 1, checksum: "v1",
    } });
    try {
      const scope = await prisma.knowledgeIndexScope.create({ data: {
        assetId: asset.id, version: 1, checksum: "v1", scopeKey: "workspace", bindingKey: "",
        targetUri: "viking://resources/delegate/workspaces/fixture/knowledge/document.md",
        contentHash: "synthetic", dispatchId: randomUUID(), status: "succeeded",
      } });
      const base = { indexScopeId: scope.id, reason: "Synthetic memory", detailedLogs: false };
      const old = await prisma.knowledgeMemoryAttempt.create({ data: {
        ...base, attempt: 1, dispatchId: randomUUID(), status: "needs_verification", leaseToken: "old-worker", leaseExpiresAt: new Date(0),
        createdAt: new Date(0), availableAt: new Date(0),
      } });
      const fresh = await prisma.knowledgeMemoryAttempt.create({ data: {
        ...base, attempt: 2, dispatchId: randomUUID(),
      } });
      const task = randomUUID();
      const submissions: string[] = [];
      let mode = "missing";
      let declared = false;
      vi.stubGlobal("fetch", vi.fn(async (url: URL | string, options?: RequestInit) => {
        const path = new URL(url).pathname;
        if (path.endsWith("/knowledge-memory")) {
          const dispatchId = JSON.parse(String(options?.body)).dispatch_id;
          submissions.push(dispatchId);
          const row = await prisma.knowledgeMemoryAttempt.findUniqueOrThrow({ where: { dispatchId } });
          declared = row.status === "checking" && Boolean(row.leaseToken);
          throw new Error("Lost POST result");
        }
        if (mode === "missing") return new Response(null, { status: 404 });
        return Response.json({ status: "ok", result: {
          target_uri: scope.targetUri, task_id: mode === "wrong-task" ? randomUUID() : task,
          status: "completed", stage: null, archive_uri: null,
          association_verified: mode !== "unverified", retry_safe: false,
        } });
      }));
      await runKnowledgeMemoryTick();
      await runKnowledgeMemoryTick();
      expect(submissions).toEqual([fresh.dispatchId]);
      expect(declared).toBe(true);
      const previous = await prisma.knowledgeMemoryAttempt.findUniqueOrThrow({ where: { id: old.id } });
      expect(previous.status).toBe("needs_verification");
      expect(previous.availableAt.getTime() - Date.now()).toBeGreaterThan(60_000);
      const poll = async (state: string) => {
        mode = state;
        await prisma.knowledgeMemoryAttempt.update({ where: { id: fresh.id }, data: { availableAt: new Date(0) } });
        await runKnowledgeMemoryTick();
        return prisma.knowledgeMemoryAttempt.findUniqueOrThrow({ where: { id: fresh.id } });
      };
      expect((await poll("missing")).status).toBe("needs_verification");
      expect(await poll("unverified")).toMatchObject({ providerTaskId: task, status: "needs_verification", retrySafe: false });
      expect((await poll("missing")).providerTaskId).toBe(task);
      expect(await poll("wrong-task")).toMatchObject({ providerTaskId: task, status: "needs_verification" });
      expect((await poll("verified")).status).toBe("succeeded");
      expect(submissions).toEqual([fresh.dispatchId]);
    } finally {
      await prisma.knowledgeAsset.delete({ where: { id: asset.id } });
      await prisma.owner.delete({ where: { id: owner.id } });
    }
  });

  it("keeps the confirmed memory timeout during subsequent inconclusive polls", async () => {
    vi.stubEnv("OPENVIKING_INTERNAL_BASE_URL", "http://provider.invalid");
    const owner = await prisma.owner.create({ data: { displayName: "Synthetic timeout evidence workspace" } });
    const asset = await prisma.knowledgeAsset.create({ data: {
      ownerId: owner.id, title: "Retain the observed timeout", kind: "TEXT", processingVersion: 1, checksum: "v1",
    } });
    try {
      const scope = await prisma.knowledgeIndexScope.create({ data: {
        assetId: asset.id, version: 1, checksum: "v1", scopeKey: "workspace", bindingKey: "",
        targetUri: "viking://resources/delegate/workspaces/fixture/knowledge/timeout.md",
        contentHash: "timeout", dispatchId: randomUUID(), status: "succeeded",
      } });
      const attempt = await prisma.knowledgeMemoryAttempt.create({ data: {
        indexScopeId: scope.id, attempt: 1, dispatchId: randomUUID(), reason: "Synthetic timeout", detailedLogs: false,
      } });
      const taskId = randomUUID();
      const receipt = (timedOut: boolean) => Response.json({ status: "ok", result: {
        target_uri: scope.targetUri, task_id: taskId, status: "pending", stage: null, archive_uri: null,
        association_verified: false, retry_safe: false, timed_out: timedOut,
      } });
      const fetchMock = vi.fn().mockResolvedValueOnce(receipt(true))
        .mockRejectedValueOnce(new Error("Synthetic network failure")).mockResolvedValueOnce(receipt(false));
      vi.stubGlobal("fetch", fetchMock);
      for (let i = 0; i < 3; i++) {
        await prisma.knowledgeMemoryAttempt.update({ where: { id: attempt.id }, data: { availableAt: new Date(0) } });
        await runKnowledgeMemoryTick();
        expect(await prisma.knowledgeMemoryAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).toMatchObject({
          status: "needs_verification", failure: "记忆关联执行超时。", retrySafe: false,
        });
      }
    } finally {
      await prisma.knowledgeAsset.delete({ where: { id: asset.id } });
      await prisma.owner.delete({ where: { id: owner.id } });
    }
  });

  it("preserves the source when restore wins against permanent deletion", async () => {
    const owner = await prisma.owner.create({ data: { displayName: "Synthetic restore workspace" } });
    const asset = await prisma.knowledgeAsset.create({ data: {
      ownerId: owner.id, title: "Restored source fixture", kind: "PDF", status: "ARCHIVED", archivedAt: new Date(),
      sourceObjectBucket: "synthetic-test", sourceObjectKey: "synthetic/restored.pdf",
    } });
    const removeObject = vi.spyOn(S3Client.prototype, "send").mockResolvedValue(undefined);
    let deletion: Promise<void> | undefined;
    try {
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "KnowledgeAsset" WHERE id = ${asset.id} FOR UPDATE`;
        const [backend] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        if (!backend) throw new Error("Missing PostgreSQL backend PID");
        deletion = deleteKnowledgeAsset(owner.id, asset.id);
        void deletion.catch(() => undefined);
        let observed = false;
        for (let i = 0; !observed && i < 120; i += 1) {
          const [observation] = await prisma.$queryRaw<Array<{ waiting: boolean }>>`
            SELECT EXISTS(SELECT 1 FROM pg_stat_activity
              WHERE ${backend.pid}::integer = ANY(pg_blocking_pids(pid))) AS waiting`;
          observed = observation?.waiting === true || removeObject.mock.calls.length > 0;
          if (!observed) await new Promise<void>((resolve) => setTimeout(resolve, 25));
        }
        expect(observed).toBe(true);
        await tx.knowledgeAsset.update({ where: { id: asset.id }, data: { status: "PROCESSING", archivedAt: null } });
      }, { timeout: 10_000 });
      await deletion?.catch(() => undefined);
      expect(removeObject).not.toHaveBeenCalled();
      await expect(deletion).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      await deletion?.catch(() => undefined);
      removeObject.mockRestore();
      await prisma.knowledgeIndexCleanup.deleteMany({ where: { ownerId: owner.id } });
      await prisma.knowledgeAsset.deleteMany({ where: { id: asset.id } });
      await prisma.owner.delete({ where: { id: owner.id } });
    }
  });

  it("commits permanent deletion and the source cleanup before calling object storage", async () => {
    const owner = await prisma.owner.create({ data: { displayName: "Synthetic permanent deletion workspace" } });
    const source = { bucket: "synthetic-test", objectKey: "synthetic/deletion-response-lost.pdf" };
    const asset = await prisma.knowledgeAsset.create({ data: {
      ownerId: owner.id, title: "Delete the archived source", kind: "PDF", status: "ARCHIVED", archivedAt: new Date(),
      sourceObjectBucket: source.bucket, sourceObjectKey: source.objectKey,
    } });
    let objectExists = true;
    const removeObject = vi.spyOn(S3Client.prototype, "send")
      .mockImplementationOnce(() => {
        objectExists = false;
        throw new Error("Synthetic response lost after deleting the object");
      })
      .mockRejectedValueOnce(Object.assign(new Error("Object is absent"), { $metadata: { httpStatusCode: 404 } }));
    try {
      await deleteKnowledgeAsset(owner.id, asset.id);
      expect(removeObject).not.toHaveBeenCalled();
      expect(objectExists).toBe(true);
      expect(await prisma.knowledgeAsset.findUnique({ where: { id: asset.id } })).toBeNull();
      expect(await prisma.knowledgeSourceCleanup.findFirst({ where: source })).toMatchObject({ ownerId: owner.id });

      await runKnowledgeSourceCleanupTick();
      expect(objectExists).toBe(false);
      expect(await prisma.knowledgeAsset.findUnique({ where: { id: asset.id } })).toBeNull();
      const retry = await prisma.knowledgeSourceCleanup.findFirstOrThrow({ where: source });
      expect(retry.leaseToken).toBeNull();
      await prisma.knowledgeSourceCleanup.update({ where: { id: retry.id }, data: { availableAt: new Date(0) } });
      await runKnowledgeSourceCleanupTick();
      expect(removeObject).toHaveBeenCalledTimes(2);
      expect(await prisma.knowledgeSourceCleanup.findFirst({ where: source })).toBeNull();
    } finally {
      removeObject.mockRestore();
      await prisma.knowledgeSourceCleanup.deleteMany({ where: { ownerId: owner.id } });
      await prisma.knowledgeIndexCleanup.deleteMany({ where: { ownerId: owner.id } });
      await prisma.knowledgeAsset.deleteMany({ where: { id: asset.id } });
      await prisma.owner.delete({ where: { id: owner.id } });
    }
  });
});
