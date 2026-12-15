import { randomUUID } from "node:crypto";

import { deleteKnowledgeSource } from "./knowledge-storage";
import { prisma } from "./prisma";

export async function runKnowledgeSourceCleanupTick(): Promise<void> {
  const now = new Date();
  const available = {
    availableAt: { lte: now },
    OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lte: now } }],
  };
  const candidate = await prisma.knowledgeSourceCleanup.findFirst({
    where: available, orderBy: { availableAt: "asc" },
  });
  if (!candidate) return;

  const leaseToken = randomUUID();
  const claimed = await prisma.knowledgeSourceCleanup.updateMany({
    where: { id: candidate.id, ...available },
    data: { leaseToken, leaseExpiresAt: new Date(Date.now() + 60_000) },
  });
  if (!claimed.count) return;

  const owned = { id: candidate.id, leaseToken };
  try {
    const { bucket, objectKey } = candidate;
    const referenced = await prisma.knowledgeAsset.findFirst({
      where: { sourceObjectBucket: bucket, sourceObjectKey: objectKey }, select: { id: true },
    });
    if (referenced) return;
    await deleteKnowledgeSource({ bucket, objectKey, signal: AbortSignal.timeout(5_000) });
    await prisma.knowledgeSourceCleanup.deleteMany({ where: owned });
  } catch {
    // An unknown result leaves the same object for an idempotent deletion retry.
  } finally {
    await prisma.knowledgeSourceCleanup.updateMany({
      where: owned,
      data: { leaseToken: null, leaseExpiresAt: null, availableAt: new Date(Date.now() + 30_000) },
    });
  }
}
