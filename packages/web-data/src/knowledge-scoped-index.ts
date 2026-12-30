import { createHash, randomUUID } from "node:crypto";
import { OpenVikingClient, OpenVikingRequestError } from "@delegate/openviking";
import type { KnowledgeIndexScope, Prisma } from "@prisma/client";

import { knowledgeIngestionContext, KnowledgeProcessingPending, lockKnowledgeAssetRows } from "./knowledge-ingestion-context";
import { getKnowledgeMemoryDiagnostics } from "./knowledge-diagnostics";
import { prisma } from "./prisma";

export type KnowledgeIndexTarget = {
  scopeKey: string;
  bindingKey: string;
  targetUri: string;
  legacy?: { targetUri: string; providerTaskId: string | null };
};

export function knowledgeBindingKey(id: string, updatedAt: Date) {
  return `${id}:${updatedAt.getTime()}`;
}

export async function hasCurrentKnowledgeBinding(
  scope: Pick<KnowledgeIndexScope, "assetId" | "scopeKey" | "bindingKey">,
  tx: Prisma.TransactionClient = prisma,
) {
  if (scope.scopeKey === "workspace") return true;
  const binding = await tx.knowledgeAssetRepresentative.findFirst({
    where: {
      assetId: scope.assetId, representativeId: scope.scopeKey.slice("representative:".length),
      enabled: true, reviewStatus: "APPROVED",
    },
    select: { id: true, updatedAt: true },
  });
  return binding !== null && knowledgeBindingKey(binding.id, binding.updatedAt) === scope.bindingKey;
}

type ScopedIndexInput = {
  ownerId: string;
  assetId: string;
  version: number;
  checksum: string;
  filename: string;
  content: string;
  targets: KnowledgeIndexTarget[];
  client: OpenVikingClient;
};

const INDEX_POLL_MESSAGE = "正在核对当前版本的检索索引。";
const MEMORY_REASON = "Delegate workspace knowledge asset ingestion";

export async function reconcileKnowledgeIndexScopes(input: ScopedIndexInput): Promise<string> {
  const contentHash = createHash("sha256").update(input.content).digest("hex");
  const coordinates = { assetId: input.assetId, version: input.version };
  const legacyGrants = input.targets.filter((target) => target.legacy && target.bindingKey);
  const earlierGrants = legacyGrants.length ? await prisma.knowledgeIndexScope.findMany({
    where: {
      ...coordinates,
      checksum: input.checksum,
      OR: legacyGrants.map(({ scopeKey, bindingKey }) => ({ scopeKey, bindingKey: { not: bindingKey } })),
    },
    select: { scopeKey: true },
  }) : [];
  const renewedScopeKeys = new Set(earlierGrants.map(({ scopeKey }) => scopeKey));
  const targets = input.targets.map((target) => renewedScopeKeys.has(target.scopeKey)
    ? { ...target, legacy: undefined }
    : target);

  // A prior grant cannot supply receipts for this binding generation. Repair an
  // unsubmitted legacy placeholder if recovery already created one for it.
  for (const { scopeKey, bindingKey, targetUri } of targets) {
    if (!renewedScopeKeys.has(scopeKey)) continue;
    await prisma.knowledgeIndexScope.updateMany({
      where: {
        ...coordinates, scopeKey, bindingKey, checksum: input.checksum, contentHash,
        status: "legacy_checking", providerTaskId: null, targetUri: { not: targetUri },
        OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: new Date() } }],
      },
      data: { status: "pending", targetUri, availableAt: new Date(), leaseToken: null, leaseExpiresAt: null },
    });
  }
  await prisma.knowledgeIndexScope.createMany({
    data: targets.map(({ scopeKey, bindingKey, targetUri, legacy }) => ({
      ...coordinates, scopeKey, bindingKey, checksum: input.checksum, contentHash, dispatchId: randomUUID(),
      targetUri: legacy?.targetUri ?? targetUri,
      ...(legacy ? { status: "legacy_checking", providerTaskId: legacy.providerTaskId } : {}),
    })),
    skipDuplicates: true,
  });

  const deadline = Date.now() + 300_000;
  let checkOnly = false;
  while (true) {
    const scopes = await prisma.knowledgeIndexScope.findMany({
      where: {
        ...coordinates,
        OR: targets.map(({ scopeKey, bindingKey }) => ({ scopeKey, bindingKey })),
      },
    });
    if (scopes.length !== targets.length || scopes.some((scope) =>
      scope.checksum !== input.checksum || scope.contentHash !== contentHash
    )) {
      throw new KnowledgeProcessingPending("资料版本或授权范围已变化，等待重新核对。");
    }

    const pending = scopes.filter((scope) => scope.status !== "succeeded" && scope.status !== "failed");
    if (!pending.length) {
      const failed = scopes.find((scope) => scope.status === "failed");
      if (failed) throw new Error(failed.failure ?? "检索索引失败，请检查文件详情。");
      return scopes.find((scope) => scope.scopeKey === "workspace")!.targetUri;
    }
    if (checkOnly) throw new KnowledgeProcessingPending(INDEX_POLL_MESSAGE);
    await Promise.all(pending.map((scope) => reconcileScope(input, scope)));

    // Re-read durable, fenced receipts in this tick, even on the last poll.
    // Do not dispatch twice or wait another polling interval after success.
    checkOnly = Boolean(knowledgeIngestionContext.getStore()) || Date.now() >= deadline;
    if (!checkOnly) await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
  }
}

