import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { WorkspaceEditorError } from "./editor";
import type { VersionScope } from "./history";
import { freezePatch, patchBody, patchSource, type FrozenPatch } from "./patch-content";

const id = z.string().min(1).max(191);
const target = { installId: id, releaseId: id };
export const patchRequest = z.strictObject({ mode: z.literal("patch"), ...target,
  choiceRevision: z.number().int().nonnegative() });
export const sharedPatchRequest = z.strictObject({ mode: z.literal("sharedPatch"), ...target, revisionId: id });
export type PatchRequest = z.infer<typeof patchRequest> | z.infer<typeof sharedPatchRequest>;

const selection = z.strictObject({ ...target, useOwner: z.boolean(), useLocal: z.boolean().nullable() });
export const patchSelections = z.array(selection);
export const selections = (pins: FrozenPatch[]) => pins.map(({ installId, releaseId, useOwner, useLocal }) =>
  ({ installId, releaseId, useOwner, useLocal }));
function conflict(): never { throw new WorkspaceEditorError("WORKSPACE_CONFLICT"); }

// An empty layer can be selected without changing the snapshot. Always use
// the confirmed choices when planning a change, never infer intent from text.
export function confirmedPatches(pins: FrozenPatch[], choices?: z.infer<typeof patchSelections>) {
  if (!choices) return pins;
  if (choices.length !== pins.length) conflict();
  return pins.map((pin, index) => {
    const pick = choices[index];
    if (!pick || pick.installId !== pin.installId || pick.releaseId !== pin.releaseId ||
      pin.layers.some(l => !(l.scope === "owner" ? pick.useOwner : pick.useLocal))) conflict();
    return { ...pin, useOwner: pick.useOwner, useLocal: pick.useLocal };
  });
}

type Head = { id: string; content: Prisma.JsonValue } | null;
type Tx = Prisma.TransactionClient;
export async function patchHead(tx: Tx, scope: Pick<VersionScope, "ownerId" | "representativeId">,
  installId: string, level: "owner" | "representative") {
  return tx.workspaceRevision.findFirst({ where: patchSource({ ownerId: scope.ownerId, installId }, scope.representativeId, level),
    orderBy: { sequence: "desc" }, select: { id: true, content: true } });
}
function layer(head: Head, pin: FrozenPatch, scope: "owner" | "representative"): FrozenPatch["layers"] {
  if (!head) return [];
  const { text, releaseId, version } = patchBody.parse(head.content);
  if (releaseId !== pin.releaseId || version !== pin.version) {
    // An upgrade can explicitly carry forward a prior revision. Only that
    // immutable layer, never another edit for the previous release, is valid.
    const adopted = pin.layers.find(l => l.scope === scope && l.revisionId === head.id && l.text === text);
    if (!adopted) conflict();
    return [adopted];
  }
  if (!text.trim()) return [];
  return [{ scope, revisionId: head.id, text, digest: "sha256:" + createHash("sha256").update(text).digest("hex") }];
}

type Sources = { owner: Head; local: Head; useOwner: boolean; useLocal: boolean | null };
export async function patchSources(tx: Tx, scope: VersionScope, request: PatchRequest): Promise<Sources> {
  const { installId } = request;
  if (request.mode === "sharedPatch") return { owner: await patchHead(tx, scope, installId, "owner"),
    local: null, useOwner: true, useLocal: null };
  const pick = await tx.workspaceSkillPatchChoice.findFirst({
    where: { ownerId: scope.ownerId, representativeId: scope.representativeId, installId },
    select: { revision: true, useOwner: true, useLocal: true },
  });
  if (!pick || pick.revision !== request.choiceRevision) conflict();
  return { useOwner: pick.useOwner, useLocal: pick.useLocal,
    owner: pick.useOwner ? await patchHead(tx, scope, installId, "owner") : null,
    local: pick.useLocal ? await patchHead(tx, scope, installId, "representative") : null };
}

export function planPatch(pins: FrozenPatch[], request: PatchRequest, sources: Sources) {
  const current = pins.find(p => p.installId === request.installId);
  if (!current || current.releaseId !== request.releaseId) conflict();
  const shared = request.mode === "sharedPatch";
  if (shared && (!current.useOwner || sources.owner?.id !== request.revisionId)) conflict();
  const pick = shared ? { useOwner: true, useLocal: current.useLocal }
    : { useOwner: sources.useOwner, useLocal: sources.useLocal };
  const next = freezePatch(current, pick, [
    ...layer(sources.owner, current, "owner"),
    ...(shared ? current.layers.filter(l => l.scope === "representative") : layer(sources.local, current, "representative")),
  ]);
  const change = next.digest !== current.digest ? "runtime" : next.useOwner !== current.useOwner ||
    next.useLocal !== current.useLocal ? "basis" : "none";
  const show = (pin: FrozenPatch) => pin.layers.map(l =>
    (l.scope === "owner" ? "Owner" : "Representative") + "\n" + l.text).join("\n\n");
  return { change, currentText: show(current), text: show(next), pick, digest: next.digest,
    patches: pins.map(p => p === current ? next : p) } as const;
}
