import { platformDefaultSkills, type SkillPack } from "@delegate/domain";
import type { Prisma } from "@prisma/client";
import { buildBuiltinWorkspaceSkillReleaseData } from "../builtin-skill-releases";
import { inspectDefaultInstalls } from "./default-eligibility";

const fields = {
  id: true, skillPackId: true, installedAt: true,
  skillPack: { select: { slug: true, displayName: true, source: true } },
} as const;

async function platformInstall(tx: Prisma.TransactionClient, ownerId: string, pack: SkillPack) {
  const { slug, displayName, summary, capabilityTags, executesCode } = pack;
  const version = pack.version!;
  const metadata = { displayName, summary, capabilityTags, executesCode, version,
    sourceUrl: pack.sourceUrl ?? null, verificationTier: pack.verificationTier ?? null };
  // Only provision a missing installation. Never reconcile or repair existing versions here.
  await tx.skillPack.createMany({
    data: [{ id: pack.id, source: "BUILTIN", slug, ...metadata }], skipDuplicates: true,
  });
  const catalog = await tx.skillPack.findUniqueOrThrow({
    where: { source_slug: { source: "BUILTIN", slug } }, select: { id: true },
  });
  const key = { ownerId, skillPackId: catalog.id };
  const found = await tx.workspaceSkillInstall.findUnique({
    where: { ownerId_skillPackId: key }, select: fields,
  });
  if (found) return found;
  const now = new Date();
  return tx.workspaceSkillInstall.create({
    data: { ...key, installedBy: ownerId, installedVersion: version,
      releases: { create: {
        ...metadata, status: "INSTALLED", reviewedBy: ownerId, reviewedAt: now, adoptedAt: now,
        ...buildBuiltinWorkspaceSkillReleaseData({
          version, executesCode,
          ...(pack.instructions ? { instructions: pack.instructions } : {}),
          ...(pack.instructionsSha256 ? { instructionsSha256: pack.instructionsSha256 } : {}),
          ...(pack.resources ? { resources: pack.resources } : {}),
        }),
      } },
    },
    select: fields,
  });
}

export async function initializeDefaultSkills(tx: Prisma.TransactionClient, target: { ownerId: string; representativeId: string }) {
  const { ownerId, representativeId } = target;
  const lock = "workspace:edit:" + ownerId;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
  const builtins = [];
  for (const pack of platformDefaultSkills) builtins.push(await platformInstall(tx, ownerId, pack));
  const defaults = await tx.workspaceSkillInstall.findMany({
    where: { ownerId, defaultForNewRepresentatives: true }, select: fields, orderBy: { id: "asc" },
  });
  const selected = new Map([...builtins, ...defaults].map(item => [item.id, item]));
  const platform = new Set(builtins.map(item => item.id));
  const checks = await inspectDefaultInstalls(tx, ownerId, [...selected.keys()]);
  const bindings: Prisma.RepresentativeSkillPackCreateManyInput[] = [];
  const choices: Prisma.WorkspaceSkillPatchChoiceCreateManyInput[] = [];
  const content = [...selected.values()].map(({ id, skillPack, skillPackId, installedAt }) => {
    const check = checks.get(id);
    const entry = { installId: id, slug: skillPack.slug, displayName: skillPack.displayName,
      origin: platform.has(id) ? "platform" : "owner" };
    if (!check?.ok) return { ...entry, reason: check?.reason ?? "unavailable" };
    if (check.skillPackId !== skillPackId) return { ...entry, reason: "invalid" };
    bindings.push({ representativeId, skillPackId, workspaceInstallId: id, enabled: true,
      installedAt, installedVersion: check.version, installStatus: "installed" });
    if (check.hasBody) choices.push({ ...target, installId: id });
    return { ...entry, version: check.version };
  });
  if (bindings.length) await tx.representativeSkillPack.createMany({ data: bindings });
  if (choices.length) await tx.workspaceSkillPatchChoice.createMany({ data: choices });
  await tx.representativeSkillInitialization.create({ data: { ...target, content } });
}
