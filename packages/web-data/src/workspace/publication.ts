import { knowledgeSettingsSchema } from "@delegate/domain/representative-knowledge-settings";
import { grantSelect, matchesGrant, originalPin } from "../workbench-original-pins";
import { createHash, randomUUID } from "node:crypto";
import { agentBehaviorSchema, isAgentBehaviorSupportedByV2 } from "@delegate/domain";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { type Composition, publicationBaseline } from "./activation";
import { declarations, planAgents } from "./candidate";
import { agentsSwitch } from "./agents-parser";
import { AgentsParseCache, mergedAgentsText, renderAgentsPrompt } from "./agents-merge";
import { draftSources, lockEditor, WorkspaceEditorError } from "./editor";
import { collectPublicationPatches } from "./patch-snapshot";
import { patchSuffix, lastPublishedLayers } from "./patch-content";
import { withWorkspaceConfirmation } from "./confirmation";
import type { OwnerBillingCatalog } from "../owner-billing-products";
import { initialization } from "./skill-defaults";

const id = z.string().min(1).max(191);
const fields = {
  authorizeKnowledgeSync: z.boolean().optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
  expectedLatestVersion: z.number().int().nonnegative().optional(),
  expectedActiveVersion: z.number().int().nonnegative().optional(),
  expectedOwnerName: z.string().max(200).optional(),
  owner: z.literal("latest").optional(), mode: z.enum(["full", "knowledge"]), changeSummary: z.string().trim().max(1000).default("") };
const reviewFields = z.strictObject({ ...fields, action: z.literal("preview") });
const commitFields = z.strictObject({ ...fields, action: z.literal("confirm"),
  previewId: z.string().uuid(), operationId: z.string().uuid().toLowerCase() });
const target = { representativeSlug: id, ownerId: id };
function validMode(input: z.output<typeof reviewFields> | Omit<z.output<typeof reviewFields>, "action">) {
  return input.mode === "full" || (input.owner === undefined && input.authorizeKnowledgeSync === undefined &&
    input.expectedOwnerName === undefined && input.expectedRevision === undefined &&
    input.expectedActiveVersion === undefined && input.expectedLatestVersion === undefined);
}
export const reviewBody = reviewFields.refine(validMode);
export const commitBody = commitFields.refine(validMode);
export const reviewRequest = reviewFields.omit({ action: true }).extend(target).refine(validMode);
export const commitRequest = commitFields.omit({ action: true }).extend({ ...target, publishedBy: id }).refine(validMode);
type Input = z.output<typeof reviewRequest>;
type Commit = z.output<typeof commitRequest>;
type Tx = Prisma.TransactionClient;
type Snapshot = Prisma.InputJsonObject;
const reviewed = z.strictObject({ representativeId: id, local: id, owner: id.nullable() });
const completed = z.strictObject({ representativeId: id, versionId: id, snapshotId: id });
const previewKey = (ownerId: string, previewId: string) => ({ ownerId, operationId: "publication:preview:" + previewId });
export class PublicationReviewError extends WorkspaceEditorError {
  constructor(readonly reason: "knowledge_unchanged" | "knowledge_not_ready" | "full_release_required" | "answer_policy_unsupported") {
    super("WORKSPACE_CONFLICT");
  }
}
export function supportsPublicationPolicy(value: unknown): boolean {
  // Absence is valid for legacy representatives. Never default a malformed policy.
  if (value == null) return true;
  const policy = agentBehaviorSchema.safeParse(value);
  return policy.success && isAgentBehaviorSupportedByV2(policy.data);
}
function conflict(): never { throw new WorkspaceEditorError("WORKSPACE_CONFLICT"); }

