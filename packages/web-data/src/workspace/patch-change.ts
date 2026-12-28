import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { WorkspaceEditorError } from "./editor";
import type { VersionScope } from "./history";
import { freezePatch, patchBody, patchSource, type FrozenPatch } from "./patch-content";

const id = z.string().min(1).max(191);
const target = { installId: id, releaseId: id };
export const patchRequest = z.strictObject({ mode: z.literal("patch"), ...target,
  choiceRevision: z.number().int().nonnegative(), onlineVersionId: id.optional() });
export const sharedPatchRequest = z.strictObject({ mode: z.literal("sharedPatch"), ...target, revisionId: id, live: z.literal(true).optional() });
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
  installId: string, level: "owner" | "representative", liveReleaseId?: string) {
  return tx.workspaceRevision.findFirst({ where: patchSource({ ownerId: scope.ownerId, installId }, scope.representativeId, level, liveReleaseId),
    orderBy: { sequence: "desc" }, select: { id: true, content: true, sequence: true } });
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
// A pending upgrade owns the normal draft. Start the older release's
// independent editor from its confirmed layers, never from the upgrade.
export async function livePatchSources(tx: Tx, scope: VersionScope, pin: FrozenPatch) {
  const { installId, releaseId, version } = pin;
  const local = await patchHead(tx, scope, installId, "representative", releaseId);
  const pick = local ? patchBody.parse(local.content).liveChoice : pin;
  if (!pick) conflict();
  function fallback(level: "representative" | "owner") {
    const prior = pin.layers.find(l => l.scope === level);
    return prior ? { id: prior.revisionId, content: { text: prior.text, releaseId, version } } : null;
  }
  const sources = {
    useOwner: pick.useOwner, useLocal: pick.useLocal,
    owner: pick.useOwner ? await patchHead(tx, scope, installId, "owner", releaseId) ?? fallback("owner") : null,
    local: pick.useLocal ? local ?? fallback("representative") : null,
  };
  return { sources, revision: local?.sequence ?? 0 };
}

export async function patchSources(tx: Tx, scope: VersionScope, request: PatchRequest, pins: FrozenPatch[]): Promise<Sources> {
  const { installId } = request;
  const pin = pins.find(p => p.installId === installId && p.releaseId === request.releaseId);
  if (!pin) conflict();
  const live = request.mode === "sharedPatch" ? request.live : !!request.onlineVersionId;
  const release = await tx.workspaceSkillRelease.findFirst({
    where: { id: pin.releaseId, installId, status: live ? "SUPERSEDED" : "INSTALLED",
      install: { ownerId: scope.ownerId, skillPackId: pin.skillPackId } },
    select: { id: true },
  });
  if (!release) conflict();
  if (request.mode === "sharedPatch") return { owner: await patchHead(tx, scope, installId, "owner", live ? pin.releaseId : undefined),
    local: null, useOwner: true, useLocal: null };
  if (request.onlineVersionId) {
    if (request.onlineVersionId !== scope.versionId) conflict();
    const { sources, revision } = await livePatchSources(tx, scope, pin);
    if (request.choiceRevision !== revision) conflict();
    return sources;
  }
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
