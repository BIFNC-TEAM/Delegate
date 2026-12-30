import { patchText as text, patchBody as body, patchSource as source, selectedPatchLayers, lastPublishedLayers } from "./patch-content";
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../prisma";
import { publicationBaseline } from "./activation";
import { livePatchSources, planPatch } from "./patch-change";
import { inspectDefaultInstalls, inspectPinnedPatch } from "./default-eligibility";
import { managedRepresentative, SkillSetupError } from "./skill-defaults";

type Tx = Prisma.TransactionClient;
type Target = { ownerId: string; slug: string; installId: string };
type Scope = "owner" | "representative";
const onlineVersionId = z.string().min(1).max(191).optional();
const query = z.union([
  z.strictObject({ onlineVersionId, scope: z.literal("preview") }),
  z.strictObject({ onlineVersionId, scope: z.enum(["owner", "representative"]), before: z.coerce.number().int().positive().optional() }),
]);
const common = { text, onlineVersionId, operationId: z.string().uuid(), releaseId: z.string().min(1),
  expectedRevision: z.string().min(1).nullable() };
const submission = z.discriminatedUnion("scope", [
  z.strictObject({ ...common, scope: z.literal("owner") }),
  z.strictObject({ ...common, scope: z.literal("representative"),
    expectedChoice: z.number().int().nonnegative(), useLocal: z.boolean().optional(), useOwner: z.boolean().optional() }),
]);
const result = z.strictObject({ revisionId: z.string().nullable() });

async function authorize(tx: Tx, target: Target, versionId?: string) {
  const { ownerId, installId } = target;
  const { id: representativeId, ready } = await managedRepresentative(tx, target);
  if (!ready) throw new SkillSetupError(409);
  const lock = "workspace:edit:" + ownerId;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
  const binding = await tx.representativeSkillPack.findFirst({
    where: { representativeId, workspaceInstallId: installId, workspaceInstall: { ownerId }, enabled: true },
    select: { skillPackId: true },
  });
  if (!binding) throw new SkillSetupError(404);
  const where = { representativeId_installId: { representativeId, installId } };
  if (versionId) {
    const scope = { ownerId, representativeId, versionId };
    const active = await tx.representative.findFirst({
      where: { id: representativeId, ownerId, activeVersionId: versionId, lifecycleState: "PUBLISHED" }, select: { id: true },
    });
    if (!active) throw new SkillSetupError(409);
    const state = await publicationBaseline(tx, scope, "knowledge");
    const pin = state?.composition.patches.find(p => p.installId === installId);
    if (!pin || pin.skillPackId !== binding.skillPackId) throw new SkillSetupError(409);
    const check = await inspectPinnedPatch(tx, ownerId, pin);
    if (!check?.ok || !check.hasBody || check.skillPackId !== pin.skillPackId) throw new SkillSetupError(409);
    const { sources, revision } = await livePatchSources(tx, scope, pin);
    return { representativeId, where, release: { id: pin.releaseId, version: pin.version },
      choice: { useOwner: sources.useOwner, useLocal: sources.useLocal, revision }, live: { pin, sources } };
  }
  const checked = (await inspectDefaultInstalls(tx, ownerId, [installId])).get(installId);
  if (!checked?.ok || checked.skillPackId !== binding.skillPackId) throw new SkillSetupError(409);
  if (!checked.hasBody) throw new SkillSetupError(400);
  const release = await tx.workspaceSkillRelease.findUniqueOrThrow({
    where: { installId_version: { installId, version: checked.version }, status: "INSTALLED" },
    select: { id: true, version: true },
  });
  const choice = await tx.workspaceSkillPatchChoice.findUnique({ where });
  return { representativeId, release, where, choice, live: null };
}

