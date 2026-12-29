import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "./prisma";
import { grantSelect, matchesGrant, originalChecksum, originalSnapshot } from "./workbench-original-pins";
import { workbenchPublicationRestriction, WorkbenchPublicationConflict } from "./workbench-publication";
import { lockKnowledgeBindings } from "./knowledge-library";
import { lockEditor, WorkspaceEditorError } from "./workspace/editor";
import { withWorkspaceConfirmation } from "./workspace/confirmation";

type Tx = Prisma.TransactionClient;
type Target = { ownerId: string; representativeSlug: string; expectedVersionNumber?: number };
type Request = Target & { assetId: string; allow: boolean };
type Commit = Request & { previewId: string; operationId: string };
const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const conflict = (): never => { throw new WorkspaceEditorError("WORKSPACE_CONFLICT"); };
const key = (ownerId: string, operationId: string) => ({ ownerId_operationId: { ownerId, operationId } });
const reviewKey = (previewId: string) => "original:preview:" + previewId;
const result = z.strictObject({ allowed: z.boolean() });

async function load(tx: Tx, input: Target) {
  const { ownerId, representativeSlug: slug, expectedVersionNumber } = input;
  const rep = await tx.representative.findUnique({
    where: { slug, ownerId, lifecycleState: "PUBLISHED" },
    select: { id: true, workspaceSequence: true, workspaceAuthoritySequence: true,
      activeVersion: { select: { id: true, status: true, versionNumber: true, snapshot: true,
        downloadGrants: { select: grantSelect } } } },
  });
  const version = rep?.activeVersion;
  if (!rep || !version || version.status !== "PUBLISHED" ||
      (expectedVersionNumber !== undefined && expectedVersionNumber !== version.versionNumber)) return conflict();
  const parsed = originalSnapshot.safeParse(version.snapshot);
  if (!parsed.success) return conflict();
  const { knowledgeAssets, knowledgeSettings } = parsed.data;
  const links = await tx.knowledgeAssetRepresentative.findMany({
    where: { representativeId: rep.id, enabled: true, reviewStatus: "APPROVED",
      assetId: { in: knowledgeAssets.map(pin => pin.assetId) },
      asset: { ownerId, archivedAt: null, visibility: { in: ["PUBLIC_MATERIAL", "SELECTED_REPRESENTATIVES"] } } },
    select: { id: true, assetId: true, asset: { select: { title: true, originalFileName: true,
      status: true, checksum: true, processingVersion: true, sourceObjectChecksum: true,
      sourceObjectBucket: true, sourceObjectKey: true } } },
  });
  const files = knowledgeAssets.map(pin => {
    const link = links.find(row => row.assetId === pin.assetId);
    const asset = link?.asset;
    const matches = asset && pin.checksum === asset.checksum && pin.processingVersion === asset.processingVersion;
    const source = asset && originalChecksum(asset);
    const reason = !asset || !knowledgeSettings.files.some(f => f.id === pin.assetId) ? "文件已撤下或不再授权"
      : asset.status !== "READY" ? "文件尚未就绪"
      : !source || !pin.sourceObjectChecksum ? "缺少可核验的原件，请检查文件并重新发布知识"
      : !matches || source !== pin.sourceObjectChecksum ? "原件已变更，请先发布新版知识" : null;
    const allowed = version.downloadGrants.some(g => matchesGrant(pin, g, ownerId));
    return { pin, bindingId: link?.id, info: {
      id: pin.assetId, title: asset?.originalFileName || asset?.title || pin.assetId,
      available: reason === null, reason, allowed,
      processingVersion: pin.processingVersion, fingerprint: pin.sourceObjectChecksum?.slice(0, 12) ?? null,
    } };
  });
  return { files, version, rep };
}

export function listWorkbenchOriginals(input: Target) {
  return prisma.$transaction(async tx => (await load(tx, input)).files.map(f => f.info),
    { isolationLevel: "RepeatableRead" });
}

async function plan(tx: Tx, input: Request, representativeId: string) {
  if (input.allow && workbenchPublicationRestriction()) throw new WorkbenchPublicationConflict("当前环境尚未启用新版对外代理发布。");
  await lockKnowledgeBindings(tx, input.ownerId, representativeId, [input.assetId]);
  const { files, version, rep } = await load(tx, input);
  const file = files.find(f => f.pin.assetId === input.assetId);
  if (rep.id !== representativeId || !file || file.info.allowed === input.allow ||
      !file.pin.sourceObjectChecksum || (input.allow && !file.info.available)) return conflict();
  const grant = { ...file.pin, sourceObjectChecksum: file.pin.sourceObjectChecksum, representativeId,
    versionId: version.id, ownerId: input.ownerId };
  const requestDigest = digest(["original", grant, input.allow, file.bindingId, file.info.title,
    rep.workspaceSequence, rep.workspaceAuthoritySequence]);
  return { requestDigest, grant, title: file.info.title, versionNumber: version.versionNumber };
}

function transaction<T>(input: Request, fn: (tx: Tx, id: string) => Promise<T>) {
  const target = { slug: input.representativeSlug, ownerId: input.ownerId };
  return withWorkspaceConfirmation(target, tx => lockEditor(tx, target), (tx, rep) => fn(tx, rep.id));
}

export function reviewWorkbenchOriginal(input: Request) {
  return transaction(input, async (tx, id) => {
    const { requestDigest, grant, title, versionNumber } = await plan(tx, input, id);
    const previewId = randomUUID();
    await tx.workspaceReceipt.create({ data: { ownerId: input.ownerId, operationId: reviewKey(previewId),
      requestDigest, result: { representativeId: id, versionId: grant.versionId } } });
    return { previewId, versionNumber, title, processingVersion: grant.processingVersion,
      fingerprint: grant.sourceObjectChecksum.slice(0, 12), allow: input.allow };
  });
}

export function confirmWorkbenchOriginal(input: Commit) {
  const operationId = z.string().uuid().parse(input.operationId).toLowerCase();
  const { ownerId, assetId, allow, previewId } = input;
  return transaction(input, async (tx, representativeId) => {
    const requestDigest = digest(["original:confirm", ownerId, representativeId, assetId, allow, previewId]);
    const replay = await tx.workspaceReceipt.findUnique({ where: key(ownerId, operationId) });
    if (replay) return replay.requestDigest === requestDigest ? result.parse(replay.result) : conflict();
    const preview = await tx.workspaceReceipt.findUnique({ where: key(ownerId, reviewKey(previewId)) });
    const checked = await plan(tx, input, representativeId);
    if (!preview || preview.requestDigest !== checked.requestDigest) return conflict();
    if (allow) await tx.workbenchDownloadGrant.create({ data: checked.grant });
    else await tx.workbenchDownloadGrant.delete({ where: { representativeId_assetId: { representativeId, assetId } } });
    await tx.representative.update({ where: { id: representativeId, ownerId }, data: { workspaceAuthoritySequence: { increment: 1 } } });
    await tx.eventAudit.create({ data: { ownerId, representativeId, type: "REPRESENTATIVE_ORIGINAL_ACCESS_CHANGED",
      payload: { versionId: checked.grant.versionId, assetId, allow, operationId } } });
    await tx.workspaceReceipt.create({ data: { ownerId, operationId, requestDigest, result: { allowed: allow } } });
    return { allowed: allow };
  });
}
