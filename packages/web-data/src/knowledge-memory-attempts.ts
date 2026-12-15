import { randomUUID } from "node:crypto";
import { OpenVikingRequestError } from "@delegate/openviking";

import { hasCurrentKnowledgeBinding } from "./knowledge-scoped-index";
import { getKnowledgeMemoryDiagnostics } from "./knowledge-diagnostics";
import { buildKnowledgeClient } from "./knowledge-vector";
import { KnowledgeLibraryError } from "./knowledge-library";
import { prisma } from "./prisma";

const pollingStates = ["pending", "checking", "needs_verification"];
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
    status: { in: pollingStates },
    availableAt: { lte: now },
    OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
  };
  const attempt = await prisma.knowledgeMemoryAttempt.findFirst({
    where: available,
    orderBy: { availableAt: "asc" },
    include: { indexScope: { include: { asset: true } } },
  });
  if (!attempt) return;

  const leaseToken = randomUUID();
  const claimed = await prisma.knowledgeMemoryAttempt.updateMany({
    where: { id: attempt.id, ...available },
    data: { leaseToken, leaseExpiresAt: new Date(now.getTime() + 60_000) },
  });
  if (!claimed.count) return;

  const owned = { id: attempt.id, leaseToken };
  const scope = attempt.indexScope;
  const currentAttempt = {
    ...owned,
    indexScope: { asset: { processingVersion: scope.version, checksum: scope.checksum, archivedAt: null } },
  };
  try {
    if (
      scope.asset.archivedAt || scope.asset.processingVersion !== scope.version
      || scope.asset.checksum !== scope.checksum || !await hasCurrentKnowledgeBinding(scope)
    ) {
      await prisma.knowledgeMemoryAttempt.updateMany({ where: owned, data: { status: "obsolete" } });
      return;
    }

    const client = buildKnowledgeClient(scope.asset.ownerId, { scoped: true, timeoutMs: 10_000 });
    let receipt;
    try {
      receipt = await client.getKnowledgeMemory(attempt.dispatchId);
    } catch (error) {
      if (!(error instanceof OpenVikingRequestError) || error.status !== 404) throw error;
      receipt = await client.submitKnowledgeMemory({
        dispatchId: attempt.dispatchId,
        indexDispatchId: scope.dispatchId,
        reason: attempt.reason,
        detailedLogs: attempt.detailedLogs,
      });
    }
    if (receipt.target_uri !== scope.targetUri) return;
    const terminal = ["completed", "cancelled", "failed"].includes(receipt.status);
    const retrySafe = terminal && receipt.retry_safe;
    const timedOut = receipt.timed_out || attempt.failure === memoryTimeout;
    await prisma.knowledgeMemoryAttempt.updateMany({
      where: currentAttempt,
      data: {
        status: receipt.association_verified ? "succeeded" : retrySafe ? "failed"
          : terminal || timedOut ? "needs_verification" : "checking",
        providerTaskId: receipt.task_id,
        archiveUri: receipt.archive_uri,
        retrySafe,
        ...(attempt.detailedLogs && receipt.diagnostic ? { diagnostic: receipt.diagnostic } : {}),
        failure: timedOut ? memoryTimeout
          : retrySafe ? "记忆关联失败，原执行已结束。"
            : terminal && !receipt.association_verified ? "记忆任务已结束，关联结果待核对。" : null,
      },
    });
  } catch {
    await prisma.knowledgeMemoryAttempt.updateMany({
      where: currentAttempt,
      data: { status: "needs_verification", failure: attempt.failure ?? "暂时无法核对原记忆任务，后台将继续查询。" },
    });
  } finally {
    await prisma.knowledgeMemoryAttempt.updateMany({
      where: owned,
      data: { leaseToken: null, leaseExpiresAt: null, availableAt: new Date(Date.now() + 5_000) },
    });
  }
}
