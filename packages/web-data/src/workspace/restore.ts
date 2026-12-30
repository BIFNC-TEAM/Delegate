import { switchOriginalGrants } from "../workbench-original-pins";
import { isDeepStrictEqual } from "node:util";
import { knowledgeSettingsSchema } from "@delegate/domain/representative-knowledge-settings";
import { getOwnerRepresentativeBillingCatalog } from "../owner-billing-products";
import { lockKnowledgeBindings, refreshKnowledgeBindings, syncKnowledgeBindings } from "../knowledge-library";
import { ownerPermissionSelect } from "../owner-access";
import { publicationPricingIssue, workbenchGroupActivation, workbenchPublicationRestriction, WorkbenchPublicationConflict } from "../workbench-publication";
import { mergedAgentsText } from "./agents-merge";
import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";

import { indexClawHubPins } from "../clawhub-runtime-release";
import { prisma } from "../prisma";
import { runWithPrismaWriteConflictRetry } from "../prisma-write-conflict-retry";
import { applyReleasedAccess, canRestoreComputeCeiling } from "../representative-setup";
import { checkPublicationCapacity, refreshPinnedSkillPublication, validateSkillPublication } from "../skill-publication";
import { hasKnowledgeContent } from "./publication";
import { inheritanceSummary } from "./candidate";
import { historicalComposition, revision } from "./activation";
import { lockEditor, WorkspaceEditorError } from "./editor";
import { readWorkspacePin, type VersionScope } from "./history";
import { patchBody, patchSource, patchSuffix, type FrozenPatch } from "./patch-content";

type Tx = Prisma.TransactionClient;
const id = z.string().min(1).max(191);
const target = z.strictObject({ ownerId: id, representativeSlug: id, versionId: id });
export const restoreBody = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("preview"), snapshotId: id.optional() }),
  z.strictObject({ action: z.literal("confirm"), snapshotId: id.optional(), previewId: z.string().uuid(),
    operationId: z.string().uuid().toLowerCase() }),
]);
const preview = target.extend({ snapshotId: id.optional() });
const command = preview.extend({ previewId: z.string().uuid(), operationId: z.string().uuid().toLowerCase(), activatedBy: id });
type Request = z.infer<typeof preview>;
type Command = z.infer<typeof command>;
const result = z.strictObject({ id, representativeId: id, snapshotId: id, versionNumber: z.number().int(),
  change: z.enum(["version", "runtime", "basis", "none"]) });
export class RestoreUnavailable extends Error {
  constructor(readonly reason: "capability" | "asset" | "skill", readonly item?: string) {
    super("Restore unavailable");
  }
}

const asset = z.object({ assetId: id, checksum: z.string().min(1), processingVersion: z.number().int() });
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const key = (ownerId: string, operationId: string) => ({ ownerId, operationId });
const previewKey = (input: Request, token: string) => key(input.ownerId, "restore:preview:" + token);
const fingerprint = (input: Command) => digest(["restore:commit", input]);
function conflict(): never { throw new WorkspaceEditorError("WORKSPACE_CONFLICT"); }
function transaction<T>(work: (tx: Tx) => Promise<T>) {
  return runWithPrismaWriteConflictRetry(() => prisma.$transaction(work, {
    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  }), { retryDelayMs: 50 });
}

async function locked(tx: Tx, input: Request) {
  const { ownerId, representativeSlug: slug, versionId } = input;
  const rep = await lockEditor(tx, { ownerId, slug });
  return { ownerId, representativeId: rep.id, versionId };
}

export async function listRepresentativeRevisions(request: unknown) {
  const input = target.parse(request);
  return transaction(async tx => {
    const scope = await locked(tx, input);
    const state = await tx.workspaceVersion.findUnique({ where: scope, select: { publishedId: true, currentId: true, basisId: true } });
    if (!state) conflict();
    const rows = await tx.workspaceSnapshot.findMany({ where: scope, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, createdAt: true, basisId: true, basis: { select: { content: true } },
        _count: { select: { runs: true, files: true } } } });
    return rows.map(({ id, createdAt, basis, basisId, _count }) => {
      const info = revision.safeParse(basis.content);
      const source = info.success && info.data.versionId === scope.versionId ? info.data.origin ?? null : null;
      return { id, createdAt, source, runs: _count.runs, files: _count.files,
        published: id === state.publishedId, current: id === state.currentId,
        selectionChanged: id === state.currentId && basisId !== state.basisId };
    });
  });
}

