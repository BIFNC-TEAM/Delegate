import { readKnowledgeSource, deleteKnowledgeSource } from "./knowledge-storage";
import { randomUUID } from "node:crypto";
import { prisma } from "./prisma";
import { currentWorkbenchFileRetry, getKnowledgeAsset, listWorkbenchKnowledgeFiles, processKnowledgeAsset, extractKnowledgeFile, replaceKnowledgeAssetSource, KnowledgeLibraryError, type KnowledgeAssetSourceReplacementInput } from "./knowledge-library";
import type { Prisma } from "@prisma/client";
import { knowledgeIngestionContext, KnowledgeProcessingPending, KNOWLEDGE_INGESTION_FOREGROUND_ATTEMPTS, lockKnowledgeAssetRows, type IngestionCheckpoint } from "./knowledge-ingestion-context";
import { hasCurrentKnowledgeBinding } from "./knowledge-scoped-index";

/** Persist before acknowledging the upload; the runner owns all expensive processing. */
export async function enqueueKnowledgeIngestion(ownerId: string | null | undefined, assetId: string, replacement?: KnowledgeAssetSourceReplacementInput) {
  if (!process.env.DATABASE_URL) {
    if (replacement) {
      const source = await readKnowledgeSource({ bucket: replacement.sourceObjectBucket, objectKey: replacement.sourceObjectKey });
      await extractKnowledgeFile({ bytes: source.bytes, fileName: replacement.originalFileName, mimeType: replacement.mimeType });
      await replaceKnowledgeAssetSource(ownerId, assetId, replacement);
    }
    return processKnowledgeAsset(ownerId, assetId);
  }
  const asset = await getKnowledgeAsset(ownerId, assetId);
  const record = await prisma.knowledgeAsset.findUniqueOrThrow({ where: { id: assetId }, select: { ownerId: true } });
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${assetId}))`;
    const existing = await tx.knowledgeIngestionJob.findUnique({ where: { assetId } });
    if (existing && ["pending", "running", "reconciling"].includes(existing.status)) {
      if (!replacement) return;
      if (existing.status !== "reconciling" && existing.attempts < KNOWLEDGE_INGESTION_FOREGROUND_ATTEMPTS) {
        throw new KnowledgeLibraryError("该文件仍在处理中，请完成后再替换。", 409);
      }
    }
    await queueIngestion(tx, record.ownerId, assetId, replacement);
  });
  return replacement ? { ...asset, status: "processing" as const, processingError: null } : asset;
}

async function queueIngestion(tx: Prisma.TransactionClient, ownerId: string, assetId: string, replacement?: KnowledgeAssetSourceReplacementInput) {
  const checkpoint = replacement ? { replacement: JSON.stringify(replacement) } : {};
  await tx.knowledgeIngestionJob.upsert({
    where: { assetId },
    create: { assetId, ownerId, checkpoint },
    update: { status: "pending", checkpoint, availableAt: new Date(), attempts: 0, error: null, leaseToken: null, leaseExpiresAt: null },
  });
}

type WorkbenchRetry = "retry_index" | "reprocess";

export async function retryWorkbenchKnowledgeFile(ownerId: string, assetId: string, action: WorkbenchRetry) {
  if (!process.env.DATABASE_URL) {
    const file = (await listWorkbenchKnowledgeFiles(ownerId)).find(row => row.id === assetId);
    if (!file || file.retryAction !== action) throw retryConflict();
    return processKnowledgeAsset(ownerId, assetId);
  }
  return recoverKnowledgeFile(ownerId, assetId, action);
}

function retryConflict() {
  return new KnowledgeLibraryError("文件状态已变化，请刷新后核对可用的重试方式。", 409);
}

export async function enqueueKnowledgeIndexRecovery(ownerId: string | null | undefined, assetId: string) {
  const visible = await getKnowledgeAsset(ownerId, assetId);
  if (!process.env.DATABASE_URL) return visible;
  return recoverKnowledgeFile(ownerId, assetId);
}

async function recoverKnowledgeFile(ownerId: string | null | undefined, assetId: string, workbenchAction?: WorkbenchRetry) {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${assetId}))`;
    if (workbenchAction) await lockKnowledgeAssetRows(tx, ownerId ?? "", [assetId]);
    const asset = await tx.knowledgeAsset.findFirst({
      where: { id: assetId, ownerId: ownerId ?? "", archivedAt: null },
    });
    if (!asset) throw new KnowledgeLibraryError("找不到可恢复的知识文件。", 404);
    if (workbenchAction) {
      if (await currentWorkbenchFileRetry(tx, asset) !== workbenchAction) throw retryConflict();
      if (workbenchAction === "reprocess") {
        await tx.knowledgeAsset.update({
          where: { id: assetId, ownerId: asset.ownerId },
          data: { status: "PROCESSING", processingError: null,
            processingLogs: { create: { stage: "queued", message: "知识已加入后台重新处理队列。" } } },
        });
        await queueIngestion(tx, asset.ownerId, asset.id);
        return;
      }
    }
    const job = await tx.knowledgeIngestionJob.findUnique({ where: { assetId } });
    if (job && ["pending", "running", "reconciling"].includes(job.status)) return;
    if (asset.status !== "FAILED" && job?.status !== "failed") return;

    const failed = await tx.knowledgeIndexScope.findMany({
      where: { assetId, version: asset.processingVersion, checksum: asset.checksum ?? "", status: "failed" },
    });
    for (const scope of failed) {
      if (!scope.providerTaskId || !await hasCurrentKnowledgeBinding(scope, tx)) continue;
      await tx.knowledgeProcessingLog.create({
        data: {
          assetId, stage: "index_retry", message: "已确认原索引任务结束，等待重试该范围。",
          metadata: { providerTaskId: scope.providerTaskId, targetUri: scope.targetUri },
        },
      });
      await tx.knowledgeIndexScope.update({
        where: { id: scope.id },
        data: {
          dispatchId: randomUUID(), retryOfTaskId: scope.providerTaskId, providerTaskId: null,
          status: "pending", availableAt: new Date(), leaseToken: null, leaseExpiresAt: null,
        },
      });
    }

    const checkpoint = {
      ...((job?.checkpoint ?? {}) as IngestionCheckpoint),
      indexRecovery: "yes",
      ...(asset.extractedText ? { extracted: "yes" } : {}),
    };
    const next = {
      status: "reconciling", checkpoint, availableAt: new Date(), error: null,
      attempts: KNOWLEDGE_INGESTION_FOREGROUND_ATTEMPTS, leaseToken: null, leaseExpiresAt: null,
    };
    await tx.knowledgeIngestionJob.upsert({
      where: { assetId },
      create: { assetId, ownerId: asset.ownerId, ...next },
      update: next,
    });
  });
  return getKnowledgeIngestionProgress(ownerId, assetId);
}

