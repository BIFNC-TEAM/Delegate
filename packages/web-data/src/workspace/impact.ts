import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../prisma";
import { RepresentativeAccessError } from "../owner-access";
import { instructionCapacity } from "../skill-publication";
import { AgentsParseCache, renderAgentsPrompt } from "./agents-merge";
import { confirmedPatches, planPatch } from "./patch-change";
import { patchSource, patchBody } from "./patch-content";
import { patchAdditions, patchReviewDigest, basisLinks, evaluateChange, previewKey, revision } from "./activation";
import { decodeExecution } from "./history";
import { localBody, ownerBody, stream, WorkspaceEditorError } from "./editor";
import { authorizeWorkspaceTarget, changeLiveInstructions, SkillDeliveryBudgetError, SkillVerificationError } from "./live";

type Target = { ownerId: string; slug: string };
type Tx = Prisma.TransactionClient;
const id = z.string().min(1).max(191);
const uuid = z.string().uuid();
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("impact"), revisionId: id, installId: id.optional() }),
  z.strictObject({ action: z.literal("apply"), batchId: uuid, selection: z.union([
    z.literal("all"), z.strictObject({ slug: id }), z.strictObject({ slugs: z.array(id).min(1) }),
  ]) }),
]);
const item = z.strictObject({ slug: id, versionId: id, previewId: uuid, operationId: uuid });
const stored = z.strictObject({ anchor: id, revisionId: id, items: z.array(item) });
const batchKey = (ownerId: string, batchId: string) => ({ ownerId, operationId: "shared:instructions:" + batchId });
const digest = (value: z.infer<typeof stored>) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function conflict(): never { throw new WorkspaceEditorError("WORKSPACE_CONFLICT"); }

type Row = { id: string; slug: string; displayName: string; workspaceSequence: number; publicationSequence: number;
  versionId: string; versionNumber: number; confirmation: number; currentId: string; basisId: string;
  skills: Prisma.JsonValue; links: Prisma.JsonValue; content: Prisma.JsonValue; snapshotBasis: string };
type Source = { scope: "owner" | "representative"; revisionId: string };
type Summary = { slug: string; displayName: string; versionNumber: number; text: string; currentText: string;
  status: "ready" | "blocked"; sources: Source[]; issue?: { code: string; line: number; source?: string } };