// Verify all historical grants, including the exact bytes reviewed for each asset.
// New, unrelated grants cannot join the selection.
async function assetGrants(tx: Tx, scope: VersionScope, snapshot: Prisma.InputJsonObject) {
  const assets = z.array(asset).parse(snapshot.knowledgeAssets);
  if (!assets.length) return [];
  const links = await tx.knowledgeAssetRepresentative.findMany({
    where: { representativeId: scope.representativeId, enabled: true, reviewStatus: "APPROVED",
      assetId: { in: assets.map(a => a.assetId) }, asset: { ownerId: scope.ownerId,
        status: "READY", archivedAt: null, visibility: { in: ["SELECTED_REPRESENTATIVES", "PUBLIC_MATERIAL"] } } },
    select: { id: true, assetId: true, usageMode: true, asset: { select: {
      checksum: true, processingVersion: true, visibility: true, sourceObjectChecksum: true,
    } } },
  });
  const grants = new Map(links.map(link => [link.assetId, link]));
  if (grants.size !== assets.length || !await hasKnowledgeContent(tx, scope.ownerId, assets.map(a => a.assetId))) {
    throw new RestoreUnavailable("asset");
  }
  return assets.map(a => {
    const link = grants.get(a.assetId);
    if (!link || link.asset.checksum !== a.checksum || link.asset.processingVersion !== a.processingVersion) throw new RestoreUnavailable("asset");
    return [link.id, link.usageMode, link.asset.visibility, link.asset.sourceObjectChecksum];
  });
}

async function verifyLayers(tx: Tx, scope: VersionScope, snapshot: Prisma.InputJsonObject, patches: FrozenPatch[]) {
  const { builtin, pins, incomplete } = indexClawHubPins(snapshot);
  const skills = new Map([...builtin.filter(s => s.instructions), ...pins.values()].map(s => [s.id, s]));
  if (incomplete || skills.size !== patches.length) conflict();
  if (!patches.length) return;
  const releases = await tx.workspaceSkillRelease.findMany({ where: {
    id: { in: patches.map(p => p.releaseId) }, status: { in: ["INSTALLED", "SUPERSEDED"] },
    install: { ownerId: scope.ownerId },
  }, select: { id: true, installId: true, version: true, contentDigest: true, instructionsSha256: true,
    registryTrustEligible: true, signatureStatus: true, approvalRequest: { select: { status: true } },
    install: { select: { skillPackId: true, status: true } } } });
  const byRelease = new Map(releases.map(r => [r.id, r]));
  const layers = patches.flatMap(p => p.layers.map(layer => ({ ...layer,
    liveStream: patchSource({ ownerId: scope.ownerId, installId: p.installId }, scope.representativeId, layer.scope, p.releaseId).stream,
    ...patchSource({ ownerId: scope.ownerId, installId: p.installId }, scope.representativeId, layer.scope) })));
  const docs = layers.length ? await tx.workspaceRevision.findMany({ where: { ownerId: scope.ownerId,
    id: { in: layers.map(l => l.revisionId) } }, select: {
      id: true, stream: true, representativeId: true, patchInstallId: true, content: true,
    } }) : [];
  const byId = new Map(docs.map(d => [d.id, d]));
  for (const layer of layers) {
    const row = byId.get(layer.revisionId);
    if (!row || (row.stream !== layer.stream && row.stream !== layer.liveStream) || row.representativeId !== layer.representativeId ||
      row.patchInstallId !== layer.patchInstallId || patchBody.parse(row.content).text !== layer.text) conflict();
  }
  for (const p of patches) {
    const r = byRelease.get(p.releaseId);
    const s = skills.get(p.skillPackId);
    if (!r || r.install.status === "ARCHIVED" || !r.registryTrustEligible || r.signatureStatus === "INVALID" ||
      (r.approvalRequest && r.approvalRequest.status !== "APPROVED")) throw new RestoreUnavailable("skill", p.slug);
    if (!s || s.source !== p.source || r.installId !== p.installId || r.install.skillPackId !== p.skillPackId ||
      r.version !== p.version || s.version !== p.version || s.slug !== p.slug ||
      (p.source === "builtin" ? "sha256:" + r.instructionsSha256 !== p.sourceDigest :
        s.releaseId !== p.releaseId || r.contentDigest !== p.sourceDigest)) conflict();
  }
}