function json(value: unknown) {
  return JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
}
const hash = (value: unknown) => createHash("sha256").update(json(value)).digest("hex");
function object(value: unknown): Snapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) conflict();
  return value as Snapshot;
}
function items(value: unknown) {
  if (!Array.isArray(value)) conflict();
  return value;
}
function publicKnowledge(snapshot: Snapshot) {
  const knowledge = object(snapshot.knowledge ?? {});
  const settings = snapshot.knowledgeSettings && knowledgeSettingsSchema.parse(snapshot.knowledgeSettings);
  return { faq: items(knowledge.faq ?? []), materials: items(knowledge.materials ?? []),
    knowledgeAssets: items(snapshot.knowledgeAssets ?? []),
    ...(settings ? { featuredFaqIds: settings.featuredFaqIds, faqSources: settings.faqSources ?? {}, files: settings.files } : {}) };
}

function describeKnowledge(snapshot: Snapshot, titles: Map<string | null, string | null>) {
  const data = publicKnowledge(snapshot);
  const originalIds = new Set(data.knowledgeAssets.flatMap(asset => {
    const pin = object(asset);
    return pin.sourceObjectChecksum ? [pin.assetId] : [];
  }));
  return { ...data, ...(data.files ? { files: data.files.map(file => ({
    ...file, title: titles.get(file.id) ?? file.id, originalAvailable: originalIds.has(file.id),
  })) } : {}) };
}

// Only selected knowledge metadata comes from the draft. File identity comes
// from approved bindings. A saved toggle cannot reauthorize a replaced source.
function selectedKnowledge(rep: Rep, draft: Snapshot, pinned: boolean,
  grants: Array<Prisma.WorkbenchDownloadGrantGetPayload<{select: typeof grantSelect}>>) {
  if (!draft.knowledgeSettings) return draft;
  const parsed = knowledgeSettingsSchema.safeParse(draft.knowledgeSettings);
  if (!parsed.success) conflict();
  const settings = parsed.data;
  const faq = items(object(draft.knowledge).faq);
  const ids = new Set(faq.flatMap(item => {
    const row = object(item);
    return row.kind === "faq" && typeof row.id === "string" && typeof row.title === "string" &&
      typeof row.summary === "string" && row.summary.trim() ? [row.id] : [];
  }));
  if ([...settings.featuredFaqIds, ...Object.keys(settings.faqSources ?? {})].some(id => !ids.has(id))) conflict();
  const files = z.array(originalPin).parse(draft.knowledgeAssets).map(pin => {
    const requested = settings.files.some(f => f.id === pin.assetId && f.allowDownload);
    const continuing = grants.some(g => matchesGrant(pin, g, rep.ownerId));
    return { id: pin.assetId, allowDownload: pinned ? continuing
      : requested && !!pin.sourceObjectChecksum && (!rep.activeVersionId || continuing) };
  });
  return { ...draft, knowledgeSettings: { ...settings, files } };
}

export function replacePublicKnowledge(active: Snapshot, draft: Snapshot) {
  const old = publicKnowledge(active);
  const next = publicKnowledge(draft);
  if (json(old) === json(next)) throw new PublicationReviewError("knowledge_unchanged");
  if (!!active.knowledgeSettings !== !!draft.knowledgeSettings) conflict();
  const settings = active.knowledgeSettings ? { knowledgeSettings: {
    ...object(active.knowledgeSettings), featuredFaqIds: next.featuredFaqIds!, faqSources: next.faqSources!, files: next.files!,
  } } : {};
  return { ...active, ...settings, knowledge: { ...object(active.knowledge ?? {}), faq: next.faq, materials: next.materials },
    knowledgeAssets: next.knowledgeAssets };
}

