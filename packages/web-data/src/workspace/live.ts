import { patchRequest } from "./patch-change";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { runWithPrismaWriteConflictRetry } from "../prisma-write-conflict-retry";
import { prisma } from "../prisma";
import { instructionCapacity, refreshPinnedSkillPublication, validateSkillPublication } from "../skill-publication";
import { lockManagedWorkspace } from "./scope";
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
      workspaceVersion: { current: { content: { path: ["format"], equals: 1 } } },
      activeForRepresentatives: { some: { id: representativeId } } },
    select: { id: true, versionNumber: true, snapshot: true },
  });
  if (!version || !version.snapshot || typeof version.snapshot !== "object" || Array.isArray(version.snapshot)) conflict();
  return { scope: { representativeId, ownerId, versionId: version.id },
    snapshot: version.snapshot, versionNumber: version.versionNumber };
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
  const prepared = await prisma.$transaction(async tx => {
    const representativeId = await authorizeWorkspaceTarget(tx, target);
    const replay = await replayInstructions(tx, { ownerId: target.ownerId, representativeId, versionId }, request);
    if (replay) return { replay };
    const online = await current(tx, target, representativeId);
    if (online.scope.versionId !== versionId) conflict();
    const preview = await tx.workspaceReceipt.findUnique({
      where: { ownerId_operationId: previewKey(target.ownerId, previewId) },
      select: { result: true },
    });
    const metadata = z.object({ links: z.object({ versionId: id }) }).safeParse(preview?.result);
    if (!metadata.success || metadata.data.links.versionId !== versionId) conflict();
    return online;
  });
  if ("replay" in prepared) return { action: "confirmed" as const, ...prepared.replay };

  // External trust refresh is outside the write transaction. The exact release,
  // live grant, package integrity, linked tools and budget are checked again inside it.
  const checked = await refreshPinnedSkillPublication({ ...prepared.scope, snapshot: prepared.snapshot });
  return runWithPrismaWriteConflictRetry(() => prisma.$transaction(async tx => {
    const online = await current(tx, target, prepared.scope.representativeId);
    if (online.scope.versionId !== versionId || online.scope.representativeId !== prepared.scope.representativeId) conflict();
    const receipt = await confirmInstructions(tx, online.scope, request, (prompt, skillPatches) =>
      validateSkillPublication(tx, { ...online.scope, representativeSlug: target.slug, checked, pinned: true,
        snapshot: online.snapshot, activeVersionId: versionId, agentsPrompt: prompt, skillPatches }), cache);
    return { action: "confirmed" as const, ...receipt };
  }, { isolationLevel: "Serializable" }));
}
