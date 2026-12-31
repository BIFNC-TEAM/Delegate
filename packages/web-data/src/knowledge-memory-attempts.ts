import { randomUUID } from "node:crypto";
import { OpenVikingRequestError } from "@delegate/openviking";

import { lockKnowledgeAssetRows } from "./knowledge-ingestion-context";
import { hasCurrentKnowledgeBinding } from "./knowledge-scoped-index";
import { getKnowledgeMemoryDiagnostics } from "./knowledge-diagnostics";
import { buildKnowledgeClient } from "./knowledge-vector";
import { KnowledgeLibraryError } from "./knowledge-library";
import { prisma } from "./prisma";

let preferPending = true;
const memoryTimeout = "记忆关联执行超时。";

export async function getKnowledgeTaskDetails(ownerId: string | null | undefined, assetId: string) {
  if (!process.env.DATABASE_URL) return { indexes: [], memory: [], reconciling: false };
  const asset = await prisma.knowledgeAsset.findFirst({
    where: { id: assetId, ownerId: ownerId ?? "" },
    select: { processingVersion: true, archivedAt: true },
  });
  if (!asset) throw new KnowledgeLibraryError("找不到该知识文件。", 404);
  const scopes = await prisma.knowledgeIndexScope.findMany({
    where: {
      assetId,
      OR: [{ version: asset.processingVersion }, { memoryAttempts: { some: { failure: { not: null } } } }],
    },
    orderBy: [{ version: "desc" }, { scopeKey: "asc" }],
    include: { memoryAttempts: { orderBy: { attempt: "desc" } } },
  });
  const granted = await Promise.all(scopes.map(async (scope) =>
    !asset.archivedAt && scope.version === asset.processingVersion && await hasCurrentKnowledgeBinding(scope) ? scope.id : null,
  ));
  const active = new Set(granted);
  const ingestion = await prisma.knowledgeIngestionJob.findUnique({
    where: { assetId }, select: { status: true },
  });
  return {
    reconciling: ingestion?.status === "reconciling",
    indexes: scopes.filter((scope) => active.has(scope.id)).map(({ id, scopeKey, status, failure, providerTaskId }) => ({
      id, scopeKey, status, failure, providerTaskId,
    })),
    memory: scopes.flatMap((scope) => scope.memoryAttempts.filter((attempt) => active.has(scope.id) || attempt.failure).map((attempt) => ({
      id: attempt.id,
      scopeKey: scope.scopeKey,
      version: scope.version,
      current: active.has(scope.id),
      attempt: attempt.attempt,
      status: attempt.status,
      failure: attempt.failure,
      providerTaskId: attempt.providerTaskId,
      retrySafe: active.has(scope.id) && attempt.id === scope.memoryAttempts[0]?.id && attempt.retrySafe,
      diagnostic: attempt.detailedLogs ? attempt.diagnostic : null,
    }))),
  };
}