let nextRecoveryScan = 0;

export async function runKnowledgeIngestionTick(assetId?: string): Promise<boolean> {
  if (assetId || Date.now() >= nextRecoveryScan) {
    await recoverMissingJobs(assetId);
    if (!assetId) nextRecoveryScan = Date.now() + 30_000;
  }
  return advanceKnowledgeIngestion("running", assetId);
}

async function recoverMissingJobs(assetId?: string) {
  // Recover the narrow crash window between saving an upload and enqueuing it.
  await prisma.$executeRaw`
    INSERT INTO "KnowledgeIngestionJob" ("assetId", "ownerId", "status", "availableAt", "updatedAt")
    SELECT a.id, a."ownerId", 'pending', NOW(), NOW() FROM "KnowledgeAsset" a
    WHERE (${assetId ?? null}::text IS NULL OR a.id = ${assetId ?? null}) AND a.status = 'PROCESSING' AND a."updatedAt" < NOW() - INTERVAL '1 minute'
      AND NOT EXISTS (SELECT 1 FROM "KnowledgeIngestionJob" j WHERE j."assetId" = a.id)
    ON CONFLICT ("assetId") DO NOTHING`;
}

export async function runKnowledgeIndexReconciliationTick(assetId?: string): Promise<void> {
  await advanceKnowledgeIngestion("reconciling", assetId);
}

function indexPollDelay(attempt: number, reconciling: boolean) {
  if (reconciling) return 30_000;
  const delay = attempt <= 4 ? 300 : attempt <= 8 ? 750 : attempt <= 12 ? 2_000 : 9_000;
  return delay + Math.floor(Math.random() * delay / 10);
}

