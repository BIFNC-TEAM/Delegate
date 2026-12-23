import { createHash } from "node:crypto";
import { platformDefaultSkills } from "@delegate/domain";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../prisma";
import { inspectDefaultInstalls } from "./default-eligibility";
import { lockManagedWorkspace, lockWorkspaceManager } from "./scope";

type Tx = Prisma.TransactionClient;
type Target = { ownerId: string; slug: string };
const change = z.strictObject({
  installId: z.string().min(1).max(256), enabled: z.boolean(),
  expectedRevision: z.number().int().nonnegative(), operationId: z.string().uuid(),
});
const result = z.strictObject({ enabled: z.boolean(), revision: z.number().int().nonnegative() });
export const initialization = z.array(z.object({
  installId: z.string(), slug: z.string(), displayName: z.string(), origin: z.enum(["platform", "owner"]),
  reason: z.enum(["unavailable", "invalid", "untrusted"]).optional(),
}));
export class SkillSetupError extends Error {
  constructor(readonly status: 400 | 404 | 409) { super("Skill configuration rejected"); }
}
const isPlatform = (pack: { source: string; slug: string }) =>
  pack.source === "BUILTIN" && platformDefaultSkills.some(item => item.slug === pack.slug);
const packFields = { source: true, displayName: true, slug: true } as const;

export async function getDefaultSkills(ownerId: string) {
  return prisma.$transaction(async tx => {
    await lockWorkspaceManager(tx, ownerId);
    const installs = await tx.workspaceSkillInstall.findMany({
      where: { ownerId, skillPack: { source: { in: ["BUILTIN", "CLAWHUB"] } } },
      select: { id: true, installedVersion: true, status: true, defaultForNewRepresentatives: true,
        defaultRevision: true, skillPack: { select: packFields } },
      orderBy: { id: "asc" },
    });
    const installed = installs.map(item => ({
      installId: item.id, displayName: item.skillPack.displayName, slug: item.skillPack.slug,
      source: item.skillPack.source === "BUILTIN" ? "builtin" : "clawhub", version: item.installedVersion,
      platform: isPlatform(item.skillPack), enabled: isPlatform(item.skillPack) || item.defaultForNewRepresentatives,
      revision: item.defaultRevision, archived: item.status === "ARCHIVED",
    }));
    const platform = platformDefaultSkills.map(pack =>
      installed.find(item => item.platform && item.slug === pack.slug) ?? {
        installId: "platform:" + pack.slug, displayName: pack.displayName, slug: pack.slug,
        source: "builtin", version: pack.version ?? null, platform: true, enabled: true, revision: 0, archived: false,
      });
    return { items: [...platform, ...installed.filter(item => !item.platform)] };
  });
}

export async function managedRepresentative(tx: Tx, { ownerId, slug }: Target) {
  const row = await tx.representative.findFirst({ where: { ownerId, slug }, select: { id: true } });
  if (!row) throw new SkillSetupError(404);
  await lockManagedWorkspace(tx, ownerId, row.id);
  const rep = await tx.representative.findFirst({ where: { id: row.id, slug, ownerId },
    select: { id: true, activeVersionId: true, lifecycleState: true } });
  if (!rep) throw new SkillSetupError(404);
  return { id: rep.id, ready: !!rep.activeVersionId || rep.lifecycleState !== "DRAFT", published: !!rep.activeVersionId };
}

