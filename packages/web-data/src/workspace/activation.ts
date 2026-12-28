import { confirmedPatches, patchRequest, sharedPatchRequest, patchSelections, patchSources, planPatch, selections, type PatchRequest } from "./patch-change";
import { collectPublicationPatches } from "./patch-snapshot";
import { patchSuffix, type FrozenPatch } from "./patch-content";
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { AgentsParseCache, renderAgentsPrompt, type AgentsSegment } from "./agents-merge";
import { declarations, planAgents, type AgentsBasis } from "./candidate";
import { draftSources, localBody, ownerBody, stream, WorkspaceEditorError } from "./editor";
import { readExecution, type VersionScope } from "./history";
import { lockManagedWorkspace } from "./scope";

type Tx = Prisma.TransactionClient;
const id = z.string().min(1);
// Record how the Owner confirmed a basis without changing the execution format
// or the model input. Older immutable revisions have no recorded origin.
const origin = z.enum(["full", "knowledge", "personal", "shared", "patch", "sharedPatch"]);
export const revision = z.strictObject({ origin: origin.optional(), format: z.literal(1), versionId: id, local: id, owner: id.nullable(), patchChoices: patchSelections.optional() });
const choice = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("personal"), owner: z.enum(["confirmed", "latest"]).optional() }),
  z.strictObject({ mode: z.literal("shared") }),
]);
const requestSchema = z.union([choice, patchRequest, sharedPatchRequest]);
const reviewed = z.strictObject({ request: requestSchema, links: revision });
const confirmation = z.strictObject({ previewId: z.string().uuid(), operationId: z.string().uuid().toLowerCase() });
const receipt = z.strictObject({
  versionId: id, representativeId: id, snapshotId: id, basisId: id,
  change: z.enum(["basis", "runtime"]), previousBasisId: id, previousSnapshotId: id,
  confirmation: z.number().int(), workspaceSequence: z.number().int(), publicationSequence: z.number().int(),
});
const hash = (values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
function conflict(): never { throw new WorkspaceEditorError("WORKSPACE_CONFLICT"); }
function invalid(): never { throw new WorkspaceEditorError("WORKSPACE_INVALID"); }

async function lock(tx: Tx, target: VersionScope) {
  const { ownerId, representativeId, versionId } = target;
  const chain = await lockManagedWorkspace(tx, ownerId, representativeId);
  // Match the editor's lock order. A first write to an empty parent has no row to lock.
  const name = "workspace:edit:" + ownerId;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
  const rep = await tx.representative.findUniqueOrThrow({
    where: { id: representativeId, ownerId },
    select: { id: true, ownerId: true, lifecycleState: true, activeVersionId: true, displayName: true,
      roleSummary: true, languages: true, tone: true, handoffPrompt: true, workspaceSequence: true, publicationSequence: true },
  });
  if (rep.activeVersionId !== versionId || rep.lifecycleState !== "PUBLISHED") conflict();
  const scope = { ownerId, representativeId, versionId };
  return { scope, chain, rep, drafts: draftSources(tx, rep) };
}

type Context = Awaited<ReturnType<typeof lock>>;

// Before workspaces, a published role had no AGENTS.md or selected parent.
// Reference the original basis, never a file generated from present-day edits.
function legacyBasis(id: string): AgentsBasis {
  return { local: { id: "legacy:" + id, text: "[关]", selection: { owner: false, representative: false } }, owner: null };
}

async function readBasis(tx: Tx, ctx: Pick<Context, 'rep' | 'scope'>, basisId: string) {
  const { rep } = ctx;
  const row = await tx.workspaceRevision.findUniqueOrThrow({
    where: { id: basisId, ownerId: rep.ownerId, representativeId: rep.id, stream: null }, select: { content: true },
  });
  if ((row.content as { format?: string } | null)?.format === "legacy") {
    return { basis: legacyBasis(basisId), choices: undefined };
  }
  const links = revision.parse(row.content);
  return { basis: await readLinks(tx, ctx, links), choices: links.patchChoices };
}

async function readLinks(tx: Tx, ctx: Pick<Context, 'rep' | 'scope'>, links: z.infer<typeof revision>): Promise<AgentsBasis> {
  const { rep, scope } = ctx;
  if (links.versionId !== scope.versionId) invalid();
  if (links.local.startsWith("legacy:")) {
    const basisId = links.local.slice(7);
    const original = await tx.workspaceSnapshot.findFirst({
      where: { ownerId: scope.ownerId, representativeId: scope.representativeId, basisId,
        publishedFor: { some: {} }, content: { path: ["format"], equals: "legacy" } },
      select: { id: true },
    });
    if (!original || links.owner !== null) invalid();
    return legacyBasis(basisId);
  }
  const local = await tx.workspaceRevision.findUniqueOrThrow({
    where: { ...stream(rep, "representative"), id: links.local }, select: { id: true, content: true },
  });
  const data = { id: local.id, ...localBody.parse(local.content) };
  if (data.selection.owner !== !!links.owner) invalid();
  if (links.owner === null) return { local: data, owner: null };
  if (links.owner === "empty") return { local: data, owner: { id: "empty", text: "[关]" } };
  const parent = await tx.workspaceRevision.findUniqueOrThrow({
    where: { ...stream(rep, "owner"), id: links.owner }, select: { id: true, content: true },
  });
  return { local: data, owner: { id: parent.id, ...ownerBody.parse(parent.content) } };
}

export function basisLinks(versionId: string, basis: AgentsBasis) {
  return { format: 1 as const, versionId, local: basis.local.id, owner: basis.owner?.id ?? null };
}

async function writeBasis(tx: Tx, ctx: Context, basis: AgentsBasis, patches: FrozenPatch[], source: z.infer<typeof origin>) {
  const { ownerId, representativeId, versionId } = ctx.scope;
  // A generated preview is not a stored revision. Freeze the setup before publishing.
  if (basis.local.id.startsWith("initial-")) invalid();
  const row = await tx.workspaceRevision.create({
    data: { ownerId, representativeId, content: { ...basisLinks(versionId, basis), origin: source, patchChoices: selections(patches) } }, select: { id: true },
  });
  return row.id;
}

async function writeSnapshot(tx: Tx, ctx: Context, basisId: string, segments: AgentsSegment[], patches: FrozenPatch[], legacyRole: boolean) {
  const row = await tx.workspaceSnapshot.create({
    data: { ...ctx.scope, basisId, content: { format: 1, chain: ctx.chain,
      versionId: ctx.scope.versionId, segments, patches, ...(legacyRole ? { legacyRole: true } : {}) } }, select: { id: true },
  });
  return row.id;
}

export type Composition = { basis: AgentsBasis; segments: AgentsSegment[]; patches: FrozenPatch[] };

async function activeExecution(tx: Tx, scope: VersionScope, snapshotId: string) {
  const active = await readExecution(tx, { ...scope, snapshotId });
  if (active.legacyRole && !active.patches.length) {
    const { snapshot } = await tx.representativeVersion.findUniqueOrThrow({
      where: { id: scope.versionId, representativeId: scope.representativeId, status: "PUBLISHED" },
      select: { snapshot: true },
    });
    const source = snapshot as { identity?: { displayName?: unknown } } | null;
    if (typeof source?.identity?.displayName !== "string" || !source.identity.displayName.trim()) invalid();
    active.patches = await collectPublicationPatches(tx, scope, snapshot, true);
  }
  return active;
}

// Load the current execution AND the separately confirmed empty choices.
// Neither the setup draft nor a later parent revision participates.
export async function publicationBaseline(tx: Tx, target: VersionScope, mode: "full" | "knowledge") {
  const ctx = await lock(tx, target);
  const state = await tx.workspaceVersion.findUnique({ where: target,
    select: { currentId: true, confirmation: true, basisId: true } });
  if (!state) return null;
  const { basis, choices } = await readBasis(tx, ctx, state.basisId);
  // A full release must still be able to replace an unusable old catalog.
  // Only the knowledge projection needs to carry that exact catalog forward.
  if (mode === "full" && basis.local.id.startsWith("legacy:") && !choices) return null;
  const active = await activeExecution(tx, target, state.currentId);
  checkActiveSegments(await planAgents({ mode: "online" }, basis, ctx.drafts), active);
  const composition = { basis, patches: confirmedPatches(active.patches, choices), segments: active.segments };
  return { composition, currentId: state.currentId, confirmation: state.confirmation, basisId: state.basisId };
}

// Historical choices belong to the requested snapshot, even when the
// version pointer later confirmed empty sources without creating a snapshot.
export async function historicalComposition(tx: Tx, scope: VersionScope, snapshotId: string, rep: Context["rep"]) {
  const active = await readExecution(tx, { ...scope, snapshotId });
  const { basis, choices } = await readBasis(tx, { scope, rep }, active.basisId);
  checkActiveSegments(await planAgents({ mode: "online" }, basis, draftSources(tx, rep)), active);
  return { ...active, basis, patches: confirmedPatches(active.patches, choices) };
}

export async function createPublishedInstructions(tx: Tx, target: VersionScope, candidate?: Composition,
  reviewed?: { local: string; owner: string | null }, mode: "full" | "knowledge" = "full") {
  const ctx = await lock(tx, target);
  let content = candidate;
  if (!content) {
    const plan = await planAgents({ mode: "personal", owner: "latest" }, null, ctx.drafts);
    if (!plan.merged.ok) invalid();
    const { snapshot } = await tx.representativeVersion.findUniqueOrThrow({
      where: { id: target.versionId, representativeId: target.representativeId, status: "PUBLISHED" },
      select: { snapshot: true },
    });
    content = { basis: plan.basis, segments: plan.merged.segments, patches: await collectPublicationPatches(tx, target, snapshot) };
  }
  const basis = reviewed ? await readLinks(tx, ctx, { ...reviewed, format: 1, versionId: target.versionId }) : content.basis;
  const { patches, segments } = content;
  checkActiveSegments(await planAgents({ mode: "online" }, basis, ctx.drafts), { segments });
  const basisId = await writeBasis(tx, ctx, basis, patches, mode);
  const publishedId = await writeSnapshot(tx, ctx, basisId, segments, patches, basis.local.id.startsWith("legacy:"));
  await tx.workspaceVersion.create({ data: { ...ctx.scope, basisId, publishedId, currentId: publishedId } });
  return publishedId;
}

function checkActiveSegments(online: Awaited<ReturnType<typeof planAgents>>, active: { segments: AgentsSegment[] }) {
  // Snapshots compiled before the language hint retain their original prompt.
  // Compare their exact ordered text and sources without inventing that hint.
  const previous = active.segments.some(s => "languageRule" in s) ? online.merged.segments
    : online.merged.segments.map(({ scope, text }) => ({ scope, text }));
  if (JSON.stringify(previous) !== JSON.stringify(active.segments)) invalid();
}

async function planChange(tx: Tx, ctx: Context, request: z.infer<typeof requestSchema>, cache = new AgentsParseCache()) {
  const { rep, scope, drafts } = ctx;
  const state = await tx.workspaceVersion.findUniqueOrThrow({ where: scope });
  const { basis: confirmed, choices } = await readBasis(tx, ctx, state.basisId);
  const active = await activeExecution(tx, scope, state.currentId);
  active.patches = confirmedPatches(active.patches, choices);
  if (request.mode === "patch" || request.mode === "sharedPatch") {
    const patch = planPatch(active.patches, request, await patchSources(tx, scope, request, active.patches));
    const online = await planAgents({ mode: "online" }, confirmed, drafts, cache);
    checkActiveSegments(online, active);
    const digest = patchReviewDigest(scope, rep, state, request, patch);
    return { plan: { ...online, change: patch.change }, state, confirmed, online, digest, patches: patch.patches,
      patch, segments: active.segments };
  }
  const result = await evaluateChange({ rep, scope, drafts, state, confirmed, active, request, cache });
  return { ...result, patch: null, segments: result.plan.merged.segments };
}

export function patchReviewDigest(scope: VersionScope, rep: { workspaceSequence: number; publicationSequence: number },
  state: { currentId: string; basisId: string; confirmation: number }, request: PatchRequest,
  patch: ReturnType<typeof planPatch>) {
  return hash(["patch", scope.ownerId, scope.representativeId, scope.versionId, state.currentId, state.basisId,
    state.confirmation, rep.workspaceSequence, rep.publicationSequence, request.mode, request.installId, request.releaseId,
    request.mode === "sharedPatch" ? request.revisionId : request.choiceRevision, patch.change, patch.pick, patch.digest]);
}

export async function evaluateChange({ rep, scope, drafts, state, confirmed, active, request, cache }: {
  rep: Pick<Context["rep"], "id" | "workspaceSequence" | "publicationSequence">; scope: VersionScope;
  drafts: Parameters<typeof planAgents>[2]; state: { currentId: string; basisId: string; confirmation: number };
  confirmed: AgentsBasis; active: Awaited<ReturnType<typeof readExecution>>; request: z.infer<typeof choice>; cache: AgentsParseCache;
}) {
  const online = await planAgents({ mode: "online" }, confirmed, drafts, cache);
  checkActiveSegments(online, active);
  const operation = request.mode === "shared" ? request : {
    mode: "personal" as const, owner: request.owner ?? (confirmed.owner ? "confirmed" : "latest"),
  };
  const plan = await planAgents(operation, confirmed, drafts, cache);
  // Turning off the first file must suppress the old role fallback too.
  if (active.legacyRole && request.mode === "personal" && plan.change !== "blocked") plan.change = "runtime";
  const digest = hash(["instructions", scope.ownerId, rep.id, scope.versionId,
    state.currentId, state.basisId, state.confirmation, rep.workspaceSequence, rep.publicationSequence,
    operation.mode, operation.mode === "personal" ? operation.owner : null,
    declarations(plan.basis.local, cache), plan.change, plan.merged.segments]);
  return { plan, state, digest, confirmed, online, patches: active.patches };
}

export const previewKey = (ownerId: string, previewId: string) =>
  ({ ownerId, operationId: "instructions:preview:" + previewId });

export function patchAdditions(patches: FrozenPatch[]) {
  return new Map(patches.map(p => [p.source === "builtin" ? p.skillPackId : p.releaseId, patchSuffix(p.layers)]));
}

export async function previewInstructions(tx: Tx, target: VersionScope, input: unknown, expectedRevision?: string,
  checkCapacity?: (prompt: string, additions: ReadonlyMap<string, string>) => void) {
  const request = requestSchema.parse(input);
  const ctx = await lock(tx, target);
  const { plan, digest, confirmed, online, patch, segments, patches } = await planChange(tx, ctx, request);
  if (expectedRevision !== undefined) {
    const source = request.mode === "shared" ? await ctx.drafts.owner() : await ctx.drafts.local();
    if (source.id !== expectedRevision) conflict();
  }
  const newerOwner = request.mode === "personal" && request.owner !== "latest"
    && !!plan.basis.owner && !!confirmed.owner && confirmed.owner.id !== (await ctx.drafts.owner()).id;
  const { change, merged } = plan;
  const previewId = change === "runtime" || change === "basis" ? randomUUID() : null;
  if (previewId) {
    checkCapacity?.(renderAgentsPrompt(segments), patchAdditions(patches));
    await tx.workspaceReceipt.create({ data: { ...previewKey(target.ownerId, previewId),
      requestDigest: digest, result: { request, links: basisLinks(target.versionId, plan.basis) } } });
  }
  return { change, previewId, text: patch?.text ?? merged.text, sources: patch ? [] : merged.sources,
    diagnostics: patch ? [] : merged.diagnostics, ...(patch ? { patchSelection: patch.pick } : {}),
    currentText: patch?.currentText ?? online.merged.text, newerOwner, ownerRevisionId: plan.basis.owner?.id ?? null };
}

const confirmationDigest = (scope: VersionScope, previewId: string) => hash([
  "confirm-instructions", scope.ownerId, scope.representativeId, scope.versionId, previewId,
]);

// A receipt describes a completed action. Verify the caller's current grant
// and the original target, but do not require that old release to still be live.
export async function replayInstructions(tx: Tx, scope: VersionScope, input: z.infer<typeof confirmation>) {
  const prior = await tx.workspaceReceipt.findUnique({
    where: { ownerId_operationId: { ownerId: scope.ownerId, operationId: input.operationId } },
  });
  if (!prior) return null;
  await lockManagedWorkspace(tx, scope.ownerId, scope.representativeId);
  if (prior.requestDigest !== confirmationDigest(scope, input.previewId)) conflict();
  const result = receipt.parse(prior.result);
  if (result.versionId !== scope.versionId || result.representativeId !== scope.representativeId) conflict();
  return result;
}

export async function confirmInstructions(tx: Tx, target: VersionScope, input: unknown,
  verify?: (prompt: string, skillPatches: ReadonlyMap<string, string>) => Promise<() => void>, cache?: AgentsParseCache) {
  const { operationId, previewId } = confirmation.parse(input);
  const ctx = await lock(tx, target);
  const { rep, scope } = ctx;
  const { ownerId, representativeId, versionId } = scope;
  const key = { ownerId, operationId };
  const requestDigest = confirmationDigest(scope, previewId);
  const prior = await replayInstructions(tx, scope, { operationId, previewId });
  if (prior) return prior;
  const preview = await tx.workspaceReceipt.findUnique({
    where: { ownerId_operationId: previewKey(ownerId, previewId) },
  });
  if (!preview) conflict();
  const { request, links } = reviewed.parse(preview.result);
  const { state, plan, digest, patches, segments } = await planChange(tx, ctx, request, cache);
  if (digest !== preview.requestDigest || plan.change === "none" || plan.change === "blocked") conflict();
  const additions = patchAdditions(patches);
  const assertFresh = await verify?.(renderAgentsPrompt(segments), additions);
  // A hidden change can leave the effective candidate identical. Always
  // commit the exact reviewed documents, never the newer unreviewed draft.
  // Reuse only the exact immutable documents read by this transaction.
  // Historical baselines still need the original published snapshot check.
  const sameBasis = !links.local.startsWith("legacy:") && links.versionId === versionId
    && links.local === plan.basis.local.id && links.owner === (plan.basis.owner?.id ?? null);
  const reviewedBasis = sameBasis ? plan.basis : await readLinks(tx, ctx, links);
  const basisId = await writeBasis(tx, ctx, reviewedBasis, patches, request.mode);
  const runtime = plan.change === "runtime";
  const snapshotId = runtime ? await writeSnapshot(tx, ctx, basisId, segments, patches, links.local.startsWith("legacy:")) : state.currentId;
  const moved = await tx.workspaceVersion.updateMany({
    where: { ...scope, currentId: state.currentId, confirmation: state.confirmation, basisId: state.basisId },
    data: { basisId, currentId: snapshotId, confirmation: { increment: 1 } },
  });
  if (moved.count !== 1) conflict();
  if (runtime) {
    const changed = await tx.representative.updateMany({
      where: { id: representativeId, ownerId, activeVersionId: versionId, workspaceSequence: rep.workspaceSequence,
        publicationSequence: rep.publicationSequence },
      data: { workspaceSequence: { increment: 1 } },
    });
    if (changed.count !== 1) conflict();
  }
  // The immutable receipt is also the audit link from old to new basis, even
  // when the runtime snapshot and both publication counters are unchanged.
  const result = receipt.parse({ versionId, representativeId, basisId, snapshotId, change: plan.change,
    previousSnapshotId: state.currentId, previousBasisId: state.basisId, confirmation: state.confirmation + 1,
    workspaceSequence: rep.workspaceSequence + Number(runtime), publicationSequence: rep.publicationSequence });
  await tx.workspaceReceipt.create({ data: { ...key, requestDigest, result } });
  assertFresh?.();
  return result;
}
