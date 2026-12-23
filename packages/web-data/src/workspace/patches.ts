import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../prisma";
import { inspectDefaultInstalls } from "./default-eligibility";
import { managedRepresentative, SkillSetupError } from "./skill-defaults";

type Tx = Prisma.TransactionClient;
type Target = { ownerId: string; slug: string; installId: string };
type Scope = "owner" | "representative";
const text = z.string().refine(value => !value.includes("\0"));
const body = z.strictObject({ text, releaseId: z.string().min(1), version: z.string().min(1) });
const query = z.union([
  z.strictObject({ scope: z.literal("preview") }),
  z.strictObject({ scope: z.enum(["owner", "representative"]), before: z.coerce.number().int().positive().optional() }),
]);
const common = { text, operationId: z.string().uuid(), releaseId: z.string().min(1),
  expectedRevision: z.string().min(1).nullable() };
const submission = z.discriminatedUnion("scope", [
  z.strictObject({ ...common, scope: z.literal("owner") }),
  z.strictObject({ ...common, scope: z.literal("representative"),
    expectedChoice: z.number().int().nonnegative(), useLocal: z.boolean().optional() }),
]);
const result = z.strictObject({ revisionId: z.string().nullable() });

async function authorize(tx: Tx, target: Target) {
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
  const checked = (await inspectDefaultInstalls(tx, ownerId, [installId])).get(installId);
  if (!checked?.ok || checked.skillPackId !== binding.skillPackId) throw new SkillSetupError(409);
  if (!checked.hasBody) throw new SkillSetupError(400);
  const release = await tx.workspaceSkillRelease.findUniqueOrThrow({
    where: { installId_version: { installId, version: checked.version }, status: "INSTALLED" },
    select: { id: true, version: true },
  });
  const where = { representativeId_installId: { representativeId, installId } };
  const choice = await tx.workspaceSkillPatchChoice.findUnique({ where });
  return { representativeId, release, where, choice };
}

function source(target: Pick<Target, "ownerId" | "installId">, rep: string, scope: Scope) {
  const { ownerId, installId } = target;
  const representativeId = scope === "owner" ? null : rep;
  const prefix = "patch:" + [...installId].length + ":" + installId + ":";
  const stream = prefix + (representativeId ? "rep:" + representativeId : "owner");
  return { ownerId, patchInstallId: installId, representativeId, stream };
}

export async function selectedPatchLayers(
  tx: Tx, target: Pick<Target, "ownerId" | "installId">, representativeId: string,
  choice: { useOwner: boolean; useLocal: boolean | null } | null,
) {
  const selected: { scope: Scope; text: string; revisionId: string }[] = [];
  for (const scope of ["owner", "representative"] as const) {
    if (!(scope === "owner" ? choice?.useOwner : choice?.useLocal)) continue;
    const last = await tx.workspaceRevision.findFirst({
      where: source(target, representativeId, scope), orderBy: { sequence: "desc" }, select: { id: true, content: true },
    });
    if (!last) continue;
    const { text } = body.parse(last.content);
    if (text.trim()) selected.push({ scope, text, revisionId: last.id });
  }
  return selected;
}

export async function readPatch(target: Target, input: unknown) {
  const parsed = query.safeParse(input);
  if (!parsed.success) throw new SkillSetupError(400);
  const request = parsed.data;
  return prisma.$transaction(async tx => {
    const { representativeId, release, choice } = await authorize(tx, target);
    const segments: { scope: Scope; text: string }[] = [];
    const items: { revisionId: string; sequence: number; version: string; releaseId: string; text: string; date: string }[] = [];
    let before: number | null = null;
    if (request.scope === "preview") {
      const selected = await selectedPatchLayers(tx, target, representativeId, choice);
      segments.push(...selected.map(({ scope, text }) => ({ scope, text })));
    } else {
      const revisions = await tx.workspaceRevision.findMany({
        where: { ...source(target, representativeId, request.scope),
          ...(request.before ? { sequence: { lt: request.before } } : {}) },
        orderBy: { sequence: "desc" }, take: 11,
        select: { id: true, sequence: true, content: true, createdAt: true },
      });
      for (const row of revisions.slice(0, 10)) items.push({
        revisionId: row.id, sequence: row.sequence!, date: row.createdAt.toISOString(), ...body.parse(row.content),
      });
      if (revisions.length > 10) before = items.at(-1)!.sequence;
    }
    return { releaseId: release.id, version: release.version, items, segments, before,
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
    const { representativeId, release, choice, where } = await authorize(tx, target);
    const key = { ownerId, operationId: payload.operationId.toLowerCase() };
    const requestDigest = createHash("sha256").update(JSON.stringify([
      "skill.patch.save", representativeId, installId, payload,
    ])).digest("hex");
    const receipt = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: key } });
    if (receipt) {
      if (receipt.requestDigest !== requestDigest) throw new SkillSetupError(409);
      return result.parse(receipt.result);
    }
    const stream = source(target, representativeId, payload.scope);
    const latest = await tx.workspaceRevision.findFirst({
      where: stream, orderBy: { sequence: "desc" }, select: { id: true, content: true, sequence: true },
    });
    if (payload.releaseId !== release.id || payload.expectedRevision !== (latest?.id ?? null)) throw new SkillSetupError(409);
    if (payload.scope === "representative") {
      if (payload.expectedChoice !== (choice?.revision ?? 0)) throw new SkillSetupError(409);
      const previous = choice?.useLocal ?? null;
      const useLocal = payload.useLocal ?? previous ?? (payload.text.trim() ? true : null);
      if (previous !== useLocal) {
        await tx.workspaceSkillPatchChoice.upsert({
          where, create: { ownerId, representativeId, installId, useOwner: false, useLocal, revision: 1 },
          update: { useLocal, revision: { increment: 1 } },
        });
      }
    }
    let revisionId = latest?.id ?? null;
    const current = latest ? body.parse(latest.content) : null;
    if (payload.text !== (current?.text ?? "") || (current && current.releaseId !== release.id)) {
      const row = await tx.workspaceRevision.create({
        data: { ...stream, sequence: (latest?.sequence ?? 0) + 1,
          content: { text: payload.text, releaseId: release.id, version: release.version } }, select: { id: true },
      });
      revisionId = row.id;
    }
    const saved = { revisionId };
    await tx.workspaceReceipt.create({ data: { ...key, requestDigest, result: saved } });
    return saved;
  });
}