export async function readSkillSetup(target: Target) {
  const { ownerId } = target;
  return prisma.$transaction(async tx => {
    const { id: representativeId, ready, published } = await managedRepresentative(tx, target);
    const initial = await tx.representativeSkillInitialization.findUnique({
      where: { representativeId, ownerId }, select: { content: true },
    });
    const entries = initialization.parse(initial?.content ?? []);
    const skipped = entries.filter(entry => entry.reason);
    const origins = new Map(entries.filter(entry => !entry.reason).map(item => [item.installId, item.origin]));
    const bindings = await tx.representativeSkillPack.findMany({
      where: { representativeId, workspaceInstall: { ownerId } }, orderBy: { id: "asc" },
      select: { enabled: true, bindingRevision: true, skillPackId: true, workspaceInstall: { select: {
        id: true, skillPackId: true, skillPack: { select: packFields },
        patchChoices: { where: { representativeId, ownerId }, select: { useOwner: true, revision: true } },
      } } },
    });
    const checks = await inspectDefaultInstalls(tx, ownerId, bindings.flatMap(b => b.workspaceInstall?.id ?? []));
    const items = bindings.flatMap(binding => {
      const install = binding.workspaceInstall;
      if (!install || install.skillPackId !== binding.skillPackId) return [];
      const check = checks.get(install.id);
      const choice = install.patchChoices[0];
      return [{ installId: install.id, ...install.skillPack, enabled: binding.enabled, bindingRevision: binding.bindingRevision, available: !!check?.ok,
        origin: origins.get(install.id) ?? "manual", hasBody: check?.ok && check.hasBody,
        useOwner: choice?.useOwner ?? false, revision: choice?.revision ?? 0 }];
    });
    return { ready, published, items, skipped };
  });
}
export type WorkspaceSkillSetup = Awaited<ReturnType<typeof readSkillSetup>>;

export function setDefaultSkill(ownerId: string, payload: unknown) {
  return changeSelection(ownerId, payload);
}
export function setPatchChoice(target: Target, payload: unknown) {
  return changeSelection(target.ownerId, payload, target);
}

async function changeSelection(ownerId: string, payload: unknown, target?: Target) {
  const parsed = change.safeParse(payload);
  if (!parsed.success) throw new SkillSetupError(400);
  const { operationId, expectedRevision, enabled, installId } = parsed.data;
  return prisma.$transaction(async tx => {
    const rep = target ? await managedRepresentative(tx, target) : null;
    if (!rep) await lockWorkspaceManager(tx, ownerId);
    if (rep && !rep.ready) throw new SkillSetupError(409);
    const lock = "workspace:edit:" + ownerId;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
    const install = await tx.workspaceSkillInstall.findFirst({
      where: { ownerId, id: installId, skillPack: { source: { in: ["BUILTIN", "CLAWHUB"] } } },
      select: { skillPackId: true, skillPack: { select: packFields }, defaultRevision: true },
    });
    if (!install) throw new SkillSetupError(404);
    const key = { ownerId, operationId: operationId.toLowerCase() };
    const requestDigest = createHash("sha256").update(JSON.stringify([
      rep ? "skill.patch.owner" : "skill.default", rep?.id, installId, enabled, expectedRevision,
    ])).digest("hex");
    const previous = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: key } });
    if (previous) {
      if (previous.requestDigest !== requestDigest) throw new SkillSetupError(409);
      return result.parse(previous.result);
    }

    const revision = expectedRevision + 1;
    if (!rep) {
      if (isPlatform(install.skillPack)) throw new SkillSetupError(400);
      const updated = await tx.workspaceSkillInstall.updateMany({
        where: { id: installId, ownerId, defaultRevision: expectedRevision,
          ...(enabled ? { status: { not: "ARCHIVED" as const } } : {}) },
        data: { defaultForNewRepresentatives: enabled, defaultRevision: revision },
      });
      if (!updated.count) throw new SkillSetupError(409);
    } else {
      const representativeId = rep.id;
      const binding = await tx.representativeSkillPack.findFirst({
        where: { representativeId, workspaceInstallId: installId, skillPackId: install.skillPackId, enabled: true },
        select: { id: true },
      });
      if (!binding) throw new SkillSetupError(404);
      const check = (await inspectDefaultInstalls(tx, ownerId, [installId])).get(installId);
      if (!check?.ok) throw new SkillSetupError(409);
      if (!check.hasBody) throw new SkillSetupError(400);
      const where = { representativeId_installId: { representativeId, installId } };
      const current = await tx.workspaceSkillPatchChoice.findUnique({ where });
      if ((current?.revision ?? 0) !== expectedRevision) throw new SkillSetupError(409);
      const data = { useOwner: enabled, revision };
      await tx.workspaceSkillPatchChoice.upsert({ where, update: data,
        create: { representativeId, installId, ownerId, ...data } });
    }
    const receipt = { enabled, revision };
    await tx.workspaceReceipt.create({ data: { ...key, requestDigest, result: receipt } });
    return receipt;
  });
}
