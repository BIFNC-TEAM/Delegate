import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { renderAgentsPrompt } from "./agents-merge";

const id = z.string().min(1);
const scope = z.enum(["owner", "representative"]);
export const patchText = z.string().refine(value => !value.includes("\0"));
export const patchBody = z.strictObject({ text: patchText, releaseId: id, version: id,
  liveChoice: z.strictObject({ useOwner: z.boolean(), useLocal: z.boolean().nullable() }).optional(),
});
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

export function patchSource(target: Target, rep: string, level: Layer["scope"], liveReleaseId?: string) {
  const { ownerId, installId } = target;
  const representativeId = level === "owner" ? null : rep;
  const live = liveReleaseId ? "live:" + [...liveReleaseId].length + ":" + liveReleaseId + ":" : "";
  const prefix = live + "patch:" + [...installId].length + ":" + installId + ":";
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

// Read the latest adopted combination for each selected installation in one
// query. A disabled release has no patch entry, so look past those versions.
// Only requested layers leave PostgreSQL. Never read the sibling's draft.
type PreviousLayer = { scope: Layer["scope"]; text: string };
export async function lastPublishedLayers(tx: Prisma.TransactionClient,
  target: { ownerId: string; representativeId: string }, selections: ReadonlyMap<string, Choice>) {
  const choices = [...selections].filter(([, c]) => c.useOwner || c.useLocal)
    .map(([id, c]) => ({ id, owner: c.useOwner, local: !!c.useLocal }));
  const rows = new Map<string, { version: string; number: number; layers: PreviousLayer[] }>();
  if (!choices.length) return rows;
  const items = await tx.$queryRaw<{ id: string; version: string; number: number; layers: unknown }[]>`
    WITH chosen AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(choices)}::jsonb) AS c(id text, owner boolean, local boolean)
    ), previous AS (
      SELECT DISTINCT ON (c.id) c.id, c.owner, c.local, v."versionNumber" AS number, patch
      FROM "WorkspaceVersion" w
      JOIN "Representative" r ON r.id = w."representativeId" AND r."ownerId" = w."ownerId"
      JOIN "RepresentativeVersion" v ON v.id = w."versionId" AND v.status = 'PUBLISHED'
      JOIN "WorkspaceSnapshot" s ON s.id = w."currentId" AND s."versionId" = w."versionId"
      CROSS JOIN LATERAL jsonb_array_elements(s.content->'patches') patch
      JOIN chosen c ON patch->>'installId' = c.id
      WHERE w."ownerId" = ${target.ownerId} AND w."representativeId" = ${target.representativeId}
      ORDER BY c.id, (v.id = r."activeVersionId") DESC NULLS LAST, v."versionNumber" DESC
    )
    SELECT id, number, patch->>'version' AS version,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('scope', l->>'scope', 'text', l->>'text') ORDER BY n)
        FROM jsonb_array_elements(patch->'layers') WITH ORDINALITY AS layers(l, n)
        WHERE (owner AND l->>'scope' = 'owner') OR (local AND l->>'scope' = 'representative')), '[]'::jsonb) AS layers
    FROM previous`;
  for (const item of items) rows.set(item.id, { number: item.number, version: item.version,
    layers: z.array(z.object({ scope, text: patchText })).max(2).parse(item.layers) });
  return rows;
}
