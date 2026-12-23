import { readWorkspaceDraft, saveWorkspaceDraft } from "../src/workspace/editor";
import { completeSyntheticSetup, reviewSyntheticPublication } from "./publication-fixture";
import { createHash, randomUUID } from "node:crypto";

import * as runtime from "@delegate/model-runtime/v2";
import { builtinSpreadsheetAnalysisSkill } from "@delegate/domain";
import { clawHubContentDigest } from "@delegate/registry";
import { Prisma, type WorkspaceSkillInstall } from "@prisma/client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { buildBuiltinWorkspaceSkillReleaseData } from "../src/builtin-skill-releases";
import { publishRepresentativeVersion } from "../src/conversation-platform";
import { prisma } from "../src/prisma";
import { recordClawHubWorkspaceVerdictDenial } from "../src/clawhub-runtime-release";
import { refreshPinnedSkillPublication, validateSkillPublication } from "../src/skill-publication";
import { resolveClawHubRuntimeRelease } from "../src/representative-setup";
import { clawHubSkillMatchingRules } from "../src/clawhub-skill-adapter";
import { buildSkillReleaseDigest } from "../src/skill-release-metadata";
import { beginSkillTrial, finishSkillTrial, confirmSkillTrial, loadSkillTrialDraft } from "../src/skill-trial";

const enabled = process.env.DELEGATE_POSTGRES_E2E === "1";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !url.pathname.endsWith("_test")) {
    throw new Error("Skill trial publication retains immutable snapshots and requires a disposable local *_test database.");
  }
}

const suite = enabled ? describe : describe.skip;