async function reconcileScope(input: ScopedIndexInput, scope: KnowledgeIndexScope): Promise<void> {
  if (!["pending", "checking", "legacy_checking"].includes(scope.status)) return;
  const leaseToken = randomUUID();
  const now = new Date();
  const acquired = await prisma.knowledgeIndexScope.updateMany({
    where: {
      id: scope.id,
      dispatchId: scope.dispatchId,
      status: scope.status, providerTaskId: scope.providerTaskId,
      availableAt: { lte: now },
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
      asset: { processingVersion: scope.version, checksum: scope.checksum, archivedAt: null },
    },
    data: {
      leaseToken,
      leaseExpiresAt: new Date(now.getTime() + 60_000),
    },
  });
  if (!acquired.count) return;
  const owned = { id: scope.id, leaseToken, dispatchId: scope.dispatchId };

  try {
    if (!await hasCurrentKnowledgeBinding(scope)) {
      await prisma.knowledgeIndexScope.updateMany({ where: owned, data: { status: "obsolete" } });
      return;
    }
    const legacy = scope.status === "legacy_checking";
    if (legacy && !scope.providerTaskId) return;
    const receipt = legacy
      ? await input.client.verifyLegacyKnowledgeIndex({
        taskId: scope.providerTaskId!, targetUri: scope.targetUri, contentHash: scope.contentHash,
      })
      : await getOrSubmitIndex(input, scope, leaseToken);
    if (!receipt || receipt.target_uri !== scope.targetUri || receipt.content_sha256 !== scope.contentHash
      || (scope.providerTaskId && scope.providerTaskId !== receipt.task_id)) return;

    await prisma.$transaction(async tx => {
      await lockKnowledgeAssetRows(tx, input.ownerId, [scope.assetId]);
      if (!await hasCurrentKnowledgeBinding(scope, tx)) return;
      const current = {
        ...owned, leaseExpiresAt: { gt: new Date() }, providerTaskId: scope.providerTaskId,
        targetUri: scope.targetUri, contentHash: scope.contentHash, bindingKey: scope.bindingKey,
        asset: { ownerId: input.ownerId, processingVersion: scope.version, checksum: scope.checksum, archivedAt: null },
      };
      if (receipt.index_verified && receipt.status === "completed") {
        const completed = await tx.knowledgeIndexScope.updateMany({
          where: current,
          data: { status: "succeeded", providerTaskId: receipt.task_id, failure: null },
        });
        if (!completed.count || legacy) return;
        await tx.knowledgeMemoryAttempt.createMany({
          data: [{
            indexScopeId: scope.id, attempt: 1, dispatchId: randomUUID(), reason: MEMORY_REASON,
            detailedLogs: (await getKnowledgeMemoryDiagnostics(input.ownerId, tx)).enabled,
          }],
          skipDuplicates: true,
        });
      } else if (receipt.status === "failed" || receipt.status === "cancelled") {
        await tx.knowledgeIndexScope.updateMany({
          where: current,
          data: legacy
            ? { status: "pending", retryOfTaskId: receipt.task_id, providerTaskId: null }
            : { status: "failed", providerTaskId: receipt.task_id, failure: "Provider 已结束该范围的索引任务。" },
        });
      } else {
        await tx.knowledgeIndexScope.updateMany({
          where: current,
          data: { status: legacy ? "legacy_checking" : "checking", providerTaskId: receipt.task_id },
        });
      }
    });
  } catch {
    // A timeout or dropped response does not establish whether the provider
    // accepted the request. The next pass uses the same dispatch ID.
  } finally {
    await prisma.knowledgeIndexScope.updateMany({
      where: owned,
      data: { leaseToken: null, leaseExpiresAt: null, availableAt: new Date(Date.now() + 250) },
    });
  }
}

async function getOrSubmitIndex(input: ScopedIndexInput, scope: KnowledgeIndexScope, leaseToken: string) {
  try {
    return await input.client.getKnowledgeIndex(scope.dispatchId);
  } catch (error) {
    if (!(error instanceof OpenVikingRequestError) || error.status !== 404) throw error;
  }
  // Once the provider may have accepted an index, only query that dispatch.
  if (scope.status !== "pending" || scope.providerTaskId) return;
  const upload = await input.client.tempUpload({
    filename: input.filename, content: input.content, uploadMode: "shared",
  });
  if (!upload.temp_file_id) throw new Error("OpenViking did not return a shared upload ID.");
  const declared = await prisma.$transaction(async tx => {
    await lockKnowledgeAssetRows(tx, input.ownerId, [scope.assetId]);
    if (!await hasCurrentKnowledgeBinding(scope, tx)) return false;
    const result = await tx.knowledgeIndexScope.updateMany({
      where: {
        id: scope.id, dispatchId: scope.dispatchId, targetUri: scope.targetUri,
        providerTaskId: null, status: "pending", leaseToken, leaseExpiresAt: { gt: new Date() },
        asset: { ownerId: input.ownerId, processingVersion: scope.version, checksum: scope.checksum, archivedAt: null },
      },
      data: { status: "checking" },
    });
    return result.count === 1;
  });
  if (!declared) return;
  return input.client.submitKnowledgeIndex({
    dispatchId: scope.dispatchId,
    tempFileId: upload.temp_file_id,
    targetUri: scope.targetUri,
    contentHash: scope.contentHash,
    ...(scope.retryOfTaskId ? { retryOfTaskId: scope.retryOfTaskId } : {}),
  });
}
