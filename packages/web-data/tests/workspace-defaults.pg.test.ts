import { builtinSpreadsheetAnalysisSkill as spreadsheet } from "@delegate/domain";
import { getWorkspaceSkillSnapshot } from "../src/workspace-skills";
import { loadSkillTrialDraft, confirmSkillTrial, beginSkillTrial, finishSkillTrial } from "../src/skill-trial";
import { resolveBuiltinTrialRelease } from "../src/workspace/builtin-trial";
import { createClawHubSkillAdapter } from "../src/clawhub-skill-adapter";
import { validateSkillPublication } from "../src/skill-publication";
import { readPatch, savePatch } from "../src/workspace/patches";
import { claw } from "./workspace-skill-fixture";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import { createRepresentative, updateRepresentativeSetup } from "../src/representative-setup";
import { setWorkspaceSkillRepresentativeBinding } from "../src/workspace-skills";
import { getDefaultSkills, setDefaultSkill, readSkillSetup, setPatchChoice } from "../src/workspace/skill-defaults";

const fixture = () => prisma.owner.create({ data: { displayName: "Store" } });
const create = (ownerId: string, operationId = randomUUID(), name = "Support") =>
  createRepresentative({ ownerName: "Store", representativeName: name }, { ownerId, operationId });
const toggle = (installId: string, enabled: boolean, expectedRevision = 0) =>
  ({ installId, enabled, expectedRevision, operationId: randomUUID() });

