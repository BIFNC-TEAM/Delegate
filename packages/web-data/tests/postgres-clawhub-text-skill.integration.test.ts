import { createHash, randomUUID } from "node:crypto";

import { clawHubContentDigest, type ClawHubTextRelease } from "@delegate/registry";
import { EventType } from "@prisma/client";
import { afterAll, describe, expect, it, vi } from "vitest";

import { resolveClawHubRuntimeRelease, getRepresentativeRuntimeSetupSnapshot } from "../src/representative-setup";
import { prisma } from "../src/prisma";
import {
  checkClawHubSkillUpdateForWorkspace,
  installClawHubSkillForWorkspace,
  reviewWorkspaceSkillRelease,
  setWorkspaceSkillRepresentativeBinding,
  verifyWorkspaceClawHubTextContent,
} from "../src/workspace-skills";

const enabled = process.env.DELEGATE_POSTGRES_E2E === "1";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  const local = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
  if (!local || !url.pathname.endsWith("_test")) {
    throw new Error("isolated_skill_content_database_required");
  }
}

const suite = enabled ? describe : describe.skip;
suite("ClawHub text skill PostgreSQL workflow", () => {
  afterAll(async () => prisma.$disconnect());

  it("requires confirmation, keeps failed transactions atomic, and converges simultaneous installs", async () => {
    const fixture = await createFixture();
    const release = textRelease(fixture.reference);
    const scope = installScope(fixture, release);
    try {
      await expect(installClawHubSkillForWorkspace({
        ownerId: scope.ownerId,
        activeRepresentativeSlug: scope.activeRepresentativeSlug,
        skillPackSlug: scope.skillPackSlug,
      })).rejects.toMatchObject({ code: "clawhub_confirmation_required" });
      await expect(installClawHubSkillForWorkspace({
        ...scope, ownerId: fixture.otherOwnerId,
      })).rejects.toMatchObject({ statusCode: 404 });
      await expect(installClawHubSkillForWorkspace({
        ...scope, contentDigest: "sha256:" + "0".repeat(64),
      })).rejects.toMatchObject({ code: "clawhub_confirmed_content_changed" });

      const realTransaction = prisma.$transaction.bind(prisma);
      const injected = vi.spyOn(prisma, "$transaction").mockImplementationOnce((
        operation: unknown,
        options?: Parameters<typeof prisma.$transaction>[1],
      ) => realTransaction(async (tx) => {
        if (typeof operation !== "function") throw new Error("expected an interactive transaction");
        await operation(tx);
        throw new Error("deliberately reject the commit");
      }, options));
      try {
        await expect(installClawHubSkillForWorkspace(scope)).rejects.toThrow("deliberately reject the commit");
      } finally {
        injected.mockRestore();
      }
      expect(await prisma.skillPack.count({ where: { slug: fixture.reference } })).toBe(0);
      const results = await Promise.all([
        installClawHubSkillForWorkspace(scope),
        installClawHubSkillForWorkspace(scope),
      ]);
      expect(results[0]).toEqual(results[1]);
      const stored = await prisma.workspaceSkillInstall.findMany({
        where: { skillPack: { slug: fixture.reference } },
        include: { releases: true, representativeBindings: true },
      });
      expect(stored).toHaveLength(1);
      expect(stored[0]?.releases).toHaveLength(1);
      expect(verifyWorkspaceClawHubTextContent(stored[0]!.releases[0]!))
        .toMatchObject({ instructions: release.instructions, textResources: release.textResources });
      expect(stored[0]?.representativeBindings).toEqual([]);
      expect(stored[0]?.releases[0]?.registryTrustEvidence).toMatchObject({
        scanCheckedAt: release.scanCheckedAt,
        verdictObservedAt: release.verdictObservedAt,
      });
      const tampered = textRelease(fixture.reference, "1.0.0", "Different guide");
      await expect(installClawHubSkillForWorkspace(installScope(fixture, tampered)))
        .rejects.toMatchObject({ statusCode: 409 });
    } finally {
      await cleanup(fixture);
    }
  });

  it("completes original metadata-only releases explicitly and leaves incompatible historical content intact", async () => {
    const fixture = await createFixture();
    const release = textRelease(fixture.reference);
    const scope = installScope(fixture, release);
    try {
      const pack = await prisma.skillPack.create({
        data: {
          source: "CLAWHUB", slug: fixture.reference, ownerHandle: release.ownerHandle,
          displayName: release.displayName, summary: release.summary, capabilityTags: [],
        },
      });
      const install = await prisma.workspaceSkillInstall.create({
        data: {
          ownerId: fixture.ownerId, skillPackId: pack.id, installedVersion: release.version,
          reviewStatus: "NEEDS_REVIEW",
        },
      });
      const historical = await prisma.workspaceSkillRelease.create({
        data: {
          installId: install.id, version: release.version, status: "INSTALLED",
          displayName: release.displayName, summary: release.summary, ownerHandle: release.ownerHandle,
          capabilityTags: [], registryTrustEvidence: { skillManifestDigest: release.registryTrust.skillManifestDigest },
          adoptedAt: new Date(),
        },
      });
      await expect(installClawHubSkillForWorkspace(scope)).rejects.toMatchObject({ code: "clawhub_completion_required" });
      const bad = textRelease(fixture.reference);
      bad.instructions += " altered";
      bad.registryTrust.skillManifestDigest = "sha256:" + hash(bad.instructions);
      bad.contentDigest = clawHubContentDigest(bad);
      await expect(installClawHubSkillForWorkspace({ ...installScope(fixture, bad), operation: "complete" }))
        .rejects.toMatchObject({ statusCode: 409 });
      expect((await prisma.workspaceSkillRelease.findUniqueOrThrow({ where: { id: historical.id } })).instructions)
        .toBeNull();

      const result = await installClawHubSkillForWorkspace({ ...scope, operation: "complete" });
      const replay = await installClawHubSkillForWorkspace({ ...scope, operation: "complete" });
      expect(replay).toEqual(result);
      expect(result.installId).toBe(install.id);
      const stored = await prisma.workspaceSkillRelease.findUniqueOrThrow({ where: { id: historical.id } });
      expect(verifyWorkspaceClawHubTextContent(stored)?.contentDigest).toBe(release.contentDigest);
      expect(stored.registryTrustEvidence).toMatchObject({ legacyCompletion: true });
      const completionEvents = await prisma.eventAudit.count({
        where: { representativeId: fixture.representativeId, type: EventType.SKILL_CONTENT_COMPLETED },
      });
      expect(completionEvents).toBe(1);
    } finally {
      await cleanup(fixture);
    }
  });

  it("has a stable current binding, requires review for changed patch content, and isolates old published pins", async () => {
    const fixture = await createFixture();
    const first = textRelease(fixture.reference);
    const patch = textRelease(fixture.reference, "1.0.1", "Requirement from the patch guide");
    let publishedFixture = false;
    try {
      const initial = await installClawHubSkillForWorkspace(installScope(fixture, first));
      const stored = await prisma.workspaceSkillInstall.findUniqueOrThrow({
        where: { id: initial.installId }, include: { releases: true },
      });
      const v1 = stored.releases[0]!;
      await prisma.workspaceSkillInstall.update({
        where: { id: initial.installId }, data: { updatePolicy: "PATCH_AUTO" },
      });
      await setWorkspaceSkillRepresentativeBinding({
        ownerId: fixture.ownerId, installId: initial.installId,
        representativeSlug: fixture.representativeSlug, enabled: true,
      });
      const published = await prisma.representativeVersion.create({
        data: {
          representativeId: fixture.representativeId,
          versionNumber: 1,
          snapshot: {
            skills: [{
              id: stored.skillPackId, slug: fixture.reference, displayName: first.displayName,
              summary: first.summary, source: "clawhub", version: first.version,
              capabilityTags: [], enabled: true, installStatus: "installed", executesCode: false,
              releaseId: v1.id, contentDigest: v1.contentDigest,
              instructions: "MUST NOT EXPOSE PUBLISHED CLAWHUB TEXT",
              resources: ["MUST NOT EXPOSE PUBLISHED CLAWHUB RESOURCE"],
            }],
          },
        },
      });

      publishedFixture = true;

      await expect(checkClawHubSkillUpdateForWorkspace(installScope(fixture, patch)))
        .resolves.toMatchObject({ status: "update_available" });
      const candidate = await prisma.workspaceSkillRelease.findFirstOrThrow({
        where: { installId: initial.installId, status: "CANDIDATE" }, include: { approvalRequest: true },
      });
      expect(candidate.approvalRequest?.requestPayloadHash).not.toBe(candidate.provenanceDigest);
      const review = {
        ownerId: fixture.ownerId,
        activeRepresentativeSlug: fixture.representativeSlug,
        installId: initial.installId, releaseId: candidate.id, action: "adopt" as const,
      };
      await expect(reviewWorkspaceSkillRelease({
        ...review, registryTextFetch: async () => textRelease(fixture.reference, "1.0.1", "Changed again"),
      })).rejects.toMatchObject({ statusCode: 422 });
      expect((await prisma.workspaceSkillInstall.findUniqueOrThrow({ where: { id: initial.installId } })).installedVersion)
        .toBe("1.0.0");
      await reviewWorkspaceSkillRelease({ ...review, registryTextFetch: async () => patch });
      await expect(installClawHubSkillForWorkspace(installScope(fixture, first)))
        .rejects.toMatchObject({ statusCode: 409 });

      const runtime = await getRepresentativeRuntimeSetupSnapshot(fixture.representativeSlug, published.id);
      expect(runtime?.skillPacks).toContainEqual(expect.objectContaining({ releaseId: v1.id, version: "1.0.0" }));
      expect(JSON.stringify(runtime?.skillPacks)).not.toContain("MUST NOT EXPOSE");
      const request = {
        representativeId: fixture.representativeId, publishedVersionId: published.id,
        releaseId: v1.id, contentDigest: first.contentDigest,
      };
      expect(await resolveClawHubRuntimeRelease(request)).toMatchObject({ instructions: first.instructions });
      expect(await resolveClawHubRuntimeRelease({
        ...request, releaseId: candidate.id, contentDigest: patch.contentDigest,
      })).toBeNull();

      const rollback = { ...review, releaseId: v1.id, action: "rollback" as const };
      await expect(reviewWorkspaceSkillRelease({
        ...rollback, registryTextFetch: async () => textRelease(fixture.reference, "1.0.0", "Tampered"),
      })).rejects.toMatchObject({ statusCode: 422 });
      expect((await prisma.workspaceSkillInstall.findUniqueOrThrow({ where: { id: initial.installId } })).installedVersion)
        .toBe("1.0.1");
      await reviewWorkspaceSkillRelease({ ...rollback, registryTextFetch: async () => first });
      expect((await prisma.workspaceSkillInstall.findUniqueOrThrow({ where: { id: initial.installId } })).installedVersion)
        .toBe("1.0.0");

      await prisma.workspaceSkillRelease.update({
        where: { id: v1.id }, data: { registryTrustEligible: false },
      });
      expect(await resolveClawHubRuntimeRelease(request)).toBeNull();
      await prisma.workspaceSkillRelease.update({
        where: { id: v1.id }, data: { registryTrustEligible: true },
      });

      const answer = {
        schema: "clawhub.skill.security-verdicts.v1",
        items: [] as Array<Record<string, unknown>>,
      };
      vi.stubGlobal("fetch", vi.fn(async () => Response.json(answer)));
      try {
        expect(await resolveClawHubRuntimeRelease({ ...request, fresh: true })).toBeNull();
        expect(await getRepresentativeRuntimeSetupSnapshot(fixture.representativeSlug, published.id))
          .toMatchObject({ skillPacks: [], clawHubCatalogIncomplete: true });

        answer.items.push({
          requestedOwnerHandle: first.ownerHandle,
          requestedSlug: "guide-skill",
          requestedVersion: first.version,
          publisherHandle: first.ownerHandle,
          slug: "guide-skill",
          version: first.version,
          ok: false,
          decision: "fail",
          reasons: ["scan.malicious"],
          security: { status: "malicious", passed: false },
        });
        expect(await resolveClawHubRuntimeRelease({ ...request, fresh: true })).toBeNull();
        expect((await getRepresentativeRuntimeSetupSnapshot(fixture.representativeSlug, published.id))
          ?.clawHubCatalogIncomplete).toBeUndefined();
      } finally {
        vi.unstubAllGlobals();
      }

      await setWorkspaceSkillRepresentativeBinding({
        ownerId: fixture.ownerId, installId: initial.installId,
        representativeSlug: fixture.representativeSlug, enabled: false,
      });
      expect(await resolveClawHubRuntimeRelease(request)).toBeNull();
    } finally {
      // Published snapshots are immutable. Their synthetic fixture lives only in
      // the disposable PostgreSQL database used by the release pin tests.
      if (!publishedFixture) await cleanup(fixture);
    }
  });
});

