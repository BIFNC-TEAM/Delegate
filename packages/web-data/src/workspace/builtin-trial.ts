import { builtinSkillCatalog, type SkillPack } from "@delegate/domain";
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { inspectDefaultInstalls } from "./default-eligibility";
import { lockWorkspaceManager } from "./scope";

type TrialLink = {
  skillPackId: string;
  installedVersion: string | null;
  skillPack: { source: string; slug: string };
  workspaceInstall: {
    ownerId: string; status: string; skillPackId: string; installedVersion: string | null;
    releases: { id: string; version: string; instructionsSha256: string | null }[];
  } | null;
};

// Metadata only. The model never receives an installation or release ID.
export function builtinTrialPacks(ownerId: string, links: TrialLink[]): SkillPack[] {
  return links.flatMap(link => {
    const install = link.workspaceInstall;
    if (link.skillPack.source !== "BUILTIN" || !install || install.status === "ARCHIVED"
      || install.ownerId !== ownerId || install.skillPackId !== link.skillPackId || install.releases.length !== 1) return [];
    const release = install.releases[0]!;
    const standard = builtinSkillCatalog.find(s => s.slug === link.skillPack.slug && s.version === release.version);
    if (!standard || release.instructionsSha256 !== standard.instructionsSha256
      || release.version !== install.installedVersion || release.version !== link.installedVersion) return [];
    return [{
      id: link.skillPackId, source: "builtin", slug: "builtin/" + standard.slug,
      displayName: standard.displayName, summary: standard.summary, version: standard.version,
      releaseId: release.id, contentDigest: "sha256:" + standard.instructionsSha256,
      executesCode: standard.executesCode, capabilityTags: standard.capabilityTags, enabled: true, installStatus: "installed",
    }];
  });
}

type Input = { ownerId: string; representativeId: string; releaseId: string; contentDigest: string };

export async function readBuiltinTrialRelease(tx: Prisma.TransactionClient, input: Input) {
  const { ownerId, representativeId, releaseId, contentDigest } = input;
  await lockWorkspaceManager(tx, ownerId);
  const [link] = await tx.$queryRaw<{ installId: string; slug: string; version: string }[]>
    `SELECT i.id AS "installId", p.slug, r.version
       FROM "RepresentativeSkillPack" b
       JOIN "Representative" d ON d.id = b."representativeId" AND d."ownerId" = ${ownerId}
       JOIN "WorkspaceSkillInstall" i ON i.id = b."workspaceInstallId" AND i."skillPackId" = b."skillPackId"
       JOIN "SkillPack" p ON p.id = i."skillPackId" AND p.source = 'BUILTIN'
       JOIN "WorkspaceSkillRelease" r ON r."installId" = i.id AND r.version = b."installedVersion"
      WHERE b.enabled AND d.id = ${representativeId} AND i."ownerId" = ${ownerId}
        AND r.id = ${releaseId} AND r.status = 'INSTALLED'
      FOR SHARE OF b, d, i, p, r`;
  if (!link) return null;
  const standard = builtinSkillCatalog.find(s => s.slug === link.slug && s.version === link.version);
  if (!standard || contentDigest !== "sha256:" + standard.instructionsSha256) return null;
  const check = (await inspectDefaultInstalls(tx, ownerId, [link.installId])).get(link.installId);
  if (!check?.ok || !check.hasBody || check.version !== link.version) return null;
  // The verified release is byte-identical to the platform text. The skill URI
  // is provenance, not a file capability or an executable tool.
  return { instructions: standard.instructions, contentDigest, textResources: [],
    contentIndex: { required: [], scenes: {}, evidence: {} } };
}

export function resolveBuiltinTrialRelease(input: Input) {
  return prisma.$transaction(tx => readBuiltinTrialRelease(tx, input));
}