function record(value: Prisma.JsonValue): Prisma.InputJsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) conflict();
  return value as Prisma.InputJsonObject;
}

async function plan(tx: Tx, scope: VersionScope, input: Request) {
  const { representativeId, ownerId, versionId } = scope;
  const rep = await tx.representative.findUniqueOrThrow({ where: { id: representativeId, ownerId },
    select: { id: true, ownerId: true, lifecycleState: true, activeVersionId: true, displayName: true,
      owner: { select: ownerPermissionSelect },
      workspaceAuthoritySequence: true, computeEnabled: true, publicMode: true,
      roleSummary: true, languages: true, tone: true, handoffPrompt: true, workspaceSequence: true, publicationSequence: true,
      activeVersion: { select: { snapshot: true, workspaceVersion: { select: { confirmation: true, currentId: true, basisId: true } } } } },
  });
  if (!rep.activeVersion || !rep.activeVersionId || rep.lifecycleState !== "PUBLISHED") conflict();
  const state = await tx.workspaceVersion.findUnique({ where: scope,
    select: { basisId: true, confirmation: true, publishedId: true, currentId: true, version: {
      select: { status: true, versionNumber: true, snapshot: true } } } });
  if (!state || state.version.status !== "PUBLISHED") conflict();
  const snapshot = record(state.version.snapshot);
  const current = record(rep.activeVersion.snapshot);
  const workbench = rep.id.startsWith("onboarding-") || !!snapshot.knowledgeSettings;
  let bindings;
  let groupActivation;
  let catalog;
  if (workbench) {
    const restriction = workbenchPublicationRestriction();
    if (restriction) throw new WorkbenchPublicationConflict(restriction);
    const settings = knowledgeSettingsSchema.safeParse(snapshot.knowledgeSettings);
    if (!settings.success || typeof snapshot.publicMode !== "boolean" ||
        !Object.hasOwn(workbenchGroupActivation, String(snapshot.groupActivation))) {
      throw new WorkbenchPublicationConflict("此版本缺少有效的渠道配置。");
    }
    groupActivation = workbenchGroupActivation[snapshot.groupActivation as keyof typeof workbenchGroupActivation];
    const knowledge = record(snapshot.knowledge as Prisma.JsonValue);
    if (!isDeepStrictEqual(knowledge.serviceBoundaries, { version: 1, boundaries: settings.data.boundaries }))
      throw new WorkbenchPublicationConflict("此版本缺少匹配的服务边界，请重新发布。");
    const pins = new Set(z.array(asset).parse(snapshot.knowledgeAssets).map(pin => pin.assetId));
    if (pins.size !== settings.data.files.length || settings.data.files.some(file => !pins.has(file.id)))
      throw new RestoreUnavailable("asset");
    if (versionId !== rep.activeVersionId) {
      const selected = [...pins];
      // Recheck the exact live grants below under the same locks as a binding edit.
      const affected = await lockKnowledgeBindings(tx, ownerId, representativeId, selected);
      // Review also covers links that this switch would remove. Direct edits
      // to those grants do not necessarily advance the workspace sequence.
      const reviewed = await tx.knowledgeAssetRepresentative.findMany({
        where: { representativeId }, orderBy: { assetId: "asc" },
        select: { id: true, assetId: true, enabled: true, reviewStatus: true, usageMode: true,
          downloadGrants: { select: { versionId: true, sourceObjectChecksum: true, processingVersion: true, checksum: true } } },
      });
      bindings = { selected, affected, reviewed };
    }
    catalog = await getOwnerRepresentativeBillingCatalog(input, tx);
    const issue = publicationPricingIssue(catalog, rep.owner);
    if (issue) throw new WorkbenchPublicationConflict(issue, "publication_price_conflict");
  }
  const switching = versionId !== rep.activeVersionId;
  if (switching && (((!current.publicMode || !rep.publicMode) && snapshot.publicMode) ||
      (!rep.computeEnabled && record(snapshot.compute as Prisma.JsonValue).enabled) ||
      !canRestoreComputeCeiling(current.compute, snapshot.compute))) throw new RestoreUnavailable("capability");
  const snapshotId = input.snapshotId ?? state.publishedId;
  const pin = await readWorkspacePin(tx, { ...scope, snapshotId });
  const legacy = record(pin.content).format === "legacy";
  if (legacy && state.publishedId !== snapshotId) conflict();
  const composition = legacy ? null : await historicalComposition(tx, scope, snapshotId, rep);
  const patches = composition?.patches ?? [];
  if (!legacy) await verifyLayers(tx, scope, snapshot, patches);
  const grants = await assetGrants(tx, scope, snapshot);
  const change = switching ? "version" : state.currentId !== snapshotId ? "runtime" :
    state.basisId !== pin.basisId ? "basis" : "none";
  const revision = result.parse({ id: versionId, representativeId, snapshotId, versionNumber: state.version.versionNumber, change });
  const reviewDigest = digest(["restore:preview", scope, snapshotId, pin.basisId, rep.activeVersionId, rep.publicationSequence,
    rep.workspaceSequence, rep.workspaceAuthoritySequence, rep.computeEnabled, rep.publicMode, rep.activeVersion.workspaceVersion, state.currentId, state.confirmation, state.basisId, grants,
    ...(catalog ? [catalog] : []), ...(bindings ? [bindings.reviewed] : [])]);
  const validation = { ownerId, representativeId, snapshot, pinned: true, agentsPrompt: composition?.prompt ?? "",
    skillPatches: new Map(patches.map(p => [p.source === "builtin" ? p.skillPackId : p.releaseId, patchSuffix(p.layers)])) };
  return { state, rep, revision, reviewDigest, workbench, bindings, groupActivation, basisId: pin.basisId, validation, composition };
}