suite("ClawHub trial credentials and publication on PostgreSQL", () => {
  afterAll(async () => prisma.$disconnect());
  afterEach(() => vi.unstubAllGlobals());

  it("publishes without a trial or a Registry request when the draft has no skill binding", async () => {
    const owner = await createOwner();
    const rep = await createRepresentative(owner.id);
    const registry = vi.fn(() => { throw new Error("unexpected Registry request"); });
    vi.stubGlobal("fetch", registry);

    const published = await publish(rep);
    expect(published.versionNumber).toBe(1);
    expect(published.snapshot).toMatchObject({ skills: [] });
    expect(await prisma.representativeSkillTrial.count({ where: { representativeId: rep.id } })).toBe(0);
    expect(registry).not.toHaveBeenCalled();
  });

  it("publishes built-in skills without a trial and rejects missing or changed spreadsheet instructions", async () => {
    const owner = await createOwner();
    const rep = await createRepresentative(owner.id);
    const registry = vi.fn(async () => { throw new Error("unexpected registry or model request"); });
    vi.stubGlobal("fetch", registry);
    const skill = builtinSpreadsheetAnalysisSkill;
    const pack = await prisma.skillPack.upsert({
      where: { source_slug: { source: "BUILTIN", slug: skill.slug } },
      update: {},
      create: { source: "BUILTIN", slug: skill.slug, displayName: skill.displayName, summary: skill.summary,
        capabilityTags: skill.capabilityTags, executesCode: skill.executesCode },
    });
    const install = await prisma.workspaceSkillInstall.create({
      data: { ownerId: owner.id, skillPackId: pack.id, installedVersion: skill.version },
    });
    await prisma.workspaceSkillRelease.create({ data: {
      ...buildBuiltinWorkspaceSkillReleaseData(skill), version: skill.version,
      installId: install.id, status: "INSTALLED", displayName: skill.displayName, summary: skill.summary,
      capabilityTags: skill.capabilityTags, executesCode: skill.executesCode, adoptedAt: new Date(),
    } });
    await bind(rep, install);
    const published = await publish(rep);
    expect(published).toMatchObject({ versionNumber: 1 });
    const original = published.snapshot as Prisma.InputJsonObject;
    const { instructions: _body, instructionsSha256: _digest, ...metadata } = skill;
    const validate = (item: typeof metadata) => prisma.$transaction(tx => validateSkillPublication(tx, {
      representativeSlug: rep.slug, ownerId: owner.id, representativeId: rep.id, activeVersionId: published.id,
      checked: new Map(), snapshot: { ...original, skills: [{ ...item, id: pack.id }] }, pinned: true,
    }));
    await expect(validate(metadata)).rejects.toThrow("Skill verification");
    const changed = { ...skill, instructions: "changed" };
    await expect(validate(changed)).rejects.toThrow("Skill verification");
    expect(registry).not.toHaveBeenCalled();
    expect(await prisma.representativeSkillTrial.count({ where: { representativeId: rep.id } })).toBe(0);
  });

  it("never consumes a confirmed credential, including on a retried first publication", async () => {
    const fixture = await createFixture();
    const verdict = stubVerdict(fixture);
    const trial = await createSuccessfulTrial(fixture, fixture.rep);

    expect(await trialState(trial.id)).toMatchObject({ confirmedAt: null, consumedAt: null });

    const wrongOwner = await createOwner();
    await expect(confirmSkillTrial({ slug: fixture.rep.slug, ownerId: wrongOwner.id, id: trial.id, proof: trial.proof }))
      .rejects.toThrow();
    await expect(publish(fixture.rep, wrongOwner.id)).rejects.toThrow();
    await expect(assertUnpublished(fixture.rep)).resolves.toBeUndefined();

    await confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id, proof: trial.proof });
    const requestsBeforePublish = verdict.request.mock.calls.length;
    const reviewed = await reviewSyntheticPublication(fixture.rep.slug, fixture.rep.ownerId);
    const commit = vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(publishConflict());
    const first = await publishRepresentativeVersion(reviewed).finally(() => commit.mockRestore());
    expect(verdict.request).toHaveBeenCalledTimes(requestsBeforePublish + 1);
    expect(await prisma.representativeVersion.count({ where: { representativeId: fixture.rep.id } })).toBe(1);
    expect(await prisma.representativeContextSync.count({ where: { representativeId: fixture.rep.id } })).toBe(1);
    expect(await prisma.eventAudit.count({
      where: { representativeId: fixture.rep.id, type: "REPRESENTATIVE_VERSION_PUBLISHED" },
    })).toBe(1);
    expect(first).toMatchObject({
      representativeId: fixture.rep.id,
      versionNumber: 1,
      snapshot: { skills: [expect.objectContaining({
        releaseId: fixture.release.id,
        contentDigest: fixture.contentDigest,
        version: fixture.release.version,
      })] },
    });
    expect(JSON.stringify(first.snapshot)).not.toContain(fixture.instructions);
    expect(await trialState(trial.id)).toMatchObject({ confirmedAt: expect.any(Date), consumedAt: null });
    expect(await prisma.conversation.count({ where: { representativeId: fixture.rep.id } })).toBe(0);
    // A lost confirmation reply can be recovered even if the draft has since been published.
    await expect(confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id, proof: trial.proof }))
      .resolves.toBeUndefined();

    await prisma.representative.update({ where: { id: fixture.rep.id }, data: { tone: "Shorter sentences" } });
    const second = await publish(fixture.rep);
    expect(second.versionNumber).toBe(2);
    expect(await prisma.representativeSkillTrial.count({ where: { representativeId: fixture.rep.id } })).toBe(1);
    expect(verdict.request).toHaveBeenCalled();
  });

  it("invalidates stale matching rules and model budgets without changing prior publication evidence", async () => {
    const fixture = await createFixture();
    stubVerdict(fixture);
    const trial = await createSuccessfulTrial(fixture, fixture.rep);
    const confirm = () => confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id, proof: trial.proof });
    const original = { ...clawHubSkillMatchingRules };
    try {
      vi.stubEnv("DELEGATE_V2_MODEL_ID", "other-model");
      await expect(confirm()).rejects.toThrow("Run and confirm");
      vi.unstubAllEnvs();
      vi.stubEnv("DELEGATE_V2_TOOL_OUTPUT_BYTES", "768");
      await expect(confirm()).rejects.toThrow("Run and confirm");
      vi.unstubAllEnvs();
      Object.assign(clawHubSkillMatchingRules, { version: 99, digest: "a".repeat(64) });
      await expect(confirm()).rejects.toThrow("Run and confirm");
      Object.assign(clawHubSkillMatchingRules, original);
      await confirm();
      const version = await publish(fixture.rep);
      Object.assign(clawHubSkillMatchingRules, { version: 99, digest: "a".repeat(64) });
      const stored = await prisma.representativeVersion.findUniqueOrThrow({ where: { id: version.id } });
      expect(stored.snapshot).toMatchObject({ skillMatchingRules: original });
    } finally {
      vi.unstubAllEnvs();
      Object.assign(clawHubSkillMatchingRules, original);
    }
  });

  it("invalidates an earlier trial when the platform revision changes, without blocking publication", async () => {
    const fixture = await createFixture();
    const verdict = stubVerdict(fixture);
    const trial = await createSuccessfulTrial(fixture, fixture.rep);
    const live = runtime.readPlatformSystemPrompt(true);
    const platform = vi.spyOn(runtime, "readPlatformSystemPrompt").mockReturnValue({ ...live, revision: "f".repeat(64) });
    try {
      await expect(confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id, proof: trial.proof }))
        .rejects.toThrow("Run and confirm");
      await expect(publish(fixture.rep)).resolves.toMatchObject({ versionNumber: 1 });
      expect(await trialState(trial.id)).toEqual({ confirmedAt: null, consumedAt: null });
      expect(verdict.request).toHaveBeenCalledTimes(1);
    } finally {
      platform.mockRestore();
    }
  });

  it("does not let another representative in the same workspace reuse an existing trial", async () => {
    const fixture = await createFixture();
    const other = await createRepresentative(fixture.rep.ownerId);
    await bind(other, fixture.install);
    stubVerdict(fixture);

    const trial = await createSuccessfulTrial(fixture, fixture.rep);
    await confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id, proof: trial.proof });
    await expect(confirmSkillTrial({ slug: other.slug, ownerId: other.ownerId, id: trial.id, proof: trial.proof }))
      .rejects.toThrow("Run and confirm a new skill trial");
    await expect(publish(other)).resolves.toMatchObject({ representativeId: other.id });
    expect((await trialState(trial.id)).consumedAt).toBeNull();

    await publish(fixture.rep);
    expect((await trialState(trial.id)).consumedAt).toBeNull();
    expect(await prisma.representativeSkillTrial.count({ where: { representativeId: other.id } })).toBe(0);
  });

  it("publishes without a trial service, and never uses a stale trial as approval", async () => {
    const fixture = await createFixture();
    const verdict = stubVerdict(fixture);
    const stale = await createSuccessfulTrial(fixture, fixture.rep);
    const target = { slug: fixture.rep.slug, ownerId: fixture.rep.ownerId };
    const draft = await readWorkspaceDraft(target);
    await saveWorkspaceDraft(target, { action: "save", scope: "representative", selection: draft.selection,
      operationId: randomUUID(), expectedRevision: draft.representative.revisionId, text: "[开]\n# Tone\nEdited draft" });
    await expect(confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: stale.id, proof: stale.proof }))
      .rejects.toThrow("Run and confirm a new skill trial");
    const realTransaction = prisma.$transaction.bind(prisma);
    const transaction = vi.spyOn(prisma, "$transaction").mockImplementation((
      operation: unknown,
      options?: Parameters<typeof prisma.$transaction>[1],
    ) => realTransaction(async tx => {
      if (typeof operation !== "function") throw new Error("expected an interactive publish transaction");
      return operation(new Proxy(tx, {
        get(target, key) {
          if (key === "representativeSkillTrial") throw new Error("trial service unavailable");
          return Reflect.get(target, key);
        },
      }));
    }, options));
    try {
      await expect(publish(fixture.rep)).resolves.toMatchObject({ versionNumber: 1 });
      expect(verdict.request).toHaveBeenCalledTimes(1);
    } finally {
      transaction.mockRestore();
    }
    expect(await trialState(stale.id)).toEqual({ confirmedAt: null, consumedAt: null });
  });

  it("rechecks the official deadline after a serializable write conflict", async () => {
    const fixture = await createFixture();
    const trial = await createSuccessfulTrial(fixture, fixture.rep);
    await confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id, proof: trial.proof });
    const start = Date.now() + 100;
    const expiry = start + 2000;
    const verdict = stubVerdict(fixture, expiry);
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const approved = await reviewSyntheticPublication(fixture.rep.slug, fixture.rep.ownerId);
    const transaction = vi.spyOn(prisma, "$transaction").mockImplementationOnce(() => {
      clock.mockReturnValue(expiry);
      return Promise.reject(publishConflict());
    });
    try {
      await expect(publishRepresentativeVersion(approved)).rejects.toThrow("Skill verification");
      expect(transaction.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(verdict.request).toHaveBeenCalledTimes(1);
      expect((await trialState(trial.id)).consumedAt).toBeNull();
      await assertUnpublished(fixture.rep);
    } finally {
      transaction.mockRestore();
      clock.mockRestore();
    }
  });

  it("rolls back the pin without consuming a credential if the official verdict expires before publishing commits", async () => {
    const fixture = await createFixture();
    const trial = await createSuccessfulTrial(fixture, fixture.rep);
    await confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id, proof: trial.proof });
    const start = Date.now() + 100;
    const expiry = start + 2000;
    stubVerdict(fixture, expiry);
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const realTransaction = prisma.$transaction.bind(prisma);
    const transaction = vi.spyOn(prisma, "$transaction").mockImplementation((
      operation: unknown,
      options?: Parameters<typeof prisma.$transaction>[1],
    ) => realTransaction(async tx => {
      if (typeof operation !== "function") throw new Error("expected an interactive publish transaction");
      const versions = new Proxy(tx.representativeVersion, {
        get(target, key) {
          if (key === "create") {
            return async (args: Prisma.RepresentativeVersionCreateArgs) => {
              const created = await target.create(args);
              clock.mockReturnValue(expiry);
              return created;
            };
          }
          return Reflect.get(target, key);
        },
      });
      return operation(new Proxy(tx, {
        get(target, key) { return key === "representativeVersion" ? versions : Reflect.get(target, key); },
      }));
    }, options));
    try {
      await expect(publish(fixture.rep)).rejects.toThrow("Skill verification");
      await assertUnpublished(fixture.rep);
      expect((await trialState(trial.id)).consumedAt).toBeNull();
    } finally {
      transaction.mockRestore();
      clock.mockRestore();
    }
  });

  it("retains a revocation committed while an earlier clean publication lookup is in flight", async () => {
    const fixture = await createFixture();
    const verdict = stubVerdict(fixture);
    const fetchClean = verdict.request.getMockImplementation()!;
    verdict.request.mockImplementationOnce(async (...args) => {
      await recordClawHubWorkspaceVerdictDenial({
        ownerId: fixture.rep.ownerId, slug: fixture.slug, ownerHandle: fixture.ownerHandle,
        version: fixture.release.version, verdictObservedAt: Date.now(),
      });
      return fetchClean(...args);
    });
    await expect(publish(fixture.rep)).rejects.toThrow("Skill verification");
    await assertUnpublished(fixture.rep);
    const release = await prisma.workspaceSkillRelease.findUniqueOrThrow({ where: { id: fixture.release.id } });
    expect(release.registryTrustEvidence).toMatchObject({ verdictInvalidatedAt: expect.any(Number), verdictUnavailable: false });
    expect(await resolveClawHubRuntimeRelease({ ownerId: fixture.rep.ownerId, representativeId: fixture.rep.id,
      releaseId: fixture.release.id, contentDigest: fixture.contentDigest })).toBeNull();
    expect(verdict.request).toHaveBeenCalledTimes(1);
  });

  it("does not reuse an earlier check after a subsequent denial and fresh reapproval", async () => {
    const fixture = await createFixture();
    const verdict = stubVerdict(fixture);
    const published = await publish(fixture.rep);
    const snapshot = published.snapshot as Prisma.InputJsonObject;
    const scope = { representativeId: fixture.rep.id, ownerId: fixture.rep.ownerId, snapshot };
    const checked = await refreshPinnedSkillPublication(scope);
    verdict.setClean(false);
    await expect(refreshPinnedSkillPublication(scope)).rejects.toThrow("Skill verification");
    verdict.setClean(true);
    const current = await refreshPinnedSkillPublication(scope);
    const validate = (proof: typeof checked) => prisma.$transaction(tx => validateSkillPublication(tx, {
      ...scope, representativeSlug: fixture.rep.slug, activeVersionId: published.id, checked: proof, pinned: true,
    }));
    await expect(validate(checked)).rejects.toThrow("Skill verification");
    await expect(validate(current)).resolves.toBeTypeOf("function");
    await prisma.representativeSkillPack.updateMany({ where: { representativeId: fixture.rep.id }, data: { enabled: false } });
    await expect(validate(current)).rejects.toThrow("Skill verification");
    expect(verdict.request).toHaveBeenCalledTimes(4);
  });

  it("blocks a pinned publication when a linked MCP binding is no longer authorized", async () => {
    const fixture = await createFixture();
    stubVerdict(fixture);
    const link = await prisma.representativeSkillPack.findFirstOrThrow({ where: { representativeId: fixture.rep.id } });
    const mcp = await prisma.representativeMcpBinding.create({ data: {
      representativeId: fixture.rep.id, representativeSkillPackLinkId: link.id, slug: "writing",
      displayName: "Synthetic tool", serverUrl: "https://mcp.invalid/mcp", allowedToolNames: ["read"],
      enabled: true, approvalRequired: true,
    } });
    const published = await publish(fixture.rep);
    const snapshot = published.snapshot as Prisma.InputJsonObject;
    const scope = { representativeId: fixture.rep.id, ownerId: fixture.rep.ownerId, snapshot };
    const checked = await refreshPinnedSkillPublication(scope);
    await prisma.representativeMcpBinding.update({ where: { id: mcp.id }, data: { enabled: false } });
    await expect(prisma.$transaction(tx => validateSkillPublication(tx, {
      ...scope, representativeSlug: fixture.rep.slug, activeVersionId: published.id, checked, pinned: true,
    }))).rejects.toThrow("Skill verification");
  });

  it("blocks publication with a pending release approval and preserves the trial", async () => {
    const fixture = await createFixture();
    stubVerdict(fixture);
    const trial = await createSuccessfulTrial(fixture, fixture.rep);
    await prisma.approvalRequest.create({ data: {
      representativeId: fixture.rep.id, workspaceSkillReleaseId: fixture.release.id,
      status: "PENDING", reason: "skill_version_update_review", requestedActionSummary: "Review", riskSummary: "Synthetic",
    } });
    await expect(publish(fixture.rep)).rejects.toThrow("Skill verification");
    expect((await trialState(trial.id)).consumedAt).toBeNull();
    await assertUnpublished(fixture.rep);
  });

  it("rejects lost trust or review without requesting a trial or registry verdict", async () => {
    const fixture = await createFixture();
    const verdict = stubVerdict(fixture);
    await prisma.workspaceSkillInstall.update({ where: { id: fixture.install.id }, data: { reviewStatus: "REJECTED" } });
    await expect(publish(fixture.rep)).rejects.toThrow("Skill verification");
    await prisma.workspaceSkillInstall.update({ where: { id: fixture.install.id }, data: { reviewStatus: "APPROVED" } });
    await prisma.workspaceSkillRelease.update({ where: { id: fixture.release.id }, data: { registryTrustEligible: false } });
    await expect(publish(fixture.rep)).rejects.toThrow("Skill verification");
    expect(verdict.request).not.toHaveBeenCalled();
    await assertUnpublished(fixture.rep);
  });

  it("preserves an unused confirmation when the Registry revokes a version before publication and blocks a published version when revoked afterwards", async () => {
    const fixture = await createFixture();
    const verdict = stubVerdict(fixture);
    const trial = await createSuccessfulTrial(fixture, fixture.rep);
    await confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id, proof: trial.proof });

    verdict.setClean(false);
    await expect(publish(fixture.rep)).rejects.toThrow("Skill verification is unavailable");
    expect((await trialState(trial.id)).consumedAt).toBeNull();
    await assertUnpublished(fixture.rep);

    verdict.setClean(true);
    const version = await publish(fixture.rep);
    const pinned = {
      representativeId: fixture.rep.id,
      publishedVersionId: version.id,
      releaseId: fixture.release.id,
      contentDigest: fixture.contentDigest,
    };
    await expect(resolveClawHubRuntimeRelease(pinned)).resolves.toMatchObject({ instructions: fixture.instructions });
    const frozen = version.snapshot;

    verdict.setClean(false);
    await expect(resolveClawHubRuntimeRelease({ ...pinned, fresh: true })).resolves.toBeNull();
    await expect(resolveClawHubRuntimeRelease(pinned)).resolves.toBeNull();
    expect((await prisma.representativeVersion.findUniqueOrThrow({ where: { id: version.id } })).snapshot).toEqual(frozen);
    expect((await prisma.representative.findUniqueOrThrow({ where: { id: fixture.rep.id } })).activeVersionId).toBe(version.id);
    expect((await trialState(trial.id)).consumedAt).toBeNull();
  });
});