async function createFixture() {
  const nonce = randomUUID().slice(0, 12);
  const owner = await prisma.owner.create({ data: { displayName: "C014 skill content probe" } });
  const other = await prisma.owner.create({ data: { displayName: "C014 skill foreign owner" } });
  const representative = await prisma.representative.create({
    data: {
      ownerId: owner.id, slug: `c014-rep-${nonce}`, displayName: "C014 representative",
      tone: "direct", roleSummary: "For local consistency checks", languages: ["en"],
      handoffPrompt: "", allowedSkills: [], actionGate: {}, freeScope: [], paywalledIntents: [],
    },
  });
  return {
    reference: `@c014-${nonce}/guide-skill`, ownerId: owner.id, otherOwnerId: other.id,
    representativeId: representative.id, representativeSlug: representative.slug,
  };
}
type Fixture = Awaited<ReturnType<typeof createFixture>>;

function installScope(fixture: Fixture, release: ClawHubTextRelease) {
  return {
    ownerId: fixture.ownerId, activeRepresentativeSlug: fixture.representativeSlug,
    skillPackSlug: fixture.reference, version: release.version, contentDigest: release.contentDigest,
    registryTextFetch: async () => release,
  };
}

async function cleanup(fixture: Fixture) {
  await prisma.eventAudit.deleteMany({ where: { representativeId: fixture.representativeId } });
  await prisma.approvalRequest.deleteMany({ where: { representativeId: fixture.representativeId } });
  await prisma.representativeSkillPack.deleteMany({ where: { representativeId: fixture.representativeId } });
  await prisma.representativeVersion.deleteMany({ where: { representativeId: fixture.representativeId } });
  await prisma.workspaceSkillInstall.deleteMany({ where: { ownerId: fixture.ownerId } });
  await prisma.skillPack.deleteMany({ where: { slug: fixture.reference } });
  await prisma.representative.delete({ where: { id: fixture.representativeId } });
  await prisma.owner.deleteMany({ where: { id: { in: [fixture.ownerId, fixture.otherOwnerId] } } });
}