describe.runIf(process.env.DELEGATE_WORKSPACE_PG_TEST === "1")("new representative skill defaults", () => {
  it("does not require an active representative or mutate installs just to read defaults", async () => {
    const owner = await fixture();
    const list = await getDefaultSkills(owner.id);
    expect(list.items.map(i => i.slug)).toEqual(["founder-core", "spreadsheet-analysis"]);
    expect(list.items.every(i => i.platform && i.enabled)).toBe(true);
    expect(await prisma.workspaceSkillInstall.count({ where: { ownerId: owner.id } })).toBe(0);
    await expect(setDefaultSkill(owner.id, toggle(list.items[0]!.installId, false))).rejects.toMatchObject({ status: 404 });
  });

  it("binds only the two platform defaults once, without enabling tools or publishing", async () => {
    const owner = await fixture();
    const id = randomUUID();
    const [one, two] = await Promise.all([create(owner.id, id), create(owner.id, id)]);
    expect(one.id).toBe(two.id);
    await expect(create(owner.id, id, "Other")).rejects.toMatchObject({ statusCode: 409 });
    expect(await prisma.representative.count({ where: { ownerId: owner.id } })).toBe(1);
    expect(one.skillPacks.map(s => s.slug).sort()).toEqual(["founder-core", "spreadsheet-analysis"]);
    expect(await prisma.representative.findUnique({ where: { id: one.id } })).toMatchObject({
      activeVersionId: null, publicMode: false, computeEnabled: false,
    });
    expect(await prisma.representativeMcpBinding.count({ where: { representativeId: one.id } })).toBe(0);
    const bindings = await prisma.representativeSkillPack.findMany({ where: { representativeId: one.id } });
    expect(bindings).toHaveLength(2);
    const list = await getDefaultSkills(owner.id);
    const sheet = list.items.find(i => i.slug === "spreadsheet-analysis")!;
    const core = list.items.find(i => i.slug === "founder-core")!;
    expect(await prisma.workspaceSkillPatchChoice.findMany({ where: { representativeId: one.id } }))
      .toMatchObject([{ installId: sheet.installId, useOwner: true }]);
    const target = { ownerId: owner.id, slug: one.slug };
    await expect(setPatchChoice(target, toggle(sheet.installId, false))).rejects.toMatchObject({ status: 409 });
    await updateRepresentativeSetup({ representativeSlug: one.slug, input: one, syncOpenViking: false });
    await expect(setPatchChoice(target, toggle(core.installId, true))).rejects.toMatchObject({ status: 400 });
    for (const enabled of [false, true]) {
      await setWorkspaceSkillRepresentativeBinding({ ownerId: owner.id, representativeSlug: one.slug,
        installId: core.installId, enabled, changedBy: owner.id });
      expect((await readSkillSetup(target)).items.find(i => i.installId === core.installId)?.enabled).toBe(enabled);
      expect(await prisma.workspaceSkillPatchChoice.count({ where: {
        representativeId: one.id, installId: core.installId,
      } })).toBe(0);
    }
    const body = toggle(sheet.installId, false);
    await expect(setPatchChoice(target, body)).resolves.toEqual({ enabled: false, revision: 1 });
    await expect(setPatchChoice(target, body)).resolves.toEqual({ enabled: false, revision: 1 });
    await expect(setPatchChoice(target, toggle(sheet.installId, true))).rejects.toMatchObject({ status: 409 });
    const setBinding = (enabled: boolean) => setWorkspaceSkillRepresentativeBinding({
      ownerId: owner.id, representativeSlug: one.slug, installId: sheet.installId, enabled, changedBy: owner.id,
    });
    await setBinding(false);
    await create(owner.id, id);
    expect((await readSkillSetup(target)).items.find(i => i.installId === sheet.installId)?.enabled).toBe(false);
    await setBinding(true);
    expect((await readSkillSetup(target)).items.find(i => i.installId === sheet.installId)?.useOwner).toBe(false);
    // An Owner default can later also appear in the platform list. Never bind it twice.
    await prisma.workspaceSkillInstall.update({
      where: { id: sheet.installId }, data: { defaultForNewRepresentatives: true },
    });
    const next = await create(owner.id);
    expect(await prisma.representativeSkillPack.count({ where: { representativeId: next.id } })).toBe(2);
    expect(await prisma.workspaceSkillPatchChoice.findFirst({ where: { representativeId: next.id } })).toMatchObject({ useOwner: true });
  });

  it("isolates the exact Owner install, applies it only to future reps, and preserves per-rep choices", async () => {
    const { id } = await fixture();
    const other = await fixture();
    const skill = claw();
    const { slug, displayName, summary, ownerHandle, capabilityTags, version, executesCode, instructions, instructionsSha256,
      contentDigest, textResources, contentIndex, provenanceDigest, registryTrustSource, registryTrustEligible,
      registryVerified, registryTrustEvidence, adoptedAt } = skill;
    const pack = await prisma.skillPack.create({ data: {
      slug, displayName, summary, ownerHandle, capabilityTags, version, executesCode, source: "CLAWHUB",
    } });
    const install = (ownerId: string) => prisma.workspaceSkillInstall.create({
      data: { ownerId, skillPackId: pack.id, installedVersion: version, releases: { create: {
        displayName, summary, ownerHandle, capabilityTags, version, executesCode, instructions, instructionsSha256,
        contentDigest, textResources, contentIndex, provenanceDigest, registryTrustSource, registryTrustEligible,
        registryVerified, registryTrustEvidence, adoptedAt, status: "INSTALLED",
      } } },
    });
    const mine = await install(id);
    const theirs = await install(other.id);
    const get = async () => (await getDefaultSkills(id)).items.filter(i => !i.platform);
    expect(await get()).toMatchObject([{ installId: mine.id, enabled: false, revision: 0 }]);
    await expect(setDefaultSkill(id, toggle(theirs.id, true))).rejects.toMatchObject({ status: 404 });
    const before = await create(id);
    // Synthetic published state. A future-default edit may not repoint or rebind it.
    const representativeId = before.id;
    const versionRow = await prisma.representativeVersion.create({
      data: { representativeId, versionNumber: 1, snapshot: { marker: "published", agentBehavior: { ...before.agentBehavior } } },
    });
    const basis = await prisma.workspaceRevision.create({ data: { ownerId: id, representativeId, content: {} } });
    const scope = { ownerId: id, representativeId, versionId: versionRow.id, basisId: basis.id };
    const pin = await prisma.workspaceSnapshot.create({ data: { ...scope, content: { marker: "pinned" } } });
    const pointers = await prisma.workspaceVersion.create({ data: { ...scope, publishedId: pin.id, currentId: pin.id } });
    await prisma.representative.update({ where: { id: representativeId }, data: { activeVersionId: versionRow.id } });
    const select = toggle(mine.id, true);
    await expect(setDefaultSkill(id, select)).resolves.toEqual({ enabled: true, revision: 1 });
    await expect(setDefaultSkill(id, select)).resolves.toEqual({ enabled: true, revision: 1 });
    await expect(setDefaultSkill(id, { ...select, enabled: false })).rejects.toMatchObject({ status: 409 });
    await expect(setDefaultSkill(id, toggle(mine.id, false))).rejects.toMatchObject({ status: 409 });
    const after = await create(id);
    const links = (representativeId: string) => prisma.representativeSkillPack.findMany({
      where: { representativeId, skillPackId: pack.id },
    });
    expect(await links(before.id)).toHaveLength(0);
    expect(await prisma.workspaceVersion.findUnique({ where: { versionId: versionRow.id } })).toEqual(pointers);
    expect(await prisma.workspaceSnapshot.findMany({ where: { representativeId } })).toEqual([pin]);
    expect(await prisma.representative.findUnique({ where: { id: representativeId } }))
      .toMatchObject({ activeVersionId: versionRow.id, computeEnabled: false });
    expect(await links(after.id)).toMatchObject([{ enabled: true, workspaceInstallId: mine.id }]);
    const afterSetup = await readSkillSetup({ ownerId: id, slug: after.slug });
    expect(afterSetup.items.find(i => i.installId === mine.id)).toMatchObject({ useOwner: true, origin: "owner" });
    await expect(readSkillSetup({ ownerId: other.id, slug: after.slug })).rejects.toMatchObject({ status: 404 });
    await expect(prisma.workspaceSkillPatchChoice.create({ data: {
      representativeId: before.id, ownerId: id, installId: theirs.id,
    } })).rejects.toMatchObject({ code: "P2003" });
    await setDefaultSkill(id, toggle(mine.id, false, 1));
    expect(await links(after.id)).toHaveLength(1);
    expect(await links((await create(id)).id)).toHaveLength(0);
    await prisma.representativeSkillPack.create({ data: { representativeId: before.id, skillPackId: pack.id, enabled: false } });
    await setWorkspaceSkillRepresentativeBinding({
      representativeSlug: before.slug, ownerId: id, installId: mine.id, enabled: false,
    });
    await setWorkspaceSkillRepresentativeBinding({
      representativeSlug: before.slug, ownerId: id, installId: mine.id, enabled: true,
    });
    expect(await prisma.workspaceSkillPatchChoice.findFirst({
      where: { representativeId: before.id, installId: mine.id },
    })).toMatchObject({ useOwner: true });
    expect(await get()).toMatchObject([{ enabled: false, revision: 2 }]);
    await setDefaultSkill(id, toggle(mine.id, true, 2));
    await prisma.workspaceSkillRelease.updateMany({ where: { installId: mine.id }, data: { registryTrustEligible: false } });
    const revoked = await create(id);
    expect(await links(revoked.id)).toHaveLength(0);
    expect((await readSkillSetup({ ownerId: id, slug: revoked.slug })).skipped)
      .toMatchObject([{ installId: mine.id, reason: "untrusted" }]);
    await prisma.workspaceSkillInstall.update({ where: { id: mine.id }, data: { status: "ARCHIVED" } });
    await setDefaultSkill(id, toggle(mine.id, false, 3));
    await expect(setDefaultSkill(id, toggle(mine.id, true, 4))).rejects.toMatchObject({ status: 409 });
  });

  it("keeps patch history per installation and includes only chosen sources in the preview", async () => {
    const { id: ownerId } = await fixture();
    const first = await create(ownerId);
    const second = await create(ownerId);
    const installs = (await getDefaultSkills(ownerId)).items;
    const installId = installs.find(item => item.slug === "spreadsheet-analysis")!.installId;
    const firstTarget = { ownerId, slug: first.slug, installId };
    const secondTarget = { ...firstTarget, slug: second.slug };
    const original = await prisma.workspaceSkillRelease.findFirstOrThrow({ where: { installId } });
    const preview = { scope: "preview" };
    await expect(readPatch(firstTarget, preview)).rejects.toMatchObject({ status: 409 });
    for (const rep of [first, second]) {
      await updateRepresentativeSetup({ representativeSlug: rep.slug, input: rep, syncOpenViking: false });
    }
    const base = { operationId: randomUUID(), scope: "owner", text: "Keep dates", expectedRevision: null,
      releaseId: original.id };
    const core = { ...firstTarget, installId: installs.find(item => item.slug === "founder-core")!.installId };
    await expect(savePatch(core, base)).rejects.toMatchObject({ status: 400 });
    await expect(readPatch({ ...firstTarget, ownerId: (await fixture()).id }, preview)).rejects.toMatchObject({ status: 404 });
    await expect(savePatch(firstTarget, { ...base, scope: "group" })).rejects.toMatchObject({ status: 400 });
    await expect(savePatch(firstTarget, { ...base, releaseId: "old" })).rejects.toMatchObject({ status: 409 });
    await setPatchChoice(secondTarget, toggle(installId, false));
    expect((await readPatch(firstTarget, preview)).segments).toEqual([]);
    const saved = await savePatch(firstTarget, base);
    expect(await savePatch(firstTarget, base)).toEqual(saved);
    await expect(savePatch(firstTarget, { ...base, text: "Modified" })).rejects.toMatchObject({ status: 409 });
    await expect(savePatch(secondTarget, { ...base, operationId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    expect((await readPatch(firstTarget, preview)).segments).toEqual([{ scope: "owner", text: base.text }]);
    expect((await readPatch(secondTarget, preview)).segments).toEqual([]);
    const local = { ...base, operationId: randomUUID(), scope: "representative", expectedChoice: 0, text: "Keep prices" };
    const localResult = await savePatch(firstTarget, local);
    expect((await readPatch(firstTarget, preview)).segments).toEqual([
      { scope: "owner", text: base.text }, { scope: "representative", text: local.text },
    ]);
    const clear = { ...local, expectedRevision: localResult.revisionId, expectedChoice: 1,
      operationId: randomUUID(), text: "", useLocal: false };
    const cleared = await savePatch(firstTarget, clear);
    const history = await readPatch(firstTarget, { scope: local.scope });
    expect(history.items.map(i => i.text)).toEqual(["", local.text]);
    const restore = { ...local, operationId: randomUUID(), expectedChoice: 2,
      expectedRevision: cleared.revisionId, text: history.items[1]!.text };
    await savePatch(firstTarget, restore);
    expect((await readPatch(firstTarget, preview)).segments).toEqual([{ scope: "owner", text: base.text }]);
    await savePatch(secondTarget, { ...local, operationId: randomUUID(), expectedChoice: 1, useLocal: false });
    expect((await readPatch(secondTarget, preview)).segments).toEqual([]);
    expect(await prisma.workspaceSkillRelease.findUnique({ where: { id: original.id } })).toEqual(original);
    expect(await prisma.workspaceSnapshot.count({ where: { ownerId } })).toBe(0);
    const foreign = (await fixture()).id;
    await expect(prisma.workspaceRevision.create({ data: { ownerId: foreign, patchInstallId: installId,
      stream: "patch:" + installId.length + ":" + installId + ":owner", sequence: 1, content: {} } }))
      .rejects.toMatchObject({ code: "P2003" });
    await expect(prisma.workspaceRevision.create({ data: { ownerId, patchInstallId: installId, stream: "agents:owner",
      sequence: 999, content: {} } })).rejects.toThrow();
  });

  it("loads the exact built-in body for read-only trials, checks again on dispatch and confirmation", async () => {
    const { id: ownerId } = await fixture();
    const rep = await create(ownerId);
    const scope = { ownerId, representativeId: rep.id };
    const dashboard = await getWorkspaceSkillSnapshot({ ownerId, activeRepresentativeSlug: rep.slug });
    const sheet = dashboard!.skills.find(item => item.slug === spreadsheet.slug)!;
    const core = dashboard!.skills.find(item => item.slug === "founder-core")!;
    expect(core.releases[0]?.trialDigest).toBeUndefined();
    const release = sheet.releases[0]!;
    const contentDigest = "sha256:" + spreadsheet.instructionsSha256;
    expect(release.trialDigest).toEqual(contentDigest);
    const { builtins, fingerprint } = await loadSkillTrialDraft(rep.slug, ownerId);
    expect(builtins).toMatchObject([{ releaseId: release.id, contentDigest, source: "builtin" }]);
    const target = builtins[0]!;
    const coords = { ...scope, releaseId: release.id, contentDigest };
    const identity = { id: target.slug, version: release.version, contentDigest, signal: new AbortController().signal };
    const adapter = createClawHubSkillAdapter({ ...scope, skillPacks: builtins, draftBuiltin: resolveBuiltinTrialRelease });
    const candidates = await adapter.discover({ query: "统计 CSV", maximumResults: 4, signal: identity.signal });
    expect(candidates.items).toMatchObject([{ id: target.slug, contentDigest }]);
    expect(JSON.stringify(candidates)).not.toContain(spreadsheet.instructions);
    expect(await adapter.load(identity)).toMatchObject({ instructions: spreadsheet.instructions, resources: [] });
    expect(await adapter.authorize(identity)).toBe(true);
    await expect(resolveBuiltinTrialRelease({ ...coords, releaseId: core.releases[0]!.id })).resolves.toBeNull();
    await expect(resolveBuiltinTrialRelease({ ...coords, ownerId: (await fixture()).id })).resolves.toBeNull();
    const proof = { mode: "try" as const, operationId: randomUUID(), candidateText: "Answer" };
    const op = { ...coords, fingerprint, mode: proof.mode, operationId: proof.operationId,
      slug: rep.slug, explicit: true, text: "CSV" };
    expect(await beginSkillTrial(op)).toBeNull();
    const trial = await finishSkillTrial({ op, instructionSources: [], candidateText: proof.candidateText, success: true,
      candidateRun: randomUUID(), evidence: "fixture", sources: [] });
    if (!trial) throw new Error("Expected a trial before revocation");
    const active = { ...scope, representativeSlug: rep.slug, activeVersionId: null, checked: new Map(),
      snapshot: { skills: [{ ...spreadsheet, id: target.id }] } };
    const checkPublication = () => prisma.$transaction(tx => validateSkillPublication(tx, active));
    await checkPublication();
    await prisma.workspaceSkillRelease.update({ where: { id: release.id }, data: { registryTrustEligible: false } });
    expect(await adapter.authorize(identity)).toBe(false);
    await expect(checkPublication()).rejects.toThrow("Skill verification");
    await expect(confirmSkillTrial({ ownerId, slug: rep.slug, id: trial.id, proof })).rejects.toThrow();
    await prisma.workspaceSkillRelease.update({ where: { id: release.id },
      data: { registryTrustEligible: true, instructions: "modified" } });
    await expect(adapter.load(identity)).rejects.toThrow();
    await expect(checkPublication()).rejects.toThrow("Skill verification");
    expect((await prisma.representativeSkillTrial.findUniqueOrThrow({ where: { id: trial.id } })).confirmedAt).toBeNull();
  });

  it("never repairs a withdrawn or corrupt default on a new creation, keeps the first receipt", async () => {
    const { id } = await fixture();
    const before = await create(id);
    const sheet = (await getDefaultSkills(id)).items.find(i => i.slug === "spreadsheet-analysis")!;
    await prisma.workspaceSkillInstall.update({ where: { id: sheet.installId }, data: { status: "ARCHIVED" } });
    const op = randomUUID();
    const rep = await create(id, op);
    const target = { ownerId: id, slug: rep.slug };
    expect(rep.skillPacks.map(pack => pack.slug)).toEqual(["founder-core"]);
    expect((await readSkillSetup(target)).skipped).toMatchObject([{ slug: sheet.slug, reason: "unavailable" }]);
    expect(await prisma.representativeSkillPack.count({ where: { representativeId: before.id, enabled: true } })).toBe(2);
    await prisma.workspaceSkillInstall.update({ where: { id: sheet.installId }, data: { status: "INSTALLED" } });
    expect((await create(id, op)).id).toBe(rep.id);
    expect((await readSkillSetup(target)).skipped).toHaveLength(1);
    await prisma.workspaceSkillRelease.updateMany({ where: { installId: sheet.installId }, data: { instructions: "changed" } });
    const broken = await create(id);
    expect(broken.skillPacks.map(p => p.slug)).toEqual(["founder-core"]);
    expect((await readSkillSetup({ ownerId: id, slug: broken.slug })).skipped[0]?.slug).toBe(sheet.slug);
    expect(await prisma.workspaceSkillRelease.findFirst({ where: { installId: sheet.installId } })).toMatchObject({ instructions: "changed" });
  });
});