export async function readPatch(target: Target, input: unknown) {
  const parsed = query.safeParse(input);
  if (!parsed.success) throw new SkillSetupError(400);
  const request = parsed.data;
  return prisma.$transaction(async tx => {
    const { representativeId, release, choice, live } = await authorize(tx, target, request.onlineVersionId);
    const segments: { scope: Scope; text: string }[] = [];
    const items: { revisionId: string; sequence: number; version: string; releaseId: string; text: string; date: string }[] = [];
    let before: number | null = null;
    if (request.scope === "preview") {
      const selected = live ? planPatch([live.pin], { mode: "patch", installId: target.installId,
        releaseId: release.id, choiceRevision: choice?.revision ?? 0 }, live.sources).patches[0]!.layers
        : await selectedPatchLayers(tx, target, representativeId, choice);
      segments.push(...selected.map(({ scope, text }) => ({ scope, text })));
    } else {
      const revisions = await tx.workspaceRevision.findMany({
        where: { ...source(target, representativeId, request.scope, live?.pin.releaseId),
          ...(request.before ? { sequence: { lt: request.before } } : {}) },
        orderBy: { sequence: "desc" }, take: 11,
        select: { id: true, sequence: true, content: true, createdAt: true },
      });
      for (const row of revisions.slice(0, 10)) items.push({
        revisionId: row.id, sequence: row.sequence!, date: row.createdAt.toISOString(), ...body.parse(row.content),
      });
      if (revisions.length > 10) before = items.at(-1)!.sequence;
    }
    const fallback = live?.pin.layers.find(layer => layer.scope === request.scope)?.text ?? "";
    const active = !live && request.scope === "preview" ? await tx.workspaceVersion.findFirst({
      where: { ownerId: target.ownerId, representativeId,
        version: { status: "PUBLISHED", activeForRepresentatives: { some: { id: representativeId, lifecycleState: "PUBLISHED" } } } },
      select: { versionId: true },
    }) : null;
    const published = active ? (await publicationBaseline(tx,
      { ownerId: target.ownerId, representativeId, versionId: active.versionId }, "knowledge"))
      ?.composition.patches.find(p => p.installId === target.installId) : null;
    const online = active && published && published.releaseId !== release.id
      ? { versionId: active.versionId, version: published.version } : null;
    const previous = !live && request.scope === "preview" && choice
      ? (await lastPublishedLayers(tx, { ownerId: target.ownerId, representativeId }, new Map([[target.installId, choice]]))).get(target.installId)
      : null;
    const comparison = previous && (previous.version !== release.version || JSON.stringify(previous.layers) !== JSON.stringify(segments))
      ? previous : null;
    return { releaseId: release.id, version: release.version, items, segments, before, comparison,
      canApply: !!live || published?.releaseId === release.id, online, onlineVersionId: request.onlineVersionId,
      fallback, useOwner: choice?.useOwner ?? false,
      useLocal: choice?.useLocal ?? null, choiceRevision: choice?.revision ?? 0 };
  });
}

export type PatchDraft = Awaited<ReturnType<typeof readPatch>>;

export async function savePatch(target: Target, input: unknown) {
  const parsed = submission.safeParse(input);
  if (!parsed.success) throw new SkillSetupError(400);
  const payload = parsed.data;
  return prisma.$transaction(async tx => {
    const { ownerId, installId } = target;
    const { representativeId, release, choice, where, live } = await authorize(tx, target, payload.onlineVersionId);
    if (!live && payload.scope === "representative" && payload.useOwner !== undefined) throw new SkillSetupError(400);
    const key = { ownerId, operationId: payload.operationId.toLowerCase() };
    const requestDigest = createHash("sha256").update(JSON.stringify([
      "skill.patch.save", representativeId, installId, payload,
    ])).digest("hex");
    const receipt = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: key } });
    if (receipt) {
      if (receipt.requestDigest !== requestDigest) throw new SkillSetupError(409);
      return result.parse(receipt.result);
    }
    const stream = source(target, representativeId, payload.scope, live?.pin.releaseId);
    const latest = await tx.workspaceRevision.findFirst({
      where: stream, orderBy: { sequence: "desc" }, select: { id: true, content: true, sequence: true },
    });
    if (payload.releaseId !== release.id || payload.expectedRevision !== (latest?.id ?? null)) throw new SkillSetupError(409);
    let liveChoice;
    if (payload.scope === "representative") {
      if (payload.expectedChoice !== (choice?.revision ?? 0)) throw new SkillSetupError(409);
      const previous = choice?.useLocal ?? null;
      const useLocal = payload.useLocal ?? previous ?? (payload.text.trim() ? true : null);
      if (live) {
        liveChoice = { useOwner: payload.useOwner ?? live.sources.useOwner, useLocal };
      } else if (previous !== useLocal) {
        await tx.workspaceSkillPatchChoice.upsert({
          where, create: { ownerId, representativeId, installId, useOwner: false, useLocal, revision: 1 },
          update: { useLocal, revision: { increment: 1 } },
        });
      }
    }
    let revisionId = latest?.id ?? null;
    const current = latest ? body.parse(latest.content) : null;
    const fallback = live?.pin.layers.find(l => l.scope === payload.scope)?.text ?? "";
    const changed = liveChoice && (liveChoice.useOwner !== choice?.useOwner || liveChoice.useLocal !== choice?.useLocal);
    if (changed || payload.text !== (current?.text ?? fallback) || (current && current.releaseId !== release.id)) {
      const row = await tx.workspaceRevision.create({
        data: { ...stream, sequence: (latest?.sequence ?? 0) + 1,
          content: { text: payload.text, releaseId: release.id, version: release.version, ...(liveChoice ? { liveChoice } : {}) } }, select: { id: true },
      });
      revisionId = row.id;
    }
    const saved = { revisionId };
    await tx.workspaceReceipt.create({ data: { ...key, requestDigest, result: saved } });
    return saved;
  });
}