async function createOwner() {
  return prisma.owner.create({ data: { displayName: "Synthetic skill trial workspace" } });
}

async function createRepresentative(ownerId: string) {
  const rep = await prisma.representative.create({
    data: {
      ownerId, slug: `skill-trial-${randomUUID()}`, displayName: "Trial fixture", roleSummary: "Writing guidance",
      tone: "Neutral", languages: ["en"], freeScope: [], paywalledIntents: [], handoffPrompt: "Synthetic",
      allowedSkills: [], actionGate: {}, humanInLoop: false, publicMode: true, computeEnabled: false,
      knowledgePack: { create: {
        identitySummary: "Synthetic trial representative",
        faq: [{ id: "trial-qa", title: "Writing", kind: "faq", summary: "Synthetic published fact" }],
        materials: [], policies: [],
      } },
    },
  });
  await completeSyntheticSetup(rep.slug);
  return rep;
}

type Representative = Awaited<ReturnType<typeof createRepresentative>>;

async function createFixture() {
  const owner = await createOwner();
  const rep = await createRepresentative(owner.id);
  const ownerHandle = `trial-${randomUUID().slice(0, 12)}`;
  const slug = "writing-guide";
  const skill = await prisma.skillPack.create({
    data: {
      source: "CLAWHUB", slug: `@${ownerHandle}/${slug}`, displayName: "Synthetic writing skill",
      summary: "A controlled rewriting example", ownerHandle, capabilityTags: [],
    },
  });
  const install = await prisma.workspaceSkillInstall.create({
    data: { ownerId: owner.id, skillPackId: skill.id, installedVersion: "1.0.0" },
  });
  const instructions = "Rewrite the synthetic input without changing its facts.";
  const content = {
    instructions,
    textResources: [],
    contentIndex: { required: [], scenes: {}, evidence: {} },
  };
  const contentDigest = clawHubContentDigest(content);
  const scanCheckedAt = Date.now() - 5_000;
  const release = await prisma.workspaceSkillRelease.create({
    data: {
      ...content, contentDigest, instructionsSha256: sha(instructions),
      installId: install.id, version: "1.0.0", status: "INSTALLED",
      displayName: skill.displayName, summary: skill.summary, ownerHandle,
      capabilityTags: [], adoptedAt: new Date(), registryTrustEligible: true, registryVerified: true,
      registryTrustSource: "clawhub-verify-v1",
      provenanceDigest: buildSkillReleaseDigest({ slug: skill.slug, displayName: skill.displayName,
        summary: skill.summary, version: "1.0.0", ownerHandle, runtimeRequirements: null, executesCode: false, capabilityTags: [],
        manifestDigest: "sha256:" + sha(instructions) }),
      registryTrustEvidence: { scanCheckedAt, verdictObservedAt: Date.now(), source: "clawhub-verify-v1",
        version: "1.0.0", verified: true, exactVersionMatch: true, exactPublisherMatch: true,
        decision: "pass", securityStatus: "clean", skillManifestFetched: true, skillManifestParsed: true,
        metadataOnlyAutoUpdateEligible: true, reasons: [], skillManifestDigest: "sha256:" + sha(instructions) },
    },
  });
  await bind(rep, install);
  // The publication service creates immutable versions; the isolated *_test
  // database owns these synthetic fixtures and cleans them up on disposal.
  return { rep, install, release, contentDigest, instructions, ownerHandle, scanCheckedAt, slug };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

function bind(rep: Representative, install: WorkspaceSkillInstall) {
  return prisma.representativeSkillPack.create({
    data: {
      representativeId: rep.id, skillPackId: install.skillPackId, workspaceInstallId: install.id,
      enabled: true, installStatus: "installed", installedVersion: install.installedVersion,
      installedAt: new Date(),
    },
  });
}

function stubVerdict(fixture: Fixture, expiresAt?: number) {
  let clean = true;
  const request = vi.fn(async (input: URL | string | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.pathname).toBe("/api/v1/skills/-/security-verdicts");
    expect(init?.method).toBe("POST");
    return Response.json({
      schema: "clawhub.skill.security-verdicts.v1",
      items: [{
        requestedOwnerHandle: fixture.ownerHandle, requestedSlug: fixture.slug,
        requestedVersion: fixture.release.version,
        publisherHandle: fixture.ownerHandle, slug: fixture.slug, version: fixture.release.version,
        ok: clean, decision: clean ? "pass" : "fail", reasons: clean ? [] : ["scan.malicious"],
        checkedAt: fixture.scanCheckedAt,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        security: { status: clean ? "clean" : "malicious", passed: clean },
      }],
    });
  });
  vi.stubGlobal("fetch", request);
  return { request, setClean: (value: boolean) => { clean = value; } };
}