async function impact(tx: Tx, target: Target, revisionId: string, cache: AgentsParseCache, installId?: string) {
  const { ownerId } = target;
  const anchor = await authorizeWorkspaceTarget(tx, target);
  const source = installId ? patchSource({ ownerId, installId }, anchor, "owner") : stream({ id: anchor, ownerId }, "owner");
  let latest = await tx.workspaceRevision.findFirst({
    where: source, select: { id: true, content: true }, orderBy: { sequence: "desc" },
  });
  const live = !!installId && latest?.id !== revisionId;
  if (installId && live) {
    const row = await tx.workspaceRevision.findFirst({
      where: { ownerId, id: revisionId, patchInstallId: installId, representativeId: null }, select: { content: true },
    });
    if (!row) conflict();
    latest = await tx.workspaceRevision.findFirst({
      where: patchSource({ ownerId, installId }, anchor, "owner", patchBody.parse(row.content).releaseId),
      select: { id: true, content: true }, orderBy: { sequence: "desc" },
    });
  }
  if (!latest || latest.id !== revisionId) conflict();
  const shared = installId ? { mode: "sharedPatch" as const, installId, revisionId,
    releaseId: patchBody.parse(latest.content).releaseId, ...(live ? { live: true as const } : {}) } : null;
  const parent = shared ? null : { id: latest.id, ...ownerBody.parse(latest.content) };
  // Only confirmed sources count. No mutable local draft joins or reads of
  // knowledge or unrelated profile fields. Project only the pinned skill catalog.
  const rows = await tx.$queryRaw<Row[]>`
    SELECT r.id, r.slug, r."displayName", r."workspaceSequence", r."publicationSequence",
           w."versionId", v."versionNumber", w.confirmation, w."currentId", w."basisId",
           v.snapshot->'skills' AS skills, b.content AS links, s.content, s."basisId" AS "snapshotBasis"
    FROM "Representative" r
    JOIN "RepresentativeVersion" v ON v.id = r."activeVersionId" AND v."representativeId" = r.id
    JOIN "WorkspaceVersion" w ON w."versionId" = v.id AND w."representativeId" = r.id AND w."ownerId" = r."ownerId"
    JOIN "WorkspaceRevision" b ON b.id = w."basisId" AND b."representativeId" = r.id AND b."ownerId" = w."ownerId"
    JOIN "WorkspaceSnapshot" s ON s.id = w."currentId" AND s."versionId" = w."versionId" AND s."ownerId" = w."ownerId"
    WHERE r."ownerId" = ${ownerId} AND r."lifecycleState" = 'PUBLISHED' AND v.status = 'PUBLISHED'
      AND s.content->>'format' = '1'
      AND CASE WHEN ${!!shared} THEN s.content->'patches' @> ${JSON.stringify([{ installId }])}::jsonb
        ELSE b.content->>'owner' IS NOT NULL END
    ORDER BY r.id
  `;
  const ids = new Set<string>();
  const refs = rows.map(row => {
    const links = revision.safeParse(row.links);
    if (!links.success || links.data.versionId !== row.versionId) return null;
    if (shared) return links.data;
    if (!links.data.owner) return null;
    ids.add(links.data.local);
    if (links.data.owner !== "empty" && links.data.owner !== revisionId) ids.add(links.data.owner);
    return links.data;
  });
  const documents = new Map((await tx.workspaceRevision.findMany({
    where: { ownerId, id: { in: [...ids] } }, select: { id: true, stream: true, representativeId: true, content: true },
  })).map(row => [row.id, row]));
  const capacity = await instructionCapacity(tx, ownerId, rows.map(row => ({ skills: row.skills })));
  const items: Summary[] = [];
  const batch: z.infer<typeof stored> = { anchor, revisionId, items: [] };
  const receipts: Prisma.WorkspaceReceiptCreateManyInput[] = [];
  for (const [index, row] of rows.entries()) {
    const { id: representativeId, versionId, slug, displayName, versionNumber } = row;
    const scope = { ownerId, representativeId, versionId };
    const summary = { slug, displayName, versionNumber };
    try {
      const links = refs[index];
      if (!links) conflict();
      const active = decodeExecution(scope, { id: row.currentId, content: row.content, basisId: row.snapshotBasis });
      const pins = confirmedPatches(active.patches, links.patchChoices);
      if (shared) {
        if (!pins.some(p => p.installId === shared.installId && p.releaseId === shared.releaseId && p.useOwner)) continue;
        const patch = planPatch(pins, shared, { owner: latest, local: null, useOwner: true, useLocal: null });
        if (patch.change === "none") continue;
        capacity(index, active.prompt, patchAdditions(patch.patches));
        const previewId = randomUUID();
        receipts.push({ ...previewKey(ownerId, previewId), requestDigest: patchReviewDigest(scope, row, row, shared, patch),
          result: { request: shared, links: { versionId, format: 1, owner: links.owner, local: links.local } } });
        batch.items.push({ slug, versionId, previewId, operationId: randomUUID() });
        const layers = patch.patches.find(p => p.installId === shared.installId)!.layers;
        items.push({ ...summary, status: "ready", currentText: patch.currentText, text: patch.text,
          sources: layers.map(({ scope, revisionId }) => ({ scope, revisionId })) });
        continue;
      }
      if (!links.owner || !parent) conflict();
      const local = documents.get(links.local);
      if (!local || local.representativeId !== row.id || local.stream !== stream({ ...row, ownerId }, "representative").stream) conflict();
      const old = documents.get(links.owner);
      const owner = links.owner === "empty" ? { id: "empty", text: "[关]" } : links.owner === revisionId ? parent
        : old?.stream === source.stream && old.representativeId === null
          ? { id: old.id, ...ownerBody.parse(old.content) } : conflict();
      const confirmed = { local: { ...localBody.parse(local.content), id: local.id }, owner };
      const request = { mode: "shared" } as const;
      const { plan, online, digest: requestDigest } = await evaluateChange({
        rep: row, scope, state: row, confirmed, cache, request,
        drafts: { owner: async () => parent, local: async () => conflict() },
        active,
      });
      if (plan.change === "none") continue;
      if (plan.change === "blocked") {
        const problem = plan.merged.diagnostics.find(d => d.severity === "error");
        items.push({ ...summary, status: "blocked", text: "", currentText: "", sources: [],
          ...(problem ? { issue: { code: problem.code, line: problem.line } } : {}) });
        continue;
      }
      if (plan.change !== "runtime") conflict();
      capacity(index, renderAgentsPrompt(plan.merged.segments), patchAdditions(pins));
      const previewId = randomUUID();
      receipts.push({ ...previewKey(ownerId, previewId), requestDigest, result: { request, links: basisLinks(versionId, plan.basis) } });
      batch.items.push({ slug, versionId, previewId, operationId: randomUUID() });
      items.push({ ...summary, status: "ready", currentText: online.merged.text, text: plan.merged.text,
        sources: plan.merged.sources.map(({ scope, revisionId }) => ({ scope, revisionId })) });
    } catch (error) {
      // Isolate an invalid reference without exposing source material or
      // suppressing a database failure (all reads occur outside this loop).
      items.push({ ...summary, status: "blocked", currentText: "", text: "", sources: [],
        ...(error instanceof SkillDeliveryBudgetError ? { issue: { code: "budget", line: 0, source: error.source } } : {}) });
    }
  }
  const batchId = batch.items.length ? randomUUID() : null;
  if (batchId) {
    receipts.push({ ...batchKey(ownerId, batchId), requestDigest: digest(batch), result: batch });
    await tx.workspaceReceipt.createMany({ data: receipts });
  }
  return { action: "impact" as const, batchId, items };
}