export async function retryKnowledgeMemory(
  ownerId: string | null | undefined,
  assetId: string,
  attemptId: string,
  reason?: string,
) {
  await prisma.$transaction(async (tx) => {
    const selected = await tx.knowledgeMemoryAttempt.findFirst({
      where: { id: attemptId, indexScope: { assetId, asset: { ownerId: ownerId ?? "", archivedAt: null } } },
      include: { indexScope: { include: { asset: true } } },
    });
    if (!selected) throw new KnowledgeLibraryError("找不到该记忆任务。", 404);
    const scope = selected.indexScope;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${scope.id}))`;
    const current = await tx.knowledgeIndexScope.findFirst({
      where: {
        id: scope.id, status: "succeeded",
        asset: { ownerId: ownerId ?? "", archivedAt: null, processingVersion: scope.version, checksum: scope.checksum },
      },
    });
    if (!current || !await hasCurrentKnowledgeBinding(current, tx)) {
      throw new KnowledgeLibraryError("资料版本或授权已失效。", 409);
    }

    const newest = await tx.knowledgeMemoryAttempt.findFirstOrThrow({
      where: { indexScopeId: scope.id }, orderBy: { attempt: "desc" },
    });
    if (newest.id !== selected.id) return;
    if (newest.status !== "failed" || !newest.retrySafe) {
      throw new KnowledgeLibraryError("原记忆任务仍待核对，暂时无法补跑。", 409);
    }
    await tx.knowledgeMemoryAttempt.create({
      data: {
        indexScopeId: scope.id,
        attempt: newest.attempt + 1,
        dispatchId: randomUUID(),
        reason: reason?.trim() || "Delegate workspace knowledge asset ingestion",
        detailedLogs: (await getKnowledgeMemoryDiagnostics(scope.asset.ownerId, tx)).enabled,
      },
    });
  });
  return getKnowledgeTaskDetails(ownerId, assetId);
}

export async function runKnowledgeMemoryTick(): Promise<void> {
  const now = new Date();
  const available = {
    availableAt: { lte: now },
    OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
  };
  // Share the worker between new dispatches and due verification work. Within
  // each queue the oldest due time wins, even under continuous arrivals.
  const next = (pending: boolean) => prisma.knowledgeMemoryAttempt.findFirst({
    where: { ...available, status: pending ? "pending" : { in: ["dispatching", "checking", "needs_verification"] } },
    orderBy: [{ availableAt: "asc" }, { id: "asc" }],
    include: { indexScope: { include: { asset: true } } },
  });
  const pendingFirst = preferPending;
  const attempt = await next(pendingFirst) ?? await next(!pendingFirst);
  if (!attempt) return;
  preferPending = attempt.status !== "pending";

  // A pending row left leased by an older worker may already have issued a
  // POST. Only a pristine row can authorize its first submission.
  // Only rows created after the migration can be pristine pending rows.
  // Legacy pending rows are converted to needs_verification by migration.
  const fresh = attempt.status === "pending" && !attempt.providerTaskId;
  const leaseToken = randomUUID();
  const claimed = await prisma.knowledgeMemoryAttempt.updateMany({
    where: {
      ...available, id: attempt.id, dispatchId: attempt.dispatchId, status: attempt.status,
      providerTaskId: attempt.providerTaskId, leaseToken: attempt.leaseToken, updatedAt: attempt.updatedAt,
    },
    data: { status: fresh ? "dispatching" : attempt.status, leaseToken, leaseExpiresAt: new Date(now.getTime() + 60_000) },
  });
  if (!claimed.count) return;

  const owned = { id: attempt.id, dispatchId: attempt.dispatchId, leaseToken };
  const scope = attempt.indexScope;
  const current = {
    ...owned, providerTaskId: attempt.providerTaskId,
    indexScope: {
      id: scope.id, status: "succeeded", bindingKey: scope.bindingKey, scopeKey: scope.scopeKey,
      dispatchId: scope.dispatchId, targetUri: scope.targetUri, providerTaskId: scope.providerTaskId,
      asset: { ownerId: scope.asset.ownerId, processingVersion: scope.version, checksum: scope.checksum, archivedAt: null },
    },
  };
  const save = (data: import("@prisma/client").Prisma.KnowledgeMemoryAttemptUpdateManyMutationInput) =>
    prisma.$transaction(async tx => {
      await lockKnowledgeAssetRows(tx, scope.asset.ownerId, [scope.assetId]);
      const bound = await hasCurrentKnowledgeBinding(scope, tx);
      const updated = bound && await tx.knowledgeMemoryAttempt.updateMany({
        where: { ...current, leaseExpiresAt: { gt: new Date() } },
        data,
      });
      if (updated && updated.count) return true;
      await tx.knowledgeMemoryAttempt.updateMany({
        where: { ...owned, leaseExpiresAt: { gt: new Date() } }, data: { status: "obsolete" },
      });
      return false;
    });
  let uncertain = true;
  try {
    if (scope.asset.archivedAt || scope.asset.processingVersion !== scope.version ||
        scope.asset.checksum !== scope.checksum || !await hasCurrentKnowledgeBinding(scope)) {
      await prisma.knowledgeMemoryAttempt.updateMany({ where: owned, data: { status: "obsolete" } });
      return;
    }
    const client = buildKnowledgeClient(scope.asset.ownerId, { scoped: true, timeoutMs: 10_000 });
    let receipt;
    try {
      receipt = await client.getKnowledgeMemory(attempt.dispatchId);
    } catch (error) {
      if (!fresh || !(error instanceof OpenVikingRequestError) || error.status !== 404) throw error;
      // Persist the intent before crossing the network. From this point a
      // crash, timeout or 404 is ambiguous and may only trigger a GET.
      if (!await save({ status: "checking" })) return;
      receipt = await client.submitKnowledgeMemory({
        dispatchId: attempt.dispatchId,
        indexDispatchId: scope.dispatchId,
        reason: attempt.reason,
        detailedLogs: attempt.detailedLogs,
      });
    }
    if (receipt.target_uri !== scope.targetUri || (attempt.providerTaskId && receipt.task_id !== attempt.providerTaskId)) {
      throw new Error("Mismatched memory receipt");
    }
    const failed = receipt.status === "cancelled" || receipt.status === "failed";
    const terminal = receipt.status === "completed" || failed;
    const verified = receipt.status === "completed" && receipt.association_verified;
    const retrySafe = failed && !receipt.association_verified && receipt.retry_safe;
    const timedOut = receipt.timed_out || attempt.failure === memoryTimeout;
    uncertain = terminal || timedOut;
    await save({
      status: verified ? "succeeded" : retrySafe ? "failed" : uncertain ? "needs_verification" : "checking",
      providerTaskId: receipt.task_id,
      archiveUri: receipt.archive_uri,
      retrySafe,
      ...(attempt.detailedLogs && receipt.diagnostic ? { diagnostic: receipt.diagnostic } : {}),
      failure: timedOut ? memoryTimeout
        : retrySafe ? "记忆关联失败，原执行已结束。"
          : terminal && !verified ? "记忆任务已结束，关联结果待核对。" : null,
    });
  } catch {
    await save({ status: "needs_verification", failure: attempt.failure ?? "暂时无法核对原记忆任务，后台将继续查询。" });
  } finally {
    const age = Date.now() - attempt.createdAt.getTime();
    const delay = age < 30_000 ? 5_000 : age < 120_000 ? 15_000 : uncertain ? 300_000 : 60_000;
    await prisma.knowledgeMemoryAttempt.updateMany({
      where: owned,
      data: { leaseToken: null, leaseExpiresAt: null, availableAt: new Date(Date.now() + delay) },
    });
  }
}