async function createSuccessfulTrial(fixture: Fixture, rep: Representative) {
  const { fingerprint } = await loadSkillTrialDraft(rep.slug, rep.ownerId, prisma, fixture.release.id);
  const proof = { operationId: randomUUID(), mode: "try" as const, candidateText: "Synthetic answer" };
  const op = { ownerId: rep.ownerId, representativeId: rep.id, slug: rep.slug, releaseId: fixture.release.id,
    contentDigest: fixture.contentDigest, fingerprint, operationId: proof.operationId, mode: proof.mode,
    explicit: true, text: "Synthetic task" };
  expect(await beginSkillTrial(op)).toBeNull();
  const trial = await finishSkillTrial({ op, instructionSources: [], success: true, candidateText: proof.candidateText, sources: [],
    candidateRun: randomUUID(), evidence: sha("Synthetic successful delivery evidence for the transaction test") });
  if (!trial) throw new Error("Missing trial");
  return { id: trial.id, proof };
}

async function publish(rep: Representative, ownerId = rep.ownerId) {
  return publishRepresentativeVersion(await reviewSyntheticPublication(rep.slug, ownerId));
}

function trialState(id: string) {
  return prisma.representativeSkillTrial.findUniqueOrThrow({
    where: { id }, select: { confirmedAt: true, consumedAt: true },
  });
}

async function assertUnpublished(rep: Representative) {
  expect(await prisma.representativeVersion.count({ where: { representativeId: rep.id } })).toBe(0);
  expect((await prisma.representative.findUniqueOrThrow({ where: { id: rep.id } })).activeVersionId).toBeNull();
}

function publishConflict() {
  return new Prisma.PrismaClientKnownRequestError("Synthetic serialization failure", {
    code: "P2034",
    clientVersion: Prisma.prismaVersion.client,
  });
}

function sha(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
