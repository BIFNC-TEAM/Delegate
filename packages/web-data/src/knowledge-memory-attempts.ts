import { randomUUID } from "node:crypto";
import { OpenVikingRequestError } from "@delegate/openviking";

import { hasCurrentKnowledgeBinding } from "./knowledge-scoped-index";
import { buildKnowledgeClient } from "./knowledge-vector";
import { prisma } from "./prisma";

const pollingStates = ["pending", "checking", "needs_verification"];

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
      });
    }
    if (receipt.target_uri !== scope.targetUri) return;
    const terminal = ["completed", "cancelled", "failed"].includes(receipt.status);
    await prisma.knowledgeMemoryAttempt.updateMany({
      where: {
        ...owned,
        indexScope: { asset: { processingVersion: scope.version, checksum: scope.checksum, archivedAt: null } },
      },
      data: {
        status: receipt.association_verified ? "succeeded" : terminal ? "needs_verification" : "checking",
        providerTaskId: receipt.task_id,
        archiveUri: receipt.archive_uri,
        failure: terminal && !receipt.association_verified ? "记忆任务已结束，关联结果待核对。" : null,
      },
    });
  } catch {
    await prisma.knowledgeMemoryAttempt.updateMany({
      where: owned,
      data: { status: "needs_verification", failure: "暂时无法核对原记忆任务，后台将继续查询。" },
    });
  } finally {
    await prisma.knowledgeMemoryAttempt.updateMany({
      where: owned,
      data: { leaseToken: null, leaseExpiresAt: null, availableAt: new Date(Date.now() + 5_000) },
    });
  }
}