async function advanceKnowledgeIngestion(lane: "running" | "reconciling", assetId?: string) {
  const token = randomUUID();
  const now = new Date();
  // An idle queue costs one indexed read without an advisory lock or a
  // transaction. The claim below still arbitrates competing runner replicas.
  const available = {
    ...(assetId ? { assetId } : {}),
    status: { in: lane === "running" ? ["pending", "running"] : ["reconciling"] },
    availableAt: { lte: now },
    OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
  };
  if (!await prisma.knowledgeIngestionJob.findFirst({ where: available, select: { assetId: true } })) return false;
  const job = await prisma.$transaction(async (tx) => {
    // Index reconciliation owns a different slot across runner replicas.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lane === "running" ? 72819411 : 72819412}::bigint)`;
    if (await tx.knowledgeIngestionJob.count({ where: { status: lane, leaseExpiresAt: { gt: now } } })) return null;
    const next = await tx.knowledgeIngestionJob.findFirst({
      where: available,
      orderBy: [{ availableAt: "asc" }, { assetId: "asc" }],
    });
    if (!next) return null;
    const claimed = await tx.knowledgeIngestionJob.updateMany({
      where: {
        assetId: next.assetId, status: next.status, attempts: next.attempts,
        availableAt: next.availableAt, leaseToken: next.leaseToken,
      },
      data: { status: lane, leaseToken: token, leaseExpiresAt: new Date(Date.now() + 600_000), attempts: { increment: 1 } },
    });
    if (!claimed.count) return null;
    return tx.knowledgeIngestionJob.findUniqueOrThrow({ where: { assetId: next.assetId } });
  });
  if (!job) return false;
  const owned = { assetId: job.assetId, leaseToken: token, status: lane };
  const heartbeat = setInterval(() => {
    void prisma.knowledgeIngestionJob.updateMany({ where: owned, data: { leaseExpiresAt: new Date(Date.now() + 600_000) } }).catch(() => undefined);
  }, 30_000);
  const checkpoint = (job.checkpoint ?? {}) as IngestionCheckpoint;
  try {
    await knowledgeIngestionContext.run({ checkpoint, save: async (key, value) => {
      checkpoint[key] = value;
      const saved = await prisma.knowledgeIngestionJob.updateMany({ where: owned, data: { checkpoint } });
      if (!saved.count) throw new KnowledgeProcessingPending("处理任务已交接，等待继续。");
    } }, async () => {
      if (checkpoint.indexRecovery !== "yes" && checkpoint.replacement && !checkpoint.replacementApplied) {
        const replacement = JSON.parse(checkpoint.replacement) as KnowledgeAssetSourceReplacementInput;
        const source = await readKnowledgeSource({ bucket: replacement.sourceObjectBucket, objectKey: replacement.sourceObjectKey });
        // Old source and index stay usable until the candidate has passed extraction and size checks.
        const extracted = await extractKnowledgeFile({ bytes: source.bytes, fileName: replacement.originalFileName, mimeType: replacement.mimeType });
        await replaceKnowledgeAssetSource(job.ownerId, job.assetId, replacement, {
          leaseToken: token, checkpoint, extractedText: extracted.text,
        });
      }
      const result = await processKnowledgeAsset(job.ownerId, job.assetId);
      await prisma.knowledgeIngestionJob.updateMany({ where: owned, data: {
        status: result.status === "ready" ? "completed" : "failed", error: result.processingError,
        leaseToken: null, leaseExpiresAt: null,
      } });
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "知识处理暂时中断。";
    // Polls resume the saved provider task; they do not resubmit the document.
    const mayWait = error instanceof KnowledgeProcessingPending;
    const reconciling = mayWait && (lane === "reconciling"
      || (checkpoint.extracted === "yes" && job.attempts >= KNOWLEDGE_INGESTION_FOREGROUND_ATTEMPTS));
    const pending = mayWait && (reconciling || job.attempts < KNOWLEDGE_INGESTION_FOREGROUND_ATTEMPTS);
    const settled = await prisma.$transaction(async (tx) => {
      if (!pending) await lockKnowledgeAssetRows(tx, job.ownerId, [job.assetId]);
      const updated = await tx.knowledgeIngestionJob.updateMany({ where: owned, data: {
        status: pending ? (reconciling ? "reconciling" : "pending") : "failed",
        availableAt: new Date(Date.now() + indexPollDelay(job.attempts, reconciling)),
        error: message, leaseToken: null, leaseExpiresAt: null,
      } });
      if (updated.count && !pending) await tx.knowledgeAsset.updateMany({
        where: { id: job.assetId, status: "PROCESSING" }, data: { status: "FAILED", processingError: message },
      });
      return updated.count > 0;
    });
    if (!settled) return true;
    if (!pending && checkpoint.replacement && !checkpoint.replacementApplied) {
      const candidate = JSON.parse(checkpoint.replacement) as KnowledgeAssetSourceReplacementInput;
      await deleteKnowledgeSource({ bucket: candidate.sourceObjectBucket, objectKey: candidate.sourceObjectKey }).catch(() => undefined);
    }
  } finally { clearInterval(heartbeat); }
  return true;
}

/** Upload progress may describe a rejected replacement while the original asset remains ready. */
export async function getKnowledgeIngestionProgress(ownerId: string | null | undefined, assetId: string) {
  const asset = await getKnowledgeAsset(ownerId, assetId);
  if (!process.env.DATABASE_URL) return asset;
  const job = await prisma.knowledgeIngestionJob.findUnique({ where: { assetId } });
  if (!job) return asset;
  if (["pending", "running", "reconciling"].includes(job.status)) return { ...asset, status: "processing" as const };
  if (job.status === "failed") return { ...asset, status: "failed" as const, processingError: job.error ?? asset.processingError };
  return asset;
}
