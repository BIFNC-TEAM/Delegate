import type { Prisma, Representative } from "@prisma/client";
import { prisma } from "../prisma";
import { runWithPrismaWriteConflictRetry } from "../prisma-write-conflict-retry";
import { WorkspaceEditorError } from "./editor";
import { lockWorkspaceManager } from "./scope";

type LockedRepresentative = Pick<Representative, "id" | "activeVersionId" | "lifecycleState">;

// Waiting for a draft writer does not refresh a Serializable snapshot.
// Take the same locks in editor order. On contention, wait for the writer
// without using this snapshot, then reauthorize in a new transaction.
export async function withWorkspaceConfirmation<T>(
  target: { ownerId: string; slug: string },
  waitForTarget: (tx: Prisma.TransactionClient) => Promise<unknown>,
  work: (tx: Prisma.TransactionClient, representative: LockedRepresentative) => Promise<T>,
  retry: { retryDelayMs?: number } = {},
): Promise<T> {
  const { ownerId, slug } = target;
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await runWithPrismaWriteConflictRetry(() => prisma.$transaction(async tx => {
      const [rep] = await tx.$queryRaw<LockedRepresentative[]>`
        SELECT id, "activeVersionId", "lifecycleState" FROM "Representative"
        WHERE "ownerId" = ${ownerId} AND slug = ${slug} FOR UPDATE SKIP LOCKED
      `;
      if (!rep) {
        // Distinguish a locked row from a missing or unauthorized target.
        await waitForTarget(tx);
        return null;
      }
      await lockWorkspaceManager(tx, ownerId);
      const name = "workspace:edit:" + ownerId;
      const [lock] = await tx.$queryRaw<{ acquired: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${name}, 0)) AS acquired
      `;
      if (!lock?.acquired) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
        return null;
      }
      return { value: await work(tx, rep) };
    }, { isolationLevel: "Serializable" }), retry);
    if (result) return result.value;
  }
  throw new WorkspaceEditorError("WORKSPACE_CONFLICT");
}
