import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { renderAgentsPrompt } from "./agents-merge";

const id = z.string().min(1);
const scope = z.enum(["owner", "representative"]);
export const patchText = z.string().refine(value => !value.includes("\0"));
export const patchBody = z.strictObject({ text: patchText, releaseId: id, version: id });
const digest = (text: string) => "sha256:" + createHash("sha256").update(text).digest("hex");
const sha = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const layer = z.strictObject({ scope, revisionId: id, text: patchText, digest: sha })
  .refine(item => !!item.text.trim() && item.digest === digest(item.text));
const binding = z.strictObject({
  installId: id, releaseId: id, skillPackId: id, slug: id, version: id,
  source: z.enum(["builtin", "clawhub"]), publisher: z.string(), sourceDigest: sha,
});
export type PatchBinding = z.infer<typeof binding>;
type Choice = { useOwner: boolean; useLocal: boolean | null };
type Layer = z.infer<typeof layer>;
type Target = { ownerId: string; installId: string };

export function patchSource(target: Target, rep: string, level: Layer["scope"]) {
  const { ownerId, installId } = target;
  const representativeId = level === "owner" ? null : rep;
  const prefix = "patch:" + [...installId].length + ":" + installId + ":";
  const stream = prefix + (representativeId ? "rep:" + representativeId : "owner");
  return { ownerId, patchInstallId: installId, representativeId, stream };
}

export function patchSuffix(layers: readonly Pick<Layer, "scope" | "text">[]) {
  return layers.length ? "\n\n" + renderAgentsPrompt([], layers) : "";
}

// The ordered scopes affect priority even if their text is identical.
// Revision IDs are audit references, independent of effective content.
function combination(pin: PatchBinding, layers: readonly Layer[]) {
  return digest(JSON.stringify(["patch-v1", pin.installId, pin.releaseId, pin.skillPackId, pin.slug, pin.version,
    pin.source, pin.publisher, pin.sourceDigest, layers.map(l => [l.scope, l.digest])]));
}

export const frozenPatch = binding.extend({
  useOwner: z.boolean(), useLocal: z.boolean().nullable(), layers: z.array(layer).max(2), digest: sha,
}).refine(p => p.layers.every((l, i) => l.scope === "owner" ? p.useOwner && i === 0
  : p.useLocal && i === p.layers.length - 1) && p.digest === combination(p, p.layers));
export type FrozenPatch = z.infer<typeof frozenPatch>;
export const frozenPatches = z.array(frozenPatch).refine(pins =>
  new Set(pins.map(p => p.skillPackId)).size === pins.length &&
  new Set(pins.map(p => p.installId)).size === pins.length &&
  new Set(pins.map(p => p.releaseId)).size === pins.length);

export function freezePatch(pin: PatchBinding, choice: Choice, layers: Layer[]) {
  return frozenPatch.parse({ ...pin, ...choice, layers, digest: combination(pin, layers) });
}

// One indexed lookup per selected stream inside a single statement. A disabled
// source never enters the query, including when the other layer is enabled.
export async function selectedPatchHeads(tx: Prisma.TransactionClient, target: { ownerId: string; representativeId: string },
  selections: Map<string, Choice>) {
  const { ownerId, representativeId } = target;
  const streams = new Map<string, { installId: string; scope: Layer["scope"] }>();
  for (const [installId, choice] of selections) {
    for (const level of ["owner", "representative"] as const) {
      if (!(level === "owner" ? choice.useOwner : choice.useLocal)) continue;
      const { stream } = patchSource({ ownerId, installId }, representativeId, level);
      streams.set(stream, { installId, scope: level });
    }
  }
  const result = new Map<string, Layer[]>();
  if (!streams.size) return result;
  const rows = await tx.$queryRaw<{ stream: string; representativeId: string | null; patchInstallId: string;
    id: string; content: Prisma.JsonValue }[]>`
    SELECT head.* FROM unnest(${[...streams.keys()]}::text[]) WITH ORDINALITY AS selected(stream, n)
    CROSS JOIN LATERAL (
      SELECT r.stream, r."representativeId", r."patchInstallId", r.id, r.content
      FROM "WorkspaceRevision" r WHERE r."ownerId" = ${ownerId} AND r.stream = selected.stream
      ORDER BY r.sequence DESC LIMIT 1
    ) head ORDER BY selected.n`;
  for (const row of rows) {
    const ref = streams.get(row.stream);
    if (!ref || ref.installId !== row.patchInstallId ||
      row.representativeId !== (ref.scope === "owner" ? null : representativeId)) throw new Error("workspace_patch_invalid");
    const { text } = patchBody.parse(row.content);
    if (!text.trim()) continue;
    const layers = result.get(ref.installId) ?? [];
    layers.push({ scope: ref.scope, revisionId: row.id, text, digest: digest(text) });
    result.set(ref.installId, layers);
  }
  return result;
}

export async function selectedPatchLayers(tx: Prisma.TransactionClient, target: Target, representativeId: string, choice: Choice | null) {
  if (!choice) return [];
  const heads = await selectedPatchHeads(tx, { ownerId: target.ownerId, representativeId }, new Map([[target.installId, choice]]));
  return heads.get(target.installId) ?? [];
}