export async function previewRepresentativeRestore(request: unknown) {
  const input = preview.parse(request);
  return transaction(async tx => {
    const scope = await locked(tx, input);
    const p = await plan(tx, scope, input);
    await checkPublicationCapacity(tx, p.validation);
    const previewId = randomUUID();
    await tx.workspaceReceipt.create({ data: { ...previewKey(input, previewId), requestDigest: p.reviewDigest, result: p.revision } });
    return { ...p.revision, previewId, published: p.state.publishedId === p.revision.snapshotId,
      text: p.composition ? mergedAgentsText(p.composition.segments) : null,
      selection: p.composition?.basis.local.selection ?? null,
      inheritance: p.composition ? inheritanceSummary(p.composition.basis.local) : [],
      patches: p.composition?.patches.map(p => ({ slug: p.slug, version: p.version, useOwner: p.useOwner,
        useLocal: p.useLocal, layers: p.layers.map(({ scope, text }) => ({ scope, text })) })) ?? [] };
  });
}

export async function activateRepresentativeVersion(request: unknown) {
  const input = command.parse(request);
  if (input.ownerId !== input.activatedBy) conflict();
  const { ownerId, versionId, representativeSlug, operationId } = input;
  const receiptKey = key(ownerId, operationId);
  const replay = async (tx: Tx, scope: VersionScope) => {
    const receipt = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: receiptKey } });
    if (!receipt) return null;
    if (receipt.requestDigest !== fingerprint(input)) conflict();
    const saved = result.parse(receipt.result);
    if (saved.representativeId !== scope.representativeId || saved.id !== versionId) conflict();
    return saved;
  };
  // Never hold a database lock during a registry request. Under the second
  // lock recheck the preview, authorizations and exact release identities.
  const first = await transaction(async tx => {
    const scope = await locked(tx, input);
    const saved = await replay(tx, scope);
    if (saved) return { saved };
    const review = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: previewKey(input, input.previewId) } });
    if (!review) conflict();
    const prior = result.parse(review.result);
    if (prior.representativeId !== scope.representativeId || prior.id !== versionId ||
      (input.snapshotId && prior.snapshotId !== input.snapshotId)) conflict();
    const version = await tx.representativeVersion.findUniqueOrThrow({
      where: { id: versionId, representativeId: scope.representativeId }, select: { snapshot: true },
    });
    return { scope, snapshot: version.snapshot };
  });
  if (first.saved) return first.saved;
  const checked = await refreshPinnedSkillPublication({ ...first.scope, snapshot: first.snapshot });
  return transaction(async tx => {
    const scope = await locked(tx, input);
    const prior = await replay(tx, scope);
    if (prior) return prior;
    if (!input.snapshotId && await tx.workspaceSnapshot.count({ where: scope }) !== 1) conflict();
    const p = await plan(tx, scope, input);
    const review = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: previewKey(input, input.previewId) } });
    if (!review || review.requestDigest !== p.reviewDigest) conflict();
    const { rep, revision, state } = p;
    const fresh = await validateSkillPublication(tx, { ...p.validation, checked, representativeSlug, activeVersionId: rep.activeVersionId });
    if (revision.change !== "none") {
      const moved = await tx.workspaceVersion.updateMany({
        where: { ...scope, currentId: state.currentId, confirmation: state.confirmation, basisId: state.basisId },
        data: { currentId: revision.snapshotId, basisId: p.basisId, confirmation: { increment: 1 } },
      });
      if (moved.count !== 1) conflict();
      if (revision.change === "version") {
        if (p.bindings) {
          // assetGrants has already rejected every missing or revoked pin. Only
          // remove surplus links, without converting the usage of retained ones.
          const changed = await syncKnowledgeBindings(tx, ownerId, { id: rep.id, slug: representativeSlug },
            p.bindings.selected, p.bindings.affected);
          await switchOriginalGrants(tx, { representativeId: rep.id, ownerId, versionId,
            snapshot: p.validation.snapshot, restoringFrom: rep.activeVersionId! });
          await refreshKnowledgeBindings(tx, ownerId, changed);
        }
        await applyReleasedAccess(tx, rep.id, ownerId, p.validation.snapshot, true);
        // A restore has no new owner consent for a workbench sync. Keep the
        // version-specific authorization flow separate from switching access.
        const syncJob = p.workbench ? null : await tx.representativeContextSync.create({ data: {
          representativeId: rep.id, requestedVersionId: versionId, trigger: "activate", requestedByOwnerId: ownerId,
          status: "queued", itemCount: 0, attemptCount: 0, availableAt: new Date(), startedAt: new Date(),
        } });
        await tx.representative.update({ where: { id: rep.id, ownerId }, data: {
          activeVersionId: versionId, workspaceSequence: { increment: 1 }, openvikingLastSyncJobId: syncJob?.id ?? null,
          ...(p.workbench ? { openvikingAutoRecall: false } : {}),
          ...(p.groupActivation ? { groupActivation: p.groupActivation, openvikingLastSyncItemCount: 0 } : {}),
          openvikingLastSyncStatus: syncJob ? "queued" : "disabled", openvikingLastSyncError: null,
        } });
      } else if (revision.change === "runtime") {
        await tx.representative.update({ where: { id: rep.id, ownerId }, data: { workspaceSequence: { increment: 1 } } });
      }
      await tx.eventAudit.create({ data: { ownerId, representativeId: rep.id, type: "REPRESENTATIVE_VERSION_ACTIVATED",
        payload: { kind: "representative_version_activated", versionId, snapshotId: revision.snapshotId,
          previousVersionId: rep.activeVersionId, previousSnapshotId: rep.activeVersion?.workspaceVersion?.currentId ?? null,
          previousBasisId: rep.activeVersion?.workspaceVersion?.basisId ?? null, basisId: p.basisId, change: revision.change },
      } });
    }
    await tx.workspaceReceipt.create({ data: { ...receiptKey, requestDigest: fingerprint(input), result: revision } });
    fresh();
    return revision;
  });
}
