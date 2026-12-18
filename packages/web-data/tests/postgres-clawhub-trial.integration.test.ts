import { createHash, randomUUID } from "node:crypto";

import { clawHubContentDigest } from "@delegate/registry";
import { Prisma, type WorkspaceSkillInstall } from "@prisma/client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { publishRepresentativeVersion } from "../src/conversation-platform";
import { prisma } from "../src/prisma";
import { resolveClawHubRuntimeRelease } from "../src/representative-setup";
import { clawHubSkillMatchingRules } from "../src/clawhub-skill-adapter";
import { confirmSkillTrial, loadSkillTrialDraft } from "../src/skill-trial";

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

  it("only consumes a matching confirmed credential and permits later publication of the same binding", async () => {
    const fixture = await createFixture();
    const verdict = stubVerdict(fixture);
    const trial = await createSuccessfulTrial(fixture, fixture.rep);

    await expect(publish(fixture.rep)).rejects.toThrow("Run and confirm a new skill trial");
    await expect(assertUnpublished(fixture.rep)).resolves.toBeUndefined();
    expect(await trialState(trial.id)).toMatchObject({ confirmedAt: null, consumedAt: null });

    const wrongOwner = await createOwner();
    await expect(confirmSkillTrial({ slug: fixture.rep.slug, ownerId: wrongOwner.id, id: trial.id }))
      .rejects.toThrow();
    await expect(publish(fixture.rep, wrongOwner.id)).rejects.toThrow();
    await expect(assertUnpublished(fixture.rep)).resolves.toBeUndefined();

    await confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id });
    const requestsBeforePublish = verdict.request.mock.calls.length;
    const commit = vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(publishConflict());
    const first = await publish(fixture.rep).finally(() => commit.mockRestore());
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
    expect(await trialState(trial.id)).toMatchObject({ confirmedAt: expect.any(Date), consumedAt: expect.any(Date) });
    expect(await prisma.conversation.count({ where: { representativeId: fixture.rep.id } })).toBe(0);
    await expect(confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id }))
      .rejects.toThrow("Run and confirm a new skill trial");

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
    const confirm = () => confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id });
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

  it("does not let another representative in the same workspace reuse an existing trial", async () => {
    const fixture = await createFixture();
    const other = await createRepresentative(fixture.rep.ownerId);
    await bind(other, fixture.install);
    stubVerdict(fixture);

    const trial = await createSuccessfulTrial(fixture, fixture.rep);
    await confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id });
    await expect(confirmSkillTrial({ slug: other.slug, ownerId: other.ownerId, id: trial.id }))
      .rejects.toThrow("Run and confirm a new skill trial");
    await expect(publish(other)).rejects.toThrow("Run and confirm a new skill trial");
    expect((await trialState(trial.id)).consumedAt).toBeNull();

    await publish(fixture.rep);
    expect((await trialState(trial.id)).consumedAt).toBeInstanceOf(Date);
    await expect(publish(other)).rejects.toThrow("Run and confirm a new skill trial");
    await assertUnpublished(other);
  });

  it("rolls back a credential consumed in the publish transaction when the draft changes concurrently", async () => {
    const fixture = await createFixture();
    stubVerdict(fixture);
    const trial = await createSuccessfulTrial(fixture, fixture.rep);
    await confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id });

    let interleaved = false;
    const realTransaction = prisma.$transaction.bind(prisma);
    const transaction = vi.spyOn(prisma, "$transaction").mockImplementation((
      operation: unknown,
      options?: Parameters<typeof prisma.$transaction>[1],
    ) => realTransaction(async (tx) => {
      if (typeof operation !== "function") throw new Error("expected an interactive publish transaction");
      const trials = new Proxy(tx.representativeSkillTrial, {
        get(target, key) {
          if (key === "updateMany") {
            return async (args: Prisma.RepresentativeSkillTrialUpdateManyArgs) => {
              const result = await target.updateMany(args);
              if (!interleaved && args.data.consumedAt && result.count === 1) {
                interleaved = true;
                await prisma.representative.update({
                  where: { id: fixture.rep.id }, data: { tone: "Concurrent draft edit" },
                });
              }
              return result;
            };
          }
          return Reflect.get(target, key);
        },
      });
      return operation(new Proxy(tx, {
        get(target, key) { return key === "representativeSkillTrial" ? trials : Reflect.get(target, key); },
      }));
    }, options));

    try {
      await expect(publish(fixture.rep)).rejects.toThrow("Run and confirm a new skill trial");
      expect(transaction.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      transaction.mockRestore();
    }
    expect(interleaved).toBe(true);
    expect((await trialState(trial.id)).consumedAt).toBeNull();
    await assertUnpublished(fixture.rep);
    await expect(confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id }))
      .rejects.toThrow("Run and confirm a new skill trial");
    await expect(publish(fixture.rep)).rejects.toThrow("Run and confirm a new skill trial");

    const fresh = await createSuccessfulTrial(fixture, fixture.rep);
    await confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: fresh.id });
    await expect(publish(fixture.rep)).resolves.toMatchObject({ versionNumber: 1 });
    expect((await trialState(trial.id)).consumedAt).toBeNull();
    expect((await trialState(fresh.id)).consumedAt).toBeInstanceOf(Date);
  });

  it("rechecks the official deadline after a serializable write conflict", async () => {
    const fixture = await createFixture();
    const trial = await createSuccessfulTrial(fixture, fixture.rep);
    await confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id });
    const start = Date.now() + 100;
    const expiry = start + 2000;
    const verdict = stubVerdict(fixture, expiry);
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const transaction = vi.spyOn(prisma, "$transaction").mockImplementationOnce(() => {
      clock.mockReturnValue(expiry);
      return Promise.reject(publishConflict());
    });
    try {
      await expect(publish(fixture.rep)).rejects.toThrow("Run and confirm a new skill trial");
      expect(transaction.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(verdict.request).toHaveBeenCalledTimes(1);
      expect((await trialState(trial.id)).consumedAt).toBeNull();
      await assertUnpublished(fixture.rep);
    } finally {
      transaction.mockRestore();
      clock.mockRestore();
    }
  });

  it("rolls back the pin and credential if the official verdict expires before publishing commits", async () => {
    const fixture = await createFixture();
    const trial = await createSuccessfulTrial(fixture, fixture.rep);
    await confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id });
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
      await expect(publish(fixture.rep)).rejects.toThrow("Run and confirm a new skill trial");
      await assertUnpublished(fixture.rep);
      expect((await trialState(trial.id)).consumedAt).toBeNull();
    } finally {
      transaction.mockRestore();
      clock.mockRestore();
    }
  });

  it("preserves an unused confirmation when the Registry revokes a version before publication and blocks a published version when revoked afterwards", async () => {
    const fixture = await createFixture();
    const verdict = stubVerdict(fixture);
    const trial = await createSuccessfulTrial(fixture, fixture.rep);
    await confirmSkillTrial({ slug: fixture.rep.slug, ownerId: fixture.rep.ownerId, id: trial.id });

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
    expect((await trialState(trial.id)).consumedAt).toBeInstanceOf(Date);
  });
});

async function createOwner() {
  return prisma.owner.create({ data: { displayName: "Synthetic skill trial workspace" } });
}

function createRepresentative(ownerId: string) {
  return prisma.representative.create({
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
      registryTrustEvidence: { scanCheckedAt, verdictObservedAt: Date.now() },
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
  const { fingerprint } = await loadSkillTrialDraft(rep.slug, rep.ownerId);
  return prisma.representativeSkillTrial.create({
    data: {
      ownerId: rep.ownerId, representativeId: rep.id, releaseId: fixture.release.id,
      configurationFingerprint: fingerprint, contentDigest: fixture.contentDigest,
      evidenceDigest: sha("Synthetic successful delivery evidence for the transaction test"),
    },
  });
}

function publish(rep: Representative, ownerId = rep.ownerId) {
  return publishRepresentativeVersion({ representativeSlug: rep.slug, ownerId, publishedBy: ownerId });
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
