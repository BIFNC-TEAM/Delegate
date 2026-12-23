import { clawHubContentDigest } from "@delegate/registry";
import { workspaceSkillInstructionsDigest as hash } from "../src/workspace-skill-content";
import { buildSkillReleaseDigest, setWorkspaceSkillRepresentativeBinding } from "../src/workspace-skills";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/prisma";

export async function bindAtCurrentRevision(
  input: Omit<Parameters<typeof setWorkspaceSkillRepresentativeBinding>[0], "operationId" | "expectedRevision">,
) {
  const current = await prisma.representativeSkillPack.findFirst({
    where: { representative: { slug: input.representativeSlug }, workspaceInstallId: input.installId },
    select: { bindingRevision: true },
  });
  return setWorkspaceSkillRepresentativeBinding({
    ...input, expectedRevision: current?.bindingRevision ?? 0, operationId: randomUUID(),
  });
}

const base = {
  ownerId: "owner", installStatus: "INSTALLED", reviewStatus: "APPROVED", installedVersion: "1.0.0",
  version: "1.0.0", adoptedAt: new Date(), approval: null,
};

export function claw(version = base.version, name = "polish") {
  const instructions = "Read references/rules.md";
  const guide = { path: "references/rules.md", text: "Keep dates", size: 10, sha256: hash("Keep dates") };
  const content = { instructions, textResources: [guide], contentIndex: { required: [guide.path], scenes: {}, evidence: {} } };
  const metadata = {
    slug: "@writer/" + name, ownerHandle: "writer", version, displayName: name === "polish" ? "Polish" : "Rewrite", summary: "Edit text",
    capabilityTags: ["edit"], executesCode: false, runtimeRequirements: null,
  };
  const manifestDigest = "sha256:" + hash(instructions);
  const provenanceDigest = buildSkillReleaseDigest({ ...metadata, manifestDigest });
  return {
    ...base, ...content, ...metadata, installId: "edit", skillPackId: "pack-edit", source: "CLAWHUB",
    packOwner: "writer", packExecutes: false, signatureStatus: "UNAVAILABLE", registryTrustEligible: true,
    registryVerified: true, registryTrustSource: "clawhub-verify-v1", instructionsSha256: hash(instructions),
    contentDigest: clawHubContentDigest(content), provenanceDigest,
    registryTrustEvidence: {
      source: "clawhub-verify-v1", version, verdictObservedAt: Date.now() - 100,
      verified: true, decision: "pass", securityStatus: "clean", exactPublisherMatch: true, exactVersionMatch: true,
      skillManifestFetched: true, skillManifestParsed: true, metadataOnlyAutoUpdateEligible: true, reasons: [],
      skillManifestDigest: manifestDigest,
    },
  };
}

export async function textInstallFixture(name = "polish") {
  const { prisma } = await import("../src/prisma");
  const skill = claw(base.version, name);
  const releaseData = (skill: ReturnType<typeof claw>) => {
    const { displayName, summary, ownerHandle, capabilityTags, version, executesCode, instructions, instructionsSha256,
      contentDigest, textResources, contentIndex, provenanceDigest, registryTrustSource, registryTrustEligible,
      registryVerified, registryTrustEvidence, adoptedAt } = skill;
    return {
      displayName, summary, ownerHandle, capabilityTags, version, executesCode, instructions, instructionsSha256,
      contentDigest, textResources, contentIndex, provenanceDigest, registryTrustSource, registryTrustEligible,
      registryVerified, registryTrustEvidence, adoptedAt, status: "INSTALLED" as const,
    };
  };
  const { slug, displayName, summary, ownerHandle, capabilityTags, version, executesCode } = skill;
  const pack = await prisma.skillPack.upsert({ where: { source_slug: { source: "CLAWHUB", slug } }, update: {}, create: {
    slug, displayName, summary, ownerHandle, capabilityTags, version, executesCode, source: "CLAWHUB",
  } });
  const install = (ownerId: string) => prisma.workspaceSkillInstall.create({
    data: { ownerId, skillPackId: pack.id, installedVersion: version, releases: { create: releaseData(skill) } },
  });
  return { pack, install, skill, releaseData };
}
