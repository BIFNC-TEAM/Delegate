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
    const next = await create(owner.id);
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