function textRelease(reference: string, version = "1.0.0", guide = "Use the partner's direct language."): ClawHubTextRelease {
  const ownerHandle = reference.split("/")[0]!.slice(1);
  const instructions = "# Rewrite method\nRead references/guide.md and apply its rules.";
  const verdictObservedAt = Date.now();
  const scanCheckedAt = verdictObservedAt - 90 * 24 * 60 * 60 * 1000;
  const resource = { path: "references/guide.md", text: guide, size: Buffer.byteLength(guide), sha256: hash(guide) };
  const content = {
    instructions, textResources: [resource], contentIndex: { required: [resource.path], scenes: {}, evidence: {} },
  };
  return {
    id: `clawhub:${reference}`, slug: reference, displayName: "Text workflow probe",
    source: "clawhub", summary: "Test-only rewriting guidance", version, ownerHandle,
    capabilityTags: [], executesCode: false, enabled: false, installStatus: "available",
    runtimeRequirements: {
      requiredEnv: [], optionalEnv: [], requiredBins: [], anyBins: [], configPaths: [],
      operatingSystems: [], installKinds: [], always: false,
    },
    registryTrust: {
      source: "clawhub-verify-v1", version, verified: true, decision: "pass", securityStatus: "clean",
      exactVersionMatch: true, exactPublisherMatch: true, skillManifestFetched: true, skillManifestParsed: true,
      skillManifestDigest: "sha256:" + hash(instructions), metadataOnlyAutoUpdateEligible: true,
      reasons: [], checkedAt: scanCheckedAt,
    },
    ...content, scanCheckedAt, verdictObservedAt, excluded: [], contentDigest: clawHubContentDigest(content),
  };
}

function hash(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
