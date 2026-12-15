import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";

import { hasCurrentKnowledgeBinding } from "./knowledge-scoped-index";
import { buildKnowledgeClient } from "./knowledge-vector";
import { prisma } from "./prisma";

const terminal = ["completed", "failed", "cancelled"];

export async function queueKnowledgeIndexCleanup(
  tx: Prisma.TransactionClient,
  input: { ownerId: string; assetId: string; scopeKeys?: string[]; legacyUris?: string[] },
) {
  const scopes = await tx.knowledgeIndexScope.findMany({
    where: {
      assetId: input.assetId,
      ...(input.scopeKeys ? { scopeKey: { in: input.scopeKeys } } : {}),
    },
  });
  const job = input.legacyUris?.length ? await tx.knowledgeIngestionJob.findUnique({
    where: { assetId: input.assetId }, select: { checkpoint: true },
  }) : null;
  const checkpoints = job?.checkpoint as Record<string, string> | undefined;
  await tx.knowledgeIndexCleanup.createMany({
    data: [
      ...scopes.map(({ targetUri, dispatchId, status, providerTaskId }) => ({
        ownerId: input.ownerId,
        targetUri,
        dispatchId: status === "checking" ? dispatchId
          : status === "legacy_checking" && providerTaskId ? `legacy:${providerTaskId}` : null,
      })),
      ...(input.legacyUris ?? []).filter((uri) => !scopes.some((scope) => scope.targetUri === uri))
        .filter((uri) => !checkpoints?.[`index:${uri}:submitted`] || checkpoints[`index:${uri}`])
        .map((targetUri) => {
          const task = checkpoints?.[`index:${targetUri}`];
          return { ownerId: input.ownerId, targetUri, dispatchId: task ? `legacy:${task}` : null };
        }),
    ],
    skipDuplicates: true,
  });
}

export async function runKnowledgeIndexCleanupTick(): Promise<void> {
  const now = new Date();
  const available = {
    availableAt: { lte: now },
    OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
  };
  const candidate = await prisma.knowledgeIndexCleanup.findFirst({
    where: available, orderBy: { availableAt: "asc" },
  });
  if (!candidate) return;
  const leaseToken = randomUUID();
  const claimed = await prisma.knowledgeIndexCleanup.updateMany({
    where: { id: candidate.id, ...available },
    data: { leaseToken, leaseExpiresAt: new Date(now.getTime() + 60_000) },
  });
  if (!claimed.count) return;

  const owned = { id: candidate.id, leaseToken };
  try {
    const scopes = await prisma.knowledgeIndexScope.findMany({
      where: { targetUri: candidate.targetUri, asset: { ownerId: candidate.ownerId, archivedAt: null } },
      include: { asset: { select: { processingVersion: true, checksum: true } } },
    });
    for (const scope of scopes) {
      if (scope.version === scope.asset.processingVersion && scope.checksum === scope.asset.checksum
        && await hasCurrentKnowledgeBinding(scope)) {
        await prisma.knowledgeIndexCleanup.deleteMany({ where: owned });
        return;
      }
    }
    const client = buildKnowledgeClient(candidate.ownerId, { scoped: true, timeoutMs: 10_000 });
    if (candidate.dispatchId) {
      if (candidate.dispatchId.startsWith("legacy:")) {
        const task = await client.getTask(candidate.dispatchId.slice("legacy:".length));
        if (!terminal.includes(task.status)) return;
      } else {
        const task = await client.getKnowledgeIndex(candidate.dispatchId);
        if (task.target_uri !== candidate.targetUri || !terminal.includes(task.status)) return;
      }
    }
    await client.remove(candidate.targetUri, true);
    await prisma.knowledgeIndexCleanup.deleteMany({ where: owned });
  } catch {
    // The DB access fence is already in effect. Retry physical cleanup separately.
  } finally {
    await prisma.knowledgeIndexCleanup.updateMany({
      where: owned,
      data: { leaseToken: null, leaseExpiresAt: null, availableAt: new Date(Date.now() + 30_000) },
    });
  }
}
