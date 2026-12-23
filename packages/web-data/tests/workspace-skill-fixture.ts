import { clawHubContentDigest } from "@delegate/registry";
import { workspaceSkillInstructionsDigest as hash } from "../src/workspace-skill-content";
import { buildSkillReleaseDigest } from "../src/workspace-skills";

const base = {
  ownerId: "owner", installStatus: "INSTALLED", reviewStatus: "APPROVED", installedVersion: "1.0.0",
  version: "1.0.0", adoptedAt: new Date(), approval: null,
};

export function claw() {
  const instructions = "Read references/rules.md";
  const guide = { path: "references/rules.md", text: "Keep dates", size: 10, sha256: hash("Keep dates") };
  const content = { instructions, textResources: [guide], contentIndex: { required: [guide.path], scenes: {}, evidence: {} } };
  const metadata = {
    slug: "@writer/polish", ownerHandle: "writer", version: base.version, displayName: "Polish", summary: "Edit text",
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
      source: "clawhub-verify-v1", version: base.version, verdictObservedAt: Date.now() - 100,
      verified: true, decision: "pass", securityStatus: "clean", exactPublisherMatch: true, exactVersionMatch: true,
      skillManifestFetched: true, skillManifestParsed: true, metadataOnlyAutoUpdateEligible: true, reasons: [],
      skillManifestDigest: manifestDigest,
    },
  };
}
