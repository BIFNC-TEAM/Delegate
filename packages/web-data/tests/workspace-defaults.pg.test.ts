import { bindAtCurrentRevision } from "./workspace-skill-fixture";
import { changeLiveInstructions } from "../src/workspace/live";
import { changeSharedInstructions } from "../src/workspace/impact";
import { recordRepresentativeSkillDiagnostic } from "../src/representative-skill-diagnostics";
import { createPublishedInstructions, previewInstructions, confirmInstructions } from "../src/workspace/activation";
import { currentExecution, readExecution } from "../src/workspace/history";
import { readWorkspaceDraft, saveWorkspaceDraft } from "../src/workspace/editor";
import { platformDefaultSkills, type SkillPack, builtinSpreadsheetAnalysisSkill as spreadsheet } from "@delegate/domain";
import { getWorkspaceSkillSnapshot } from "../src/workspace-skills";
import { loadSkillTrialDraft, confirmSkillTrial, beginSkillTrial, finishSkillTrial } from "../src/skill-trial";
import { resolveBuiltinTrialRelease } from "../src/workspace/builtin-trial";
import { clawHubSkillResourceId, createClawHubSkillAdapter } from "../src/clawhub-skill-adapter";
import { assertSkillDeliveryFits, SkillDeliveryBudgetError, validateSkillPublication } from "../src/skill-publication";
import { readPatch, savePatch } from "../src/workspace/patches";
import { textInstallFixture } from "./workspace-skill-fixture";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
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

  it("replays a binding receipt without overwriting later choices and rejects stale prepublication edits", async () => {
    const { id: ownerId } = await fixture();
    const rep = await create(ownerId);
    const sheet = (await getDefaultSkills(ownerId)).items.find(i => i.slug === "spreadsheet-analysis")!;
    await updateRepresentativeSetup({ changedBy: ownerId, operationId: randomUUID(), representativeSlug: rep.slug, input: rep, syncOpenViking: false });
    const input = { ownerId, representativeSlug: rep.slug, installId: sheet.installId,
      enabled: false, expectedRevision: 1, operationId: randomUUID(), beforeFirstPublish: true };
    const send = (body: unknown) => setWorkspaceSkillRepresentativeBinding(body as typeof input);
    const where = { representativeId: rep.id, workspaceInstallId: sheet.installId };
    const [saved, retry] = await Promise.all([send(input), send(input)]);
    expect(retry).toEqual(saved);
    expect(saved).toMatchObject({ enabled: false, bindingRevision: 2 });
    await expect(send({ ...input, operationId: randomUUID() })).rejects.toMatchObject({ statusCode: 409 });
    await expect(send({ ...input, expectedRevision: 2, enabled: true })).rejects.toMatchObject({ statusCode: 409 });
    await expect(send({ ...input, expectedRevision: undefined, operationId: randomUUID() })).rejects.toThrow();
    const next = { ...input, expectedRevision: 2, operationId: randomUUID(), enabled: true };
    await send(next);
    expect(await send(input)).toEqual(saved);
    expect(await prisma.representativeSkillPack.findFirst({ where })).toMatchObject({ enabled: true, bindingRevision: 3 });
    expect(await prisma.eventAudit.count({ where: { representativeId: rep.id, type: "SKILL_BINDING_CHANGED" } })).toBe(2);
    const version = await prisma.representativeVersion.create({ data: { representativeId: rep.id, versionNumber: 1,
      snapshot: { identity: { displayName: rep.name }, agentBehavior: { ...rep.agentBehavior }, skills: [] } } });
    await prisma.$transaction(async tx => {
      await tx.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id, lifecycleState: "PUBLISHED" } });
      await createPublishedInstructions(tx, { ownerId, representativeId: rep.id, versionId: version.id });
    });
    await expect(send({ ...input, expectedRevision: 3, operationId: randomUUID() })).rejects.toMatchObject({ statusCode: 409 });
    expect(await send(input)).toEqual(saved);
    expect((await prisma.representativeSkillPack.findFirstOrThrow({ where })).enabled).toBe(true);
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
    await updateRepresentativeSetup({ changedBy: owner.id, operationId: randomUUID(), representativeSlug: one.slug, input: one, syncOpenViking: false });
    await expect(setPatchChoice(target, toggle(core.installId, true))).rejects.toMatchObject({ status: 400 });
    for (const enabled of [false, true]) {
      await bindAtCurrentRevision({ ownerId: owner.id, representativeSlug: one.slug,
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
    const setBinding = (enabled: boolean) => bindAtCurrentRevision({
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

  it("applies a platform catalog addition only to future creations, even on replay", async () => {
    const { id } = await fixture();
    const key = randomUUID();
    // Simulate deployment of a new platform list between creations.
    const catalog = platformDefaultSkills as SkillPack[];
    const index = catalog.findIndex(s => s.slug === spreadsheet.slug);
    expect(index).toBeGreaterThanOrEqual(0);
    const removed = catalog.splice(index, 1);
    const original = await create(id, key).finally(() => { catalog.splice(index, 0, ...removed); });
    expect(original.skillPacks.map(s => s.slug)).toEqual(["founder-core"]);
    const next = await create(id);
    expect(next.skillPacks.map(s => s.slug).sort()).toEqual(["founder-core", "spreadsheet-analysis"]);
    expect((await create(id, key)).skillPacks.map(s => s.slug)).toEqual(["founder-core"]);
    const pins = await prisma.representativeSkillPack.findMany({ where: { representativeId: original.id } });
    expect(pins).toHaveLength(1);
    expect(await prisma.workspaceSkillPatchChoice.count({ where: { representativeId: original.id } })).toBe(0);
  });

  it("isolates the exact Owner install, applies it only to future reps, and preserves per-rep choices", async () => {
    const { id } = await fixture();
    const other = await fixture();
    const { pack, install } = await textInstallFixture();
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
    await bindAtCurrentRevision({
      representativeSlug: before.slug, ownerId: id, installId: mine.id, enabled: false,
    });
    await bindAtCurrentRevision({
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
      await updateRepresentativeSetup({ changedBy: ownerId, operationId: randomUUID(), representativeSlug: rep.slug, input: rep, syncOpenViking: false });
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

  it("isolates two same-name ClawHub installations at discovery, loading, resource reads and reauthorization", async () => {
    const { pack, install, skill } = await textInstallFixture();
    const prepare = async (label: string, useOwner: boolean) => {
      const { id: ownerId } = await fixture();
      const { id: installId } = await install(ownerId);
      await setDefaultSkill(ownerId, toggle(installId, true));
      const rep = await create(ownerId);
      await updateRepresentativeSetup({ changedBy: ownerId, operationId: randomUUID(), representativeSlug: rep.slug, input: rep, syncOpenViking: false });
      const target = { ownerId, slug: rep.slug, installId };
      const release = await prisma.workspaceSkillRelease.findFirstOrThrow({ where: { installId } });
      const upper = { scope: "owner", expectedRevision: null, text: label + "_UPPER", releaseId: release.id, operationId: randomUUID() };
      const saved = await savePatch(target, upper);
      if (!useOwner) await setPatchChoice(target, toggle(installId, false));
      await savePatch(target, { ...upper, scope: "representative", text: label + "_LOCAL", operationId: randomUUID(),
        expectedChoice: useOwner ? 0 : 1 });
      const trial = await loadSkillTrialDraft(rep.slug, ownerId, prisma, release.id);
      expect(trial.prompt).not.toContain(label);
      if (!useOwner) {
        await savePatch(target, { ...upper, expectedRevision: saved.revisionId, text: "UNSELECTED", operationId: randomUUID() });
        const raw = vi.spyOn(prisma, "$queryRaw");
        try {
          expect((await loadSkillTrialDraft(rep.slug, ownerId, prisma, release.id)).fingerprint).toBe(trial.fingerprint);
          const queries = raw.mock.calls.filter(([sql]) => String(sql).includes("SELECT head.*"));
          expect(queries).toHaveLength(1);
          expect(queries[0]?.[1]).toEqual(["patch:" + installId.length + ":" + installId + ":rep:" + rep.id]);
        } finally {
          raw.mockRestore();
        }
      }
      const pin = { id: pack.id, slug: skill.slug, source: "clawhub" as const, displayName: skill.displayName, summary: skill.summary,
        ownerHandle: skill.ownerHandle, version: skill.version, capabilityTags: skill.capabilityTags, executesCode: false,
        enabled: true, installStatus: "installed" as const, releaseId: release.id, contentDigest: skill.contentDigest };
      const version = await prisma.representativeVersion.create({ data: { representativeId: rep.id, versionNumber: 1,
        snapshot: { identity: { displayName: rep.name }, agentBehavior: { ...rep.agentBehavior }, skills: [pin] } } });
      const scope = { representativeId: rep.id, ownerId, versionId: version.id };
      await prisma.$transaction(async tx => {
        await tx.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id, lifecycleState: "PUBLISHED" } });
        await createPublishedInstructions(tx, scope);
      });
      const workspace = await currentExecution(prisma, scope);
      const args = { representativeId: rep.id, publishedVersionId: version.id, skillPacks: [pin], workspace };
      const adapter = createClawHubSkillAdapter(args);
      return { args, adapter, trial, release };
    };
    const a = await prepare("FIRST_STORE", true);
    const b = await prepare("SECOND_STORE", false);
    const input = { id: skill.slug, version: skill.version, contentDigest: skill.contentDigest, signal: new AbortController().signal };
    for (const { adapter, trial } of [a, b]) {
      const listed = await adapter.discover({ query: "Polish", maximumResults: 10, signal: input.signal });
      expect(listed.items).toHaveLength(1);
      expect(JSON.stringify(listed)).not.toMatch(/STORE|UNSELECTED/);
      expect(await adapter.load(input)).toMatchObject({ instructions: skill.instructions + trial.patch, contentDigest: skill.contentDigest });
      expect(await adapter.readResource({ ...input, resourceId: clawHubSkillResourceId("references/rules.md") }))
        .toEqual({ text: "Keep dates" });
      expect(await adapter.authorize(input)).toBe(true);
    }
    expect(a.trial.patch).toMatch(/FIRST_STORE_UPPER.*FIRST_STORE_LOCAL/);
    expect(a.trial.patch).not.toMatch(/SECOND_STORE/);
    expect(b.trial.patch).toContain("SECOND_STORE_LOCAL");
    expect(b.trial.patch).not.toMatch(/UPPER|FIRST_STORE|UNSELECTED/);
    await expect(createClawHubSkillAdapter({ ...a.args, workspace: b.args.workspace }).load(input)).rejects.toThrow();
    await prisma.workspaceSkillRelease.update({ where: { id: a.release.id }, data: { registryTrustEligible: false } });
    expect(await a.adapter.authorize(input)).toBe(false);
    await expect(a.adapter.load(input)).rejects.toThrow();
    expect(await b.adapter.authorize(input)).toBe(true);
  });

  it("confirms an empty selection separately, isolates drafts and retries a 20-representative shared patch", async () => {
    const { id: ownerId } = await fixture();
    async function publish(index: number) {
      const rep = await create(ownerId, randomUUID(), "Service " + index);
      await updateRepresentativeSetup({ changedBy: ownerId, operationId: randomUUID(), representativeSlug: rep.slug, input: rep, syncOpenViking: false });
      const { installId } = (await getDefaultSkills(ownerId)).items.find(i => i.slug === spreadsheet.slug)!;
      const target = { ownerId, slug: rep.slug, installId };
      const release = await prisma.workspaceSkillRelease.findFirstOrThrow({ where: { installId } });
      if (!index || index >= 20) await setPatchChoice(target, toggle(installId, false));
      const pack = { ...spreadsheet, id: (await prisma.workspaceSkillInstall.findUniqueOrThrow({ where: { id: installId } })).skillPackId };
      const version = await prisma.representativeVersion.create({ data: { representativeId: rep.id, versionNumber: 1,
        snapshot: { skills: [pack], agentBehavior: { ...rep.agentBehavior }, identity: { displayName: rep.name } } } });
      const scope = { ownerId, representativeId: rep.id, versionId: version.id };
      await prisma.$transaction(async tx => {
        await tx.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id, lifecycleState: "PUBLISHED" } });
        await createPublishedInstructions(tx, scope);
      });
      return { target, scope, releaseId: release.id, behavior: rep.agentBehavior };
    }
    const { target, scope, releaseId } = await publish(0);
    const before = await currentExecution(prisma, scope);
    const { installId } = target;
    const review = async (choiceRevision: number) => {
      const plan = await changeLiveInstructions(target, { action: "preview", mode: "patch", installId, releaseId, choiceRevision });
      if (plan.action !== "preview" || !plan.previewId) throw new Error("Preview required");
      const payload = { action: "confirm", versionId: scope.versionId, previewId: plan.previewId, operationId: randomUUID() };
      return { plan, apply: () => changeLiveInstructions(target, payload) };
    };
    await setPatchChoice(target, toggle(installId, true, 1));
    const empty = await review(2);
    expect(empty.plan.change).toBe("basis");
    expect(await empty.apply()).toMatchObject({ change: "basis", snapshotId: before.snapshotId });
    const other = [];
    for (let i = 1; i <= 21; i++) other.push(await publish(i));
    await setPatchChoice(other[19]!.target, toggle(installId, true, 1));
    const written = await savePatch(target, { scope: "owner", releaseId, expectedRevision: null,
      text: "FIRST_SHARED", operationId: randomUUID() });
    const impact = async () => {
      const result = await changeSharedInstructions(target, { action: "impact", installId, revisionId: written.revisionId });
      if (result.action !== "impact") throw new Error("Expected impact");
      return result;
    };
    const stale = await impact();
    expect(stale.items).toHaveLength(20);
    await setPatchChoice(target, toggle(installId, false, 2));
    expect(await (await review(3)).apply()).toMatchObject({ change: "basis", snapshotId: before.snapshotId });
    expect(await changeSharedInstructions(target, { action: "apply", batchId: stale.batchId, selection: { slug: target.slug } }))
      .toMatchObject({ items: [{ slug: target.slug, status: "conflict" }] });
    expect((await impact()).items).toHaveLength(19);
    await setPatchChoice(target, toggle(installId, true, 3));
    expect((await impact()).items).toHaveLength(19);
    const cleared = await savePatch(target, { scope: "owner", releaseId, expectedRevision: written.revisionId,
      text: "", operationId: randomUUID() });
    expect(await (await review(4)).apply()).toMatchObject({ change: "basis", snapshotId: before.snapshotId });
    const restored = await savePatch(target, { scope: "owner", releaseId, expectedRevision: cleared.revisionId,
      text: "FIRST_SHARED", operationId: randomUUID() });
    written.revisionId = restored.revisionId;
    const first = await impact();
    expect(first.items).toHaveLength(20);
    expect(first.items.every(item => item.status === "ready" && item.text.includes("FIRST_SHARED"))).toBe(true);
    const draft = await savePatch(target, { scope: "representative", releaseId, expectedChoice: 4, expectedRevision: null,
      text: "DRAFT_ONLY", operationId: randomUUID() });
    const changed = other[0]!;
    const otherVersion = await prisma.representativeVersion.create({ data: {
      representativeId: changed.scope.representativeId, versionNumber: 2, snapshot: { skills: [], agentBehavior: { ...changed.behavior } },
    } });
    // Switch away and back: the pointer alone cannot detect a stale preview.
    for (const activeVersionId of [otherVersion.id, changed.scope.versionId]) {
      await prisma.representative.update({ where: { id: changed.scope.representativeId }, data: { activeVersionId } });
    }
    const all = { action: "apply", batchId: first.batchId, selection: "all" };
    const applied = await changeSharedInstructions(target, all);
    expect(applied.items.filter(item => item.status === "applied")).toHaveLength(19);
    expect(applied.items).toContainEqual({ slug: changed.target.slug, status: "conflict" });
    expect(await changeSharedInstructions(target, all)).toEqual(applied);
    const current = await currentExecution(prisma, scope);
    expect(current.patches[0]?.layers.map(l => l.text)).toEqual(["FIRST_SHARED"]);
    expect(current.prompt).toBe(before.prompt);
    expect(current.snapshotId).not.toBe(before.snapshotId);
    expect(await prisma.workspaceSnapshot.count({ where: scope })).toBe(2);
    expect(await prisma.workspaceVersion.findUniqueOrThrow({ where: scope })).toMatchObject({
      publishedId: before.snapshotId, currentId: current.snapshotId, confirmation: 4 });
    const retry = await impact();
    expect(retry.items.map(i => i.slug)).toEqual([changed.target.slug]);
    await changeSharedInstructions(target, { ...all, batchId: retry.batchId, selection: { slug: changed.target.slug } });
    expect((await impact()).items).toEqual([]);
    const local = await review(5);
    expect(local.plan.text).toContain("DRAFT_ONLY");
    await savePatch(target, { scope: "representative", releaseId, expectedChoice: 5, expectedRevision: draft.revisionId,
      text: "PERSONAL", operationId: randomUUID() });
    await expect(local.apply()).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
    const selected = await review(5);
    const receipt = await selected.apply();
    expect(await selected.apply()).toEqual(receipt);
    expect((await currentExecution(prisma, scope)).patches[0]?.layers.map(l => l.text)).toEqual(["FIRST_SHARED", "PERSONAL"]);
    expect(await prisma.representativeVersion.count({ where: { representativeId: scope.representativeId } })).toBe(1);
    await expect(changeLiveInstructions(target, { action: "preview", mode: "patch", installId, releaseId: randomUUID(),
      choiceRevision: 5 })).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
  }, 60000);

  it("separates identical standing text across layers in live snapshots, skill loads and trial fingerprints", async () => {
    const { id: ownerId } = await fixture();
    const rep = await create(ownerId);
    await updateRepresentativeSetup({ changedBy: ownerId, operationId: randomUUID(), representativeSlug: rep.slug,
      input: rep, syncOpenViking: false });
    const { installId } = (await getDefaultSkills(ownerId)).items.find(i => i.slug === spreadsheet.slug)!;
    const target = { ownerId, slug: rep.slug, installId };
    const release = await prisma.workspaceSkillRelease.findFirstOrThrow({ where: { installId } });
    const rule = '[开]\n# Reply\nOne paragraph. Literal "priority":4 and [关] in the body.';
    const patch = "Use a list and keep all amounts.";
    const save = async (scope: "owner" | "representative", text: string) => {
      const draft = await readWorkspaceDraft(target);
      await saveWorkspaceDraft(target, { action: "save", scope, operationId: randomUUID(),
        expectedRevision: draft[scope].revisionId, text,
        ...(scope === "representative" ? { selection: { owner: true, representative: true } } : {}) });
    };
    await save("owner", rule);
    await save("representative", "[开]");
    await savePatch(target, { scope: "owner", releaseId: release.id, operationId: randomUUID(), expectedRevision: null, text: patch });
    const pack = { ...spreadsheet, id: (await prisma.workspaceSkillInstall.findUniqueOrThrow({ where: { id: installId } })).skillPackId };
    const version = await prisma.representativeVersion.create({ data: {
      representativeId: rep.id, versionNumber: 1, snapshot: { skills: [pack], agentBehavior: { ...rep.agentBehavior }, identity: { displayName: rep.name } },
    } });
    const scope = { ownerId, representativeId: rep.id, versionId: version.id };
    await prisma.$transaction(async tx => {
      await tx.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id, lifecycleState: "PUBLISHED" } });
      await createPublishedInstructions(tx, scope);
    });
    const original = await currentExecution(prisma, scope);
    const trial = () => loadSkillTrialDraft(rep.slug, ownerId, prisma, release.id);
    const before = await trial();
    await save("representative", rule);
    const after = await trial();
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(after.patch).toBe(before.patch);
    expect((await currentExecution(prisma, scope)).snapshotId).toBe(original.snapshotId);
    const plan = await prisma.$transaction(tx => previewInstructions(tx, scope, { mode: "personal" }));
    expect(plan.change).toBe("runtime");
    await prisma.$transaction(tx => confirmInstructions(tx, scope, { previewId: plan.previewId, operationId: randomUUID() }));
    const current = await currentExecution(prisma, scope);
    expect(current.snapshotId).not.toBe(original.snapshotId);
    expect(current.patches).toEqual(original.patches);
    const segments = (prompt: string) => JSON.parse(prompt.split("\n").at(-1)!);
    for (const [snapshot, priority, draft] of [[current, 3, after], [original, 1, before]] as const) {
      const workspace = await readExecution(prisma, { ...scope, snapshotId: snapshot.snapshotId });
      expect(workspace.prompt).toBe(draft.prompt);
      expect(segments(workspace.prompt)).toEqual([{ priority, text: rule.slice(4) }]);
      expect(workspace.prompt).not.toContain(patch);
      const adapter = createClawHubSkillAdapter({ representativeId: rep.id, publishedVersionId: version.id, skillPacks: [pack], workspace });
      const loaded = await adapter.load({ id: pack.slug, version: release.version, signal: new AbortController().signal });
      expect(loaded?.instructions).toBe(spreadsheet.instructions + draft.patch);
      expect(segments(draft.patch)).toEqual([{ priority: 2, text: patch }]);
    }
  });

  it("pins only selected additions and keeps both layers out of discovery and independent instruction changes", async () => {
    const { id: ownerId } = await fixture();
    const rep = await create(ownerId);
    await updateRepresentativeSetup({ changedBy: ownerId, operationId: randomUUID(), representativeSlug: rep.slug, input: rep, syncOpenViking: false });
    const install = (await getDefaultSkills(ownerId)).items.find(i => i.slug === spreadsheet.slug)!;
    const target = { ownerId, slug: rep.slug, installId: install.installId };
    const release = await prisma.workspaceSkillRelease.findFirstOrThrow({ where: { installId: target.installId } });
    const original = { scope: "owner", operationId: randomUUID(), releaseId: release.id, text: "UPPER_PRIVATE", expectedRevision: null };
    const initial = await savePatch(target, original);
    await savePatch(target, { ...original, scope: "representative", operationId: randomUUID(),
      expectedChoice: 0, text: "LOCAL_PRIVATE" });
    const pack = { ...spreadsheet, id: (await prisma.workspaceSkillInstall.findUniqueOrThrow({ where: { id: target.installId } })).skillPackId };
    const { patch } = await loadSkillTrialDraft(rep.slug, ownerId, prisma, release.id);
    const version = await prisma.representativeVersion.create({ data: {
      representativeId: rep.id, versionNumber: 1, snapshot: { skills: [pack], agentBehavior: { ...rep.agentBehavior }, identity: { displayName: rep.name } },
    } });
    const scope = { ownerId, representativeId: rep.id, versionId: version.id };
    await prisma.$transaction(async tx => {
      await tx.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id, lifecycleState: "PUBLISHED" } });
      await createPublishedInstructions(tx, scope);
    });
    const snapshot = await currentExecution(prisma, scope);
    expect(snapshot.prompt).not.toContain("_PRIVATE");
    expect(snapshot.patches).toHaveLength(1);
    const make = (workspace = snapshot) => createClawHubSkillAdapter({ representativeId: rep.id,
      publishedVersionId: version.id, skillPacks: [pack], workspace });
    const adapter = make();
    const signal = new AbortController().signal;
    const input = { id: pack.slug, version: release.version, signal };
    const identity = { ...input, contentDigest: "sha256:" + spreadsheet.instructionsSha256 };
    const matches = await adapter.discover({ query: "CSV", maximumResults: 10, signal });
    expect(matches.items).toMatchObject([{ id: pack.slug, contentDigest: identity.contentDigest }]);
    expect(JSON.stringify(matches)).not.toContain("_PRIVATE");
    expect(patch).toMatch(/"priority":2.*UPPER_PRIVATE.*"priority":4.*LOCAL_PRIVATE/);
    const expected = { instructions: spreadsheet.instructions + patch, contentDigest: identity.contentDigest };
    expect(await adapter.load(input)).toMatchObject(expected);
    expect(await adapter.authorize(identity)).toBe(true);
    const content = { instructions: spreadsheet.instructions!, textResources: [], contentIndex: { required: [], scenes: {} } };
    expect(() => assertSkillDeliveryFits(pack, content, snapshot.prompt, patch)).not.toThrow();
    expect(() => assertSkillDeliveryFits(pack, content, snapshot.prompt, patch + "追加".repeat(100_000)))
      .toThrow(SkillDeliveryBudgetError);
    const totalBytes = Buffer.byteLength(expected.instructions);
    const split = Buffer.byteLength(spreadsheet.instructions);
    for (const full of [false, true]) {
      const runId = randomUUID();
      const parts = full ? [[0, split], [split, totalBytes]] : [[split, totalBytes]];
      await recordRepresentativeSkillDiagnostic({ representativeId: rep.id, runId, mode: "public", selection: "automatic",
        publishedRead: { skills: [pack], versionId: version.id, workspace: snapshot, query: "PRIVATE_INPUT" },
        result: { status: "completed", usage: { inputTokens: 64, outputTokens: 2 }, totalDurationMs: 12, calls: [],
          deliveredSkillContent: parts.map(([start, end]) => ({ id: pack.slug, version: release.version,
            contentDigest: identity.contentDigest, kind: "instructions", startByte: start!, endByte: end!,
            totalBytes, complete: end === totalBytes })) } });
      const { evidence } = await prisma.representativeSkillDiagnostic.findFirstOrThrow({ where: { runId } });
      expect(evidence).toMatchObject({ stage: full ? "loaded" : "incomplete" });
      if (full) expect(evidence).toMatchObject({ patches: [{ digest: snapshot.patches[0]!.digest,
        layers: [{ scope: "owner" }, { scope: "representative" }] }] });
      else expect(evidence).not.toHaveProperty("patches");
      expect(JSON.stringify(evidence)).not.toMatch(/PRIVATE|Python/);
    }
    await expect(make({ ...snapshot, snapshotId: randomUUID() }).load(input)).rejects.toThrow();
    const corrupted = structuredClone(snapshot);
    corrupted.patches[0]!.layers[0]!.text = "Wrong";
    await expect(make(corrupted).load(input)).rejects.toThrow();
    await savePatch(target, { ...original, operationId: randomUUID(), expectedRevision: initial.revisionId, text: "UNREVIEWED" });
    const draft = await readWorkspaceDraft(target);
    await saveWorkspaceDraft(target, { action: "save", scope: "representative", operationId: randomUUID(),
      expectedRevision: draft.representative.revisionId, selection: draft.selection, text: "[开]\n# New tone\nBe brief" });
    const plan = await prisma.$transaction(tx => previewInstructions(tx, scope, { mode: "personal" }));
    await prisma.$transaction(tx => confirmInstructions(tx, scope, { previewId: plan.previewId, operationId: randomUUID() }));
    const changed = await currentExecution(prisma, scope);
    expect(changed.snapshotId).not.toBe(snapshot.snapshotId);
    expect(changed.patches).toEqual(snapshot.patches);
    expect(await make(changed).load(input)).toMatchObject(expected);
    expect(await adapter.load(input)).toMatchObject(expected);
    await prisma.workspaceSkillRelease.update({ where: { id: release.id }, data: { registryTrustEligible: false } });
    await expect(adapter.load(input)).rejects.toThrow();
    await expect(make(changed).load(input)).rejects.toThrow();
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
    const { builtins, fingerprint } = await loadSkillTrialDraft(rep.slug, ownerId, prisma, release.id);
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
