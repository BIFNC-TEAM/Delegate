import type { SkillPack } from "@delegate/domain";
import type { Prisma } from "@prisma/client";
import { resolveRepresentativeRuntimeMcpBindings } from "./representative-setup";
import { workspaceSkillInstructionsDigest } from "./workspace-skill-content";
import { inspectBuiltin } from "./workspace/default-eligibility";

export class SkillVerificationError extends Error {}
export const verificationFailed = () => new SkillVerificationError("Skill verification is unavailable. Recheck the skill before publishing.");

type Publication = {
  representativeId: string; ownerId: string; pinned: boolean; snapshot: Prisma.InputJsonObject;
};

// A published declaration alone does not grant access to an MCP server. Apply
// the runtime's endpoint, allowlist, link identity and installed-version checks.
export async function assertPublicationTools(tx: Prisma.TransactionClient, scope: Publication, skills: SkillPack[]) {
  const bindings = scope.snapshot.mcpBindings;
  const required = new Set(skills.filter(skill => skill.capabilityTags.some(
    tag => /(?:^mcp(?:-|$)|-mcp$)/iu.test(tag),
  )).map(skill => skill.id));
  if (!Array.isArray(bindings) || !bindings.length) {
    if (required.size || (bindings != null && !Array.isArray(bindings))) throw verificationFailed();
    return;
  }
  const current = await tx.representativeMcpBinding.findMany({
    where: { representativeId: scope.representativeId, enabled: true, representative: { ownerId: scope.ownerId } },
    include: { representativeSkillPackLink: { select: {
      id: true, enabled: true, installedVersion: true, representativeId: true,
      skillPack: { select: { id: true, slug: true, source: true } },
      workspaceInstall: { select: {
        ownerId: true, status: true, reviewStatus: true, installedVersion: true,
        releases: { where: { status: "INSTALLED" }, select: {
          version: true, status: true, executesCode: true, registryTrustEligible: true, signatureStatus: true,
        } },
      } },
    } } },
  });
  const allowed = resolveRepresentativeRuntimeMcpBindings(current, scope.snapshot);
  const ids = new Set(allowed.map(tool => tool.id));
  if (ids.size !== bindings.length) throw verificationFailed();
  for (const binding of current) {
    const link = binding.representativeSkillPackLink;
    if (!ids.has(binding.id) || !link) continue;
    if (link.representativeId !== scope.representativeId || link.workspaceInstall?.ownerId !== scope.ownerId) {
      throw verificationFailed();
    }
    required.delete(link.skillPack.id);
  }
  if (required.size) throw verificationFailed();
}

export async function assertBuiltinPublication(tx: Prisma.TransactionClient, scope: Publication, skills: SkillPack[]) {
  if (!skills.length) return;
  const links = await tx.representativeSkillPack.findMany({
    where: { representativeId: scope.representativeId, enabled: true, skillPackId: { in: skills.map(s => s.id) },
      skillPack: { source: "BUILTIN" } },
    select: {
      skillPackId: true, skillPack: { select: { slug: true, executesCode: true } }, installedVersion: true,
      workspaceInstall: { select: {
        ownerId: true, skillPackId: true, status: true, reviewStatus: true, installedVersion: true,
        releases: { where: { status: scope.pinned ? { in: ["INSTALLED", "SUPERSEDED"] } : "INSTALLED" }, select: {
          version: true, executesCode: true, signatureStatus: true, registryTrustEligible: true,
          instructions: true, instructionsSha256: true, registryVerified: true, registryTrustSource: true,
          contentDigest: true, resources: true, textResources: true, contentIndex: true, provenanceDigest: true,
          registryTrustEvidence: true, approvalRequest: { select: { status: true } },
        } },
      } },
    },
  });
  const byId = new Map(links.map(link => [link.skillPackId, link]));
  if (byId.size !== skills.length) throw verificationFailed();
  for (const skill of skills) {
    const link = byId.get(skill.id);
    const install = link?.workspaceInstall;
    const release = install?.releases.find(r => r.version === skill.version);
    if (!install || !release || install.ownerId !== scope.ownerId || install.skillPackId !== skill.id
      || link?.skillPack.slug !== skill.slug || install.status === "ARCHIVED"
      || (install.reviewStatus !== "APPROVED" && !(install.reviewStatus === "NEEDS_REVIEW" && install.status === "UPDATE_AVAILABLE"))
      || (!scope.pinned && (install.installedVersion !== skill.version || link.installedVersion !== skill.version))
      || release.executesCode !== skill.executesCode || release.signatureStatus === "INVALID"
      || (release.approvalRequest && release.approvalRequest.status !== "APPROVED")
      || !inspectBuiltin({ ...release, skillPackId: skill.id, slug: skill.slug, packExecutes: link.skillPack.executesCode }).ok
      || (skill.instructions ?? null) !== release.instructions
      || (skill.instructionsSha256 ?? null) !== release.instructionsSha256
      || (release.instructions ? workspaceSkillInstructionsDigest(release.instructions) !== release.instructionsSha256
        : release.instructionsSha256 !== null)) throw verificationFailed();
  }
}