async function applyOne(ownerId: string, entry: z.infer<typeof item>, cache: AgentsParseCache) {
  const { slug, ...input } = entry;
  try {
    await changeLiveInstructions({ ownerId, slug }, { ...input, action: "confirm" }, cache);
    return { slug, status: "applied" as const };
  } catch (error) {
    const status = error instanceof WorkspaceEditorError ? "conflict" : error instanceof RepresentativeAccessError
      ? "denied" : error instanceof SkillDeliveryBudgetError ? "budget" : error instanceof SkillVerificationError ? "skills" : "unavailable";
    return { slug, status };
  }
}

export async function changeSharedInstructions(target: Target, payload: unknown) {
  const parsed = command.safeParse(payload);
  if (!parsed.success) throw new WorkspaceEditorError("WORKSPACE_INVALID");
  const input = parsed.data;
  const cache = new AgentsParseCache();
  if (input.action === "impact") {
    return prisma.$transaction(tx => impact(tx, target, input.revisionId, cache, input.installId), { isolationLevel: "RepeatableRead" });
  }
  const { selection, batchId } = input;
  const entries = await prisma.$transaction(async tx => {
    const anchor = await authorizeWorkspaceTarget(tx, target);
    const record = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: batchKey(target.ownerId, batchId) } });
    const batch = stored.safeParse(record?.result);
    if (!record || !batch.success || batch.data.anchor !== anchor || digest(batch.data) !== record.requestDigest) conflict();
    if (selection === "all") return batch.data.items;
    const slugs = "slug" in selection ? [selection.slug] : selection.slugs;
    const selected = new Set(slugs);
    const matches = batch.data.items.filter(row => selected.has(row.slug));
    if (selected.size !== slugs.length || matches.length !== selected.size) conflict();
    return matches;
  });
  // Each commit checks the target's current authority and version independently.
  const items = [];
  for (const entry of entries) items.push(await applyOne(target.ownerId, entry, cache));
  return { action: "applied" as const, items };
}