// Match the publication trigger without transferring full extracted documents
// into a preview. An approved metadata row alone cannot supply a knowledge pin.
export async function knowledgeContentIds(tx: Tx, ownerId: string, assetIds: string[]) {
  if (!assetIds.length) return new Set<string>();
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM "KnowledgeAsset"
    WHERE "ownerId" = ${ownerId} AND id = ANY(${assetIds}::text[])
      AND btrim(COALESCE("extractedText", '')) <> '' AND "checksum" ~ '^[0-9a-f]{64}$'
  `;
  return new Set(rows.map(row => row.id));
}

export async function hasKnowledgeContent(tx: Tx, ownerId: string, assetIds: string[]) {
  return (await knowledgeContentIds(tx, ownerId, assetIds)).size === assetIds.length;
}

type PublicationTarget = Pick<Awaited<ReturnType<typeof lockEditor>>, "id" | "lifecycleState" | "activeVersionId">;

export function checkPublicationTarget(rep: PublicationTarget) {
  if (!rep.activeVersionId && rep.lifecycleState === "DRAFT") throw new WorkspaceEditorError("WORKSPACE_SETUP_INCOMPLETE");
  if (rep.activeVersionId ? rep.lifecycleState !== "PUBLISHED" : !["CONFIGURING", "READY"].includes(rep.lifecycleState)) conflict();
}

export function publicationTransaction<T>(input: Input, work: (tx: Tx, rep: PublicationTarget) => Promise<T>) {
  const target = { slug: input.representativeSlug, ownerId: input.ownerId };
  return withWorkspaceConfirmation(target, tx => lockEditor(tx, target), work, { retryDelayMs: 50 });
}

export async function lockPublication(tx: Tx, input: Input): Promise<PublicationTarget> {
  const rep = await lockEditor(tx, { slug: input.representativeSlug, ownerId: input.ownerId });
  checkPublicationTarget(rep);
  const name = "workspace:edit:" + rep.ownerId;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
  return rep;
}

type Rep = Awaited<ReturnType<typeof lockEditor>> & { workspaceSequence: number; publicationSequence: number; workspaceAuthoritySequence: number; computeEnabled: boolean; publicMode: boolean };
// Delivery channel status is live, and the knowledge source version is
// provenance. Neither alone is a reason to publish a new representative.
function versionedFields({ channels: _channels, knowledgeBaseVersionId: _base, ...fields }: Snapshot) {
  return fields;
}

export async function publicationPlan(tx: Tx, input: Input, rep: Rep, draft: Snapshot, assetGrants: string[][],
  review: { signature: string; titles: { id: string; title: string }[]; draftIdentity: string }, catalog?: OwnerBillingCatalog) {
  const scope = { ownerId: rep.ownerId, representativeId: rep.id };
  const active = rep.activeVersionId ? await tx.representativeVersion.findUniqueOrThrow({
    where: { id: rep.activeVersionId, representativeId: rep.id, status: "PUBLISHED" }, select: { snapshot: true },
  }) : null;
  let prior = active ? object(active.snapshot) : null;
  // An Owner can withdraw or authorize one original after publication.
  // Compare the draft to the effective grants, never the historical toggle.
  const grants = prior?.knowledgeSettings && rep.activeVersionId ? await tx.workbenchDownloadGrant.findMany({
    where: { representativeId: rep.id, versionId: rep.activeVersionId, ownerId: rep.ownerId }, select: grantSelect,
  }) : [];
  if (prior?.knowledgeSettings) {
    const files = publicKnowledge(prior).files ?? [];
    const pins = z.array(originalPin).parse(prior.knowledgeAssets);
    prior = { ...prior, knowledgeSettings: { ...object(prior.knowledgeSettings), files: files.map(({ id }) => ({
      id, allowDownload: pins.some(pin => pin.assetId === id && grants.some(g => matchesGrant(pin, g, rep.ownerId))),
    })) } };
  }
  const current = rep.activeVersionId ? await publicationBaseline(tx, { ...scope, versionId: rep.activeVersionId }, input.mode) : null;
  const pinned = input.mode === "knowledge";
  if (pinned && input.owner) conflict();
  draft = selectedKnowledge(rep, draft, pinned, grants);
  let newerOwner = false;
  const cache = new AgentsParseCache();
  let composition: Composition;
  let snapshot: Snapshot;
  if (pinned) {
    if (!current || !prior) conflict();
    if (!supportsPublicationPolicy(prior.agentBehavior)) throw new PublicationReviewError("answer_policy_unsupported");
    if (json(publicKnowledge(prior)) === json(publicKnowledge(draft)) &&
      review.draftIdentity !== (object(prior.knowledge ?? {}).identitySummary ?? "")) {
      throw new PublicationReviewError("full_release_required");
    }
    snapshot = { ...replacePublicKnowledge(prior, draft), knowledgeBaseVersionId: rep.activeVersionId };
    composition = current.composition;
  } else {
    const sources = draftSources(tx, rep);
    const confirmed = current?.composition.basis ?? null;
    const retain = !!confirmed?.owner && !input.owner;
    const plan = await planAgents({ mode: "personal", owner: retain ? "confirmed" : "latest" }, confirmed, sources, cache);
    if (input.owner && !plan.basis.owner) conflict();
    newerOwner = retain && !!plan.basis.owner && plan.basis.owner.id !== (await sources.owner()).id;
    if (!plan.merged.ok || plan.basis.local.id.startsWith("initial-")) conflict();
    const accessChange = rep.publicMode !== draft.publicMode || rep.computeEnabled !== object(draft.compute).enabled;
    if (current && prior && !accessChange && json(versionedFields(prior)) === json(versionedFields(draft))) {
      throw new WorkspaceEditorError("WORKSPACE_NO_RELEASE_CHANGE");
    }
    snapshot = draft;
    composition = { basis: plan.basis, segments: plan.merged.segments,
      patches: await collectPublicationPatches(tx, scope, snapshot) };
  }
  const { basis, segments, patches } = composition;
  const initial = !active && await tx.representativeSkillInitialization.findUnique({ where: scope, select: { content: true } });
  const skipped = initial ? initialization.parse(initial.content).filter(i => i.reason) : [];
  // A confirmation cannot change the reviewed signature, file titles,
  // retrieval consent or catalog after its preview.
  const { authorizeKnowledgeSync, expectedRevision, expectedLatestVersion, expectedActiveVersion, expectedOwnerName } = input;
  // The catalog label follows the editable draft. Knowledge corrections must
  // stay valid when only that label or an unrelated draft revision changes.
  const guards = catalog ? [pinned ? {
    catalog: { ...catalog, representative: { ...catalog.representative, name: undefined } },
    authorizeKnowledgeSync: authorizeKnowledgeSync === true,
  } : { catalog, authorizeKnowledgeSync, expectedRevision, expectedLatestVersion, expectedActiveVersion, expectedOwnerName }] : [];
  // A knowledge correction preserves the published creator even when the
  // account has since been renamed.
  const pinnedName = pinned && prior ? object(prior.identity ?? {}).ownerName : null;
  if (typeof pinnedName === "string") review = { ...review, signature: pinnedName };
  const digest = hash(["publication", input.mode, input.owner ?? null, input.changeSummary, scope, rep.activeVersionId, rep.workspaceSequence,
    rep.publicationSequence, rep.workspaceAuthoritySequence, rep.computeEnabled, rep.publicMode, current?.basisId, current?.currentId, current?.confirmation, snapshot, assetGrants, review.signature, review.titles,
    declarations(basis.local, cache), segments, patches.map(p => [p.digest, p.useOwner, p.useLocal]), skipped, ...guards]);
  const agentsPrompt = renderAgentsPrompt(segments);
  const skillPatches = new Map(patches.map(p => [p.source === "builtin" ? p.skillPackId : p.releaseId, patchSuffix(p.layers)]));
  return { snapshot, composition, newerOwner, digest, review, previousVersionId: rep.activeVersionId, agentsPrompt, skillPatches, pinned, scope, skipped, prior };
}
type Plan = Awaited<ReturnType<typeof publicationPlan>>;

function fileState(file: { text: string } | null, selected: boolean): "unselected" | "off" | "on" | "empty" {
  if (!file || !selected) return "unselected";
  if (!agentsSwitch(file.text)) return "off";
  return file.text.slice(3).trim() ? "on" : "empty";
}

export async function writeReview(tx: Tx, plan: Plan, input: Input) {
  const { composition, snapshot, scope, prior } = plan;
  const previousResources = plan.previousVersionId && prior && publicKnowledge(prior).knowledgeAssets.length
    ? await tx.representativeVersionResource.findMany({
      where: { representativeId: scope.representativeId, publishedVersionId: plan.previousVersionId, knowledgeAssetId: { not: null } },
      select: { knowledgeAssetId: true, citationTitle: true },
    }) : [];
  const previousTitles = new Map(previousResources.map(r => [r.knowledgeAssetId, r.citationTitle]));
  const nextTitles = new Map(plan.review.titles.map(t => [t.id, t.title]));
  function describe(version: Snapshot, titles: Map<string | null, string | null>) {
    const knowledge = describeKnowledge(version, titles);
    const identity = object(version.identity ?? {});
    const summary = object(version.knowledge ?? {}).identitySummary;
    return { ...knowledge, name: String(identity.displayName ?? ""), summary: typeof summary === "string" ? summary : "",
      knowledgeAssets: knowledge.knowledgeAssets.map(raw => {
        const pin = object(raw);
        const id = String(pin.assetId);
        return { assetId: id, title: titles.get(id) ?? null, processingVersion: Number(pin.processingVersion), checksum: String(pin.checksum) };
      }) };
  }
  const previewId = randomUUID();
  const { local, owner } = composition.basis;
  const bySkill = new Map(composition.patches.map(p => [p.skillPackId, p]));
  const adopted = input.mode === "full" && prior
    ? await lastPublishedLayers(tx, scope, new Map(composition.patches.map(p => [p.installId, p])))
    : null;
  await tx.workspaceReceipt.create({ data: { ...previewKey(scope.ownerId, previewId), requestDigest: plan.digest,
    result: { representativeId: scope.representativeId, local: local.id, owner: owner?.id ?? null } } });
  return { previewId, mode: input.mode, text: mergedAgentsText(composition.segments),
    newerOwner: plan.newerOwner, latestOwner: input.owner === "latest",
    files: { owner: fileState(owner, local.selection.owner), representative: fileState(local, local.selection.representative) },
    skills: items(snapshot.skills).map(raw => {
      const skill = object(raw);
      const patch = bySkill.get(String(skill.id));
      const previous = patch && adopted?.get(patch.installId);
      const additions = patch?.layers.map(({ scope, text }) => ({ scope, text })) ?? [];
      const comparison = previous && (previous.version !== skill.version || json(previous.layers) !== json(additions))
        ? previous : null;
      return { slug: String(skill.slug), version: String(skill.version), additions, comparison,
        selection: patch ? { owner: patch.useOwner, representative: !!patch.useLocal } : null };
    }), skipped: plan.skipped.map(({ displayName, reason }) => ({ displayName, reason })),
    access: input.mode === "full" ? { publicMode: snapshot.publicMode === true, compute: object(snapshot.compute).enabled === true } : null,
    signature: plan.review.signature,
    before: prior ? describe(prior, previousTitles) : null, after: describe(snapshot, nextTitles) };
}

export async function verifyReview(tx: Tx, plan: Plan, input: Pick<Commit, "ownerId" | "previewId">) {
  const row = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: previewKey(input.ownerId, input.previewId) } });
  if (!row || row.requestDigest !== plan.digest) conflict();
  const saved = reviewed.parse(row.result);
  if (saved.representativeId !== plan.scope.representativeId) conflict();
  return { local: saved.local, owner: saved.owner };
}
const receiptKey = ({ ownerId, operationId }: Commit) => ({ ownerId, operationId });
const fingerprint = (input: Commit) => hash(["publication-confirm", input]);
export async function priorPublication(tx: Tx, input: Commit, representativeId: string) {
  const row = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: receiptKey(input) } });
  if (!row) return null;
  if (row.requestDigest !== fingerprint(input)) conflict();
  const result = completed.parse(row.result);
  if (result.representativeId !== representativeId) conflict();
  return tx.representativeVersion.findUniqueOrThrow({ where: {
    representativeId, id: result.versionId, workspaceVersion: { publishedId: result.snapshotId },
  } });
}
export async function recordPublication(tx: Tx, input: Commit, representativeId: string, versionId: string, snapshotId: string) {
  await tx.workspaceReceipt.create({ data: { ...receiptKey(input), requestDigest: fingerprint(input),
    result: { representativeId, versionId, snapshotId } } });
}
