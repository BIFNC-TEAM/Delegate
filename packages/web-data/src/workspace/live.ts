import { patchRequest } from "./patch-change";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { runWithPrismaWriteConflictRetry } from "../prisma-write-conflict-retry";
import { prisma } from "../prisma";
import { instructionCapacity, refreshPinnedSkillPublication, validateSkillPublication } from "../skill-publication";
import { indexClawHubPins } from "../clawhub-runtime-release";
import { lockManagedWorkspace, lockWorkspaceManager } from "./scope";
import { confirmInstructions, previewInstructions, previewKey, replayInstructions } from "./activation";
import type { AgentsParseCache } from "./agents-merge";
import { WorkspaceEditorError } from "./editor";

export { SkillDeliveryBudgetError } from "../skill-publication";
export { SkillVerificationError } from "../skill-publication-bindings";

const id = z.string().min(1).max(191);
const command = z.union([
  patchRequest.extend({ action: z.literal("preview") }),
  z.strictObject({ action: z.literal("preview"), mode: z.literal("personal"), revisionId: id, owner: z.literal("latest").optional() }),
  z.strictObject({ action: z.literal("preview"), mode: z.literal("shared"), revisionId: id }),
  z.strictObject({ action: z.literal("confirm"), previewId: z.string().uuid(), operationId: z.string().uuid().toLowerCase(), versionId: id }),
]);

type Target = { slug: string; ownerId: string };
function conflict(): never { throw new WorkspaceEditorError("WORKSPACE_CONFLICT"); }

export async function authorizeWorkspaceTarget(tx: Prisma.TransactionClient, { slug, ownerId }: Target) {
  const rep = await tx.representative.findFirst({ where: { slug, ownerId }, select: { id: true } });
  if (!rep) conflict();
  await lockManagedWorkspace(tx, ownerId, rep.id);
  return rep.id;
}

async function current(tx: Prisma.TransactionClient, { slug, ownerId }: Target, representativeId: string) {
  const version = await tx.representativeVersion.findFirst({
    where: { representativeId, status: "PUBLISHED",
      representative: { slug, ownerId, lifecycleState: "PUBLISHED" },
      workspaceVersion: { isNot: null },
      activeForRepresentatives: { some: { id: representativeId } } },
    select: { id: true, versionNumber: true, snapshot: true },
  });
  if (!version || !version.snapshot || typeof version.snapshot !== "object" || Array.isArray(version.snapshot)) conflict();
  return { scope: { representativeId, ownerId, versionId: version.id },
    snapshot: version.snapshot, versionNumber: version.versionNumber };
}

// Waiting for a draft writer does not refresh a Serializable snapshot.
// Take the same locks in editor order. On contention, wait for the writer
// without using this snapshot, then reauthorize in a new transaction.
async function confirmationTransaction<T>(target: Target,
  work: (tx: Prisma.TransactionClient, representativeId: string) => Promise<T>): Promise<T> {
  const { ownerId, slug } = target;
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await runWithPrismaWriteConflictRetry(() => prisma.$transaction(async tx => {
      const [rep] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Representative"
        WHERE "ownerId" = ${ownerId} AND slug = ${slug} FOR UPDATE SKIP LOCKED
      `;
      if (!rep) {
        // Distinguish a locked row from a missing or unauthorized target.
        await authorizeWorkspaceTarget(tx, target);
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
      return { value: await work(tx, rep.id) };
    }, { isolationLevel: "Serializable" }));
    if (result) return result.value;
  }
  conflict();
}

// Only a server-issued preview and the authenticated dashboard target authorize
// this transition. Never assemble a partial release from editable setup rows.
export async function changeLiveInstructions(target: Target, payload: unknown, cache?: AgentsParseCache) {
  const parsed = command.safeParse(payload);
  if (!parsed.success) throw new WorkspaceEditorError("WORKSPACE_INVALID");
  const input = parsed.data;
  if (input.action === "preview") {
    return prisma.$transaction(async tx => {
      const { scope, versionNumber, snapshot } = await current(tx, target, await authorizeWorkspaceTarget(tx, target));
      const capacity = (await instructionCapacity(tx, target.ownerId, [snapshot])).bind(null, 0);
      if (input.mode === "patch") {
        const { action, ...patch } = input;
        const preview = await previewInstructions(tx, scope, patch, undefined, capacity);
        return { ...preview, action, versionNumber, versionId: scope.versionId };
      }
      const { action, revisionId, ...selection } = input;
      const preview = await previewInstructions(tx, scope, selection, revisionId, capacity);
      return { ...preview, action, versionNumber, versionId: scope.versionId };
    });
  }

  const { operationId, previewId, versionId } = input;
  const request = { operationId, previewId };
  async function commit(tx: Prisma.TransactionClient, online: Awaited<ReturnType<typeof current>>,
    checked: Awaited<ReturnType<typeof refreshPinnedSkillPublication>>) {
    return confirmInstructions(tx, online.scope, request, (prompt, skillPatches) =>
      validateSkillPublication(tx, { ...online.scope, representativeSlug: target.slug, checked, pinned: true,
        snapshot: online.snapshot, activeVersionId: versionId, agentsPrompt: prompt, skillPatches }), cache);
  }

  const prepared = await confirmationTransaction(target, async (tx, representativeId) => {
    const replay = await replayInstructions(tx, { ownerId: target.ownerId, representativeId, versionId }, request);
    if (replay) return { receipt: replay };
    const online = await current(tx, target, representativeId);
    if (online.scope.versionId !== versionId) conflict();
    // Without external skill pins all checks can finish under this lock.
    // confirmInstructions re-reads the preview and validates its digest, and
    // validateSkillPublication still enforces the exact pin set, grants and budget.
    const { pins, incomplete } = indexClawHubPins(online.snapshot);
    if (!incomplete && !pins.size) return { receipt: await commit(tx, online, new Map()) };
    const preview = await tx.workspaceReceipt.findUnique({
      where: { ownerId_operationId: previewKey(target.ownerId, previewId) },
      select: { result: true },
    });
    const metadata = z.object({ links: z.object({ versionId: id }) }).safeParse(preview?.result);
    if (!metadata.success || metadata.data.links.versionId !== versionId) conflict();
    return online;
  });
  if ("receipt" in prepared) return { action: "confirmed" as const, ...prepared.receipt };

  // External trust refresh is outside the write transaction. The exact release,
  // live grant, package integrity, linked tools and budget are checked again inside it.
  const checked = await refreshPinnedSkillPublication({ ...prepared.scope, snapshot: prepared.snapshot });
  return confirmationTransaction(target, async (tx, representativeId) => {
    const online = await current(tx, target, representativeId);
    if (online.scope.versionId !== versionId || online.scope.representativeId !== prepared.scope.representativeId) conflict();
    const receipt = await commit(tx, online, checked);
    return { action: "confirmed" as const, ...receipt };
  });
}
