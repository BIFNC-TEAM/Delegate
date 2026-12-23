import { createHash, randomUUID } from "node:crypto";
import { clawHubContentDigest } from "@delegate/registry";
import { prisma } from "../src/prisma";

export async function seedCatalog(count: number) {
  const prefix = randomUUID().slice(0, 12);
  const representativeSlug = "catalog-" + prefix;
  const owner = await prisma.owner.create({ data: { displayName: "Synthetic catalog owner" } });
  const rep = await prisma.representative.create({ data: {
    ownerId: owner.id, slug: representativeSlug, displayName: "Catalog", roleSummary: "Writing", tone: "Neutral",
    languages: ["en"], freeScope: [], paywalledIntents: [], handoffPrompt: "", allowedSkills: [], actionGate: {},
  } });
  const content = { instructions: "Rewrite without changing meaning.", textResources: [],
    contentIndex: { required: [], scenes: {}, evidence: {} } };
  const contentDigest = clawHubContentDigest(content);
  const instructionsSha256 = createHash("sha256").update(content.instructions).digest("hex");
  const items = Array.from({ length: count }, (_, i) => {
    const ownerHandle = prefix + "-" + (count - i);
    return { id: "pack-" + ownerHandle, slug: "@" + ownerHandle + "/writing", displayName: "Writing", ownerHandle,
      summary: "Polish", version: "1.0.0", source: "clawhub", releaseId: "release-" + ownerHandle,
      contentDigest, capabilityTags: [], enabled: true, executesCode: false, installStatus: "installed" };
  });
  await prisma.skillPack.createMany({ data: items.map(skill => ({
    id: skill.id, source: "CLAWHUB", slug: skill.slug, ownerHandle: skill.ownerHandle, displayName: skill.displayName,
    summary: skill.summary, capabilityTags: [],
  })) });
  await prisma.workspaceSkillInstall.createMany({ data: items.map(skill => ({
    id: "install-" + skill.id, ownerId: owner.id, skillPackId: skill.id, installedVersion: skill.version,
  })) });
  await prisma.workspaceSkillRelease.createMany({ data: items.map(skill => ({
    ...content, contentDigest, instructionsSha256, id: skill.releaseId, installId: "install-" + skill.id,
    version: skill.version, status: "INSTALLED", displayName: skill.displayName, summary: skill.summary,
    ownerHandle: skill.ownerHandle, capabilityTags: [], adoptedAt: new Date(), registryTrustEligible: true,
    registryVerified: true, registryTrustEvidence: { verdictObservedAt: Date.now() },
  })) });
  await prisma.representativeSkillPack.createMany({ data: items.map(skill => ({
    representativeId: rep.id, skillPackId: skill.id, workspaceInstallId: "install-" + skill.id,
    enabled: true, installStatus: "installed", installedVersion: skill.version, installedAt: new Date(),
  })) });
  const version = await prisma.representativeVersion.create({
    data: { representativeId: rep.id, versionNumber: 1, snapshot: { identity: { displayName: "Catalog" }, skills: items } },
  });
  await prisma.representative.update({ where: { id: rep.id }, data: {
    activeVersionId: version.id, lifecycleState: "PUBLISHED", publicMode: true,
    channelBindings: { create: { kind: "WEB", status: "CONNECTED", desiredState: "ACTIVE", healthStatus: "HEALTHY" } },
  } });
  return { representativeSlug, repId: rep.id, ownerId: owner.id, snapshot: { skills: items }, audienceIdentityId: "visitor", audienceId: "web", slugs: items.map(i => i.slug) };
}
