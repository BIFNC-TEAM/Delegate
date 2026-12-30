import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import { createPublishedInstructions } from "../src/workspace/activation";
import { generateAgentsMd, updateAgentsForm } from "../src/workspace/agents";
import { readWorkspaceDraft, readWorkspaceTone, saveWorkspaceDraft, saveWorkspaceTone } from "../src/workspace/editor";
import { currentExecution } from "../src/workspace/history";
import { changeLiveInstructions } from "../src/workspace/live";
import { readPatch, savePatch } from "../src/workspace/patches";
import { textInstallFixture } from "./workspace-skill-fixture";
import { duringOwnerSave, edit, setup } from "./workspace-activation-fixture";

const enabled = process.env.DELEGATE_WORKSPACE_PG_TEST === "1";
if (enabled) {
  const target = new URL(process.env.DATABASE_URL ?? "");
  if (!["127.0.0.1", "localhost"].includes(target.hostname) || !target.pathname.endsWith("_test")) {
    throw new Error("Workspace tone tests require a disposable loopback database.");
  }
}

const fields = { name: "任务名", roleSummary: "负责售后", languages: ["zh"], handoffMessage: "请稍候" };
const inherited = generateAgentsMd({ ...fields, tone: { 继承: "Owner" } })
  .replace("职责: ", "# 手写说明\n职责: ")
  .replace("语气: {继承: Owner}", "语气: {继承: Owner} # 保留注释")
  .replace(/\n/g, "\r\n") + "\r\n\r\n# 售后\r\n手写售后说明\r\n";
const ownerText = generateAgentsMd({ ...fields, tone: "随和" });
const plain = generateAgentsMd({ ...fields, tone: "清楚" });
const conflict = { code: "WORKSPACE_CONFLICT" };
const invalid = { code: "WORKSPACE_INVALID" };
const proposal = (revision: string, value = "更正式") => ({ value, expectedRevision: revision, operationId: randomUUID() });

async function fixture(existingOwner?: string, published = true) {
  const ownerId = existingOwner ?? (await prisma.owner.create({ data: { displayName: "C018" } })).id;
  const rep = await prisma.representative.create({ data: {
    id: "onboarding-" + randomUUID(), ownerId, slug: randomUUID(), displayName: "公开名", roleSummary: "公开介绍", tone: "旧列",
    languages: ["zh"], handoffPrompt: "请稍候", freeScope: [], paywalledIntents: [], allowedSkills: [],
    actionGate: {}, lifecycleState: "CONFIGURING",
    knowledgePack: { create: { identitySummary: "未发布的草稿", faq: [], materials: [], policies: [] } },
  } });
  const version = await prisma.representativeVersion.create({ data: {
    representativeId: rep.id, versionNumber: 5, status: "PUBLISHED", snapshot: {
      identity: { displayName: "公开名", roleSummary: "公开介绍", tone: "旧列", languages: ["zh"] },
      conversation: { freeReplyLimit: 2, handoffWindowHours: 24, handoffPrompt: "请稍候" },
      publicMode: true, skills: [], knowledge: null,
    },
  } });
  const target = { slug: rep.slug, ownerId, representativeId: rep.id, versionId: version.id };
  if (!existingOwner) await edit(target, "owner", ownerText);
  await edit(target, "representative", inherited);
  if (published) await prisma.$transaction(async tx => {
    await tx.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id, lifecycleState: "PUBLISHED" } });
    await createPublishedInstructions(tx, target);
  });
  return target;
}

describe.runIf(enabled)("C018 workspace tone", () => {
  it("turns inherited tone into one local override and preserves raw text, private drafts and live state", async () => {
    const t = await fixture();
    const sibling = await fixture(t.ownerId);
    const before = await readWorkspaceDraft(t);
    const state = () => prisma.representative.findUniqueOrThrow({ where: { id: t.representativeId },
      include: { knowledgePack: true, versions: { include: { workspaceVersion: true } } } });
    const original = await state();
    const tone = await readWorkspaceTone(t);
    expect(tone).toEqual({ value: "随和", source: "owner", editable: true, revision: expect.any(String), live: true });
    const request = proposal(tone.revision);
    const saved = await saveWorkspaceTone(t, request);
    const draft = await readWorkspaceDraft(t);
    expect(draft).toEqual({ ...before, representative: {
      text: updateAgentsForm(inherited, { tone: request.value }), revisionId: saved.revisionId,
    } });
    expect(draft.representative.text).toContain('语气: "更正式" # 保留注释\r\n');
    expect(await readWorkspaceTone(t)).toMatchObject({ source: "representative", value: request.value, editable: true });
    expect(await readWorkspaceTone(sibling)).toMatchObject({ source: "owner", value: "随和" });
    expect(await state()).toEqual(original);
    expect((await currentExecution(prisma, t)).prompt).toContain("随和");
  });

  it.each([
    ["unselected representative", plain, false, true],
    ["disabled file", plain.replace("[开]", "[关]"), true, true],
    ["disabled base", plain.replace("# 基础配置", "# 基础配置 [关]"), true, true],
    ["missing base", "[开]\n# 手写内容\n保留", true, true],
    ["ambiguous base", plain + "\n# 基础配置\n未知", true, true],
    ["handwritten fields", "[开]\n# 基础配置\n语气：随意\n其余都保留", true, true],
    ["unselected inheritance", inherited, true, false],
  ] as const)("never silently repairs or enables %s", async (_, text, representative, owner) => {
    const t = await fixture();
    const draft = await readWorkspaceDraft(t);
    await saveWorkspaceDraft(t, {
      action: "save", operationId: randomUUID(), scope: "representative", expectedRevision: draft.representative.revisionId,
      selection: { owner, representative }, text,
    });
    const before = await readWorkspaceDraft(t);
    const tone = await readWorkspaceTone(t);
    expect(tone).toMatchObject({ value: null, source: null, editable: false });
    await expect(saveWorkspaceTone(t, proposal(tone.revision))).rejects.toMatchObject(invalid);
    expect(await readWorkspaceDraft(t)).toEqual(before);
  });

  it("allows draft-only saves before first publication and rejects a stale pre-publication proposal", async () => {
    const t = await fixture(undefined, false);
    const draft = await readWorkspaceTone(t);
    expect(draft).toMatchObject({ live: false, editable: true, value: "随和" });
    const first = proposal(draft.revision);
    const { revisionId } = await saveWorkspaceTone(t, first);
    const local = await readWorkspaceTone(t);
    expect(local).toMatchObject({ live: false, source: "representative", value: first.value });
    await expect(saveWorkspaceDraft(t, {
      operationId: first.operationId, action: "save", scope: "representative", selection: { owner: true, representative: true },
      expectedRevision: revisionId, text: plain,
    })).rejects.toMatchObject(conflict);
    await prisma.$transaction(async tx => {
      await tx.representative.update({ where: { id: t.representativeId }, data: { activeVersionId: t.versionId, lifecycleState: "PUBLISHED" } });
      await createPublishedInstructions(tx, t);
    });
    await expect(saveWorkspaceTone(t, proposal(local.revision, "另一种语气"))).rejects.toMatchObject(conflict);
    expect(await readWorkspaceTone(t)).toMatchObject({ live: true, value: first.value });
    expect(await saveWorkspaceTone(t, first)).toEqual({ revisionId });
  });

  it("checks the owner, target and operation on replay and never overwrites later edits", async () => {
    const t = await fixture();
    const sibling = await fixture(t.ownerId);
    const request = proposal((await readWorkspaceTone(t)).revision);
    await expect(saveWorkspaceTone(sibling, request)).rejects.toMatchObject(conflict);
    const [a, b] = await Promise.all([saveWorkspaceTone(t, request), saveWorkspaceTone(t, request)]);
    expect(a).toEqual(b);
    await edit(t, "representative", plain);
    expect(await saveWorkspaceTone(t, request)).toEqual(a);
    expect((await readWorkspaceDraft(t)).representative.text).toBe(plain);
    await expect(saveWorkspaceTone(t, { ...request, value: "其他" })).rejects.toMatchObject(conflict);
    await expect(saveWorkspaceTone(t, { ...request, operationId: randomUUID() })).rejects.toMatchObject(conflict);
    await expect(saveWorkspaceTone(sibling, request)).rejects.toMatchObject(conflict);
    await expect(saveWorkspaceTone({ ...t, ownerId: randomUUID() }, request)).rejects.toMatchObject({ statusCode: 404 });
    const org = await prisma.organization.create({ data: { displayName: "Org", slug: randomUUID() } });
    await prisma.owner.update({ where: { id: t.ownerId }, data: { organizationId: org.id } });
    await prisma.organizationMember.create({ data: {
      ownerId: t.ownerId, organizationId: org.id, displayName: "Member", canManagePolicies: false,
    } });
    await expect(readWorkspaceTone(t)).rejects.toMatchObject({ statusCode: 403 });
    await expect(saveWorkspaceTone(t, request)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("serializes different operations from two windows, while a no-op keeps the same local revision", async () => {
    const t = await fixture();
    const { revision } = await readWorkspaceTone(t);
    const outcomes = await Promise.allSettled(["A", "B"].map(value => saveWorkspaceTone(t, proposal(revision, value))));
    expect(outcomes.filter(x => x.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find(x => x.status === "rejected")).toMatchObject({ reason: conflict });
    const current = await readWorkspaceTone(t);
    expect(await saveWorkspaceTone(t, proposal(current.revision, current.value!))).toEqual({
      revisionId: (await readWorkspaceDraft(t)).representative.revisionId,
    });
    expect(await readWorkspaceTone(t)).toEqual(current);
  });

  it("waits out a concurrent owner save, scopes the parent dependency to selected sources", async () => {
    const t = await fixture();
    const request = proposal((await readWorkspaceTone(t)).revision);
    const before = await readWorkspaceDraft(t);
    await expect(duringOwnerSave(t, "owner", before.owner.revisionId!, ownerText.replace("随和", "干练"),
      () => saveWorkspaceTone(t, request))).rejects.toMatchObject(conflict);
    expect(await readWorkspaceTone(t)).toMatchObject({ source: "owner", value: "干练" });
    await edit(t, "representative", plain, false);
    const local = await readWorkspaceTone(t);
    await edit(t, "owner", ownerText);
    expect(await readWorkspaceTone(t)).toEqual(local);
    await saveWorkspaceTone(t, proposal(local.revision));
  });

  it("binds candidates to source switches, knowledge changes and publication epochs including A → B → A", async () => {
    const t = await fixture();
    const stale = async (change: () => Promise<unknown>) => {
      const request = proposal((await readWorkspaceTone(t)).revision);
      await change();
      await expect(saveWorkspaceTone(t, request)).rejects.toMatchObject(conflict);
    };
    await stale(() => edit(t, "representative", plain, false));
    await stale(() => prisma.knowledgePack.update({
      where: { representativeId: t.representativeId }, data: { revision: { increment: 1 } },
    }));
    for (const field of ["workspaceSequence", "workspaceAuthoritySequence"]) {
      await stale(() => prisma.representative.update({
        where: { id: t.representativeId }, data: { [field]: { increment: 1 } },
      }));
    }
    const newer = await prisma.representativeVersion.create({
      data: { representativeId: t.representativeId, status: "PUBLISHED", versionNumber: 6, snapshot: {} },
    });
    const switchTo = (activeVersionId: string) => prisma.representative.update({
      where: { id: t.representativeId }, data: { activeVersionId },
    });
    await stale(async () => { await switchTo(newer.id); await switchTo(t.versionId); });
    await stale(() => prisma.workspaceVersion.update({
      where: { versionId: t.versionId }, data: { confirmation: { increment: 1 } },
    }));
    const current = await prisma.workspaceVersion.findUniqueOrThrow({ where: { versionId: t.versionId }, include: { current: true } });
    const other = await prisma.workspaceSnapshot.create({ data: {
      ownerId: t.ownerId, representativeId: t.representativeId, versionId: t.versionId,
      basisId: current.basisId, content: current.current.content!,
    } });
    await stale(() => prisma.workspaceVersion.update({ where: { versionId: t.versionId }, data: { currentId: other.id } }));
    expect((await readWorkspaceDraft(t)).representative.text).toBe(plain);
  });

  it("matches the owner dialog's 600-unit input bound without truncating advanced editor values", async () => {
    const t = await fixture();
    const exact = "😀".repeat(300);
    const over = exact + "长";
    const { revision } = await readWorkspaceTone(t);
    await expect(saveWorkspaceTone(t, proposal(revision, over))).rejects.toMatchObject(invalid);
    await saveWorkspaceTone(t, proposal(revision, exact));
    expect((await readWorkspaceTone(t)).value).toBe(exact);
    await edit(t, "representative", updateAgentsForm(plain, { tone: over }));
    expect((await readWorkspaceTone(t)).value).toBe(over);
  });

  it("preserves a skill-specific patch and only activates the exact revision explicitly previewed", async () => {
    const t = await fixture();
    const { install } = await textInstallFixture("tone-" + randomUUID());
    const { id: installId, skillPackId } = await install(t.ownerId);
    await prisma.representativeSkillPack.create({ data: {
      representativeId: t.representativeId, skillPackId, workspaceInstallId: installId, enabled: true,
    } });
    const release = await prisma.workspaceSkillRelease.findFirstOrThrow({ where: { installId } });
    const target = { ...t, installId };
    await savePatch(target, { scope: "representative", releaseId: release.id, expectedChoice: 0, text: "不要改动技能说明",
      expectedRevision: null, operationId: randomUUID() });
    const patch = await readPatch(target, { scope: "representative" });
    const stale = await saveWorkspaceTone(t, proposal((await readWorkspaceTone(t)).revision, "更正式"));
    await edit(t, "representative", plain);
    const preview = (revisionId: string) => changeLiveInstructions(t, { action: "preview", mode: "personal", revisionId });
    await expect(preview(stale.revisionId)).rejects.toMatchObject(conflict);
    const saved = await saveWorkspaceTone(t, proposal((await readWorkspaceTone(t)).revision, "更加温和"));
    const p = await preview(saved.revisionId);
    if (p.action !== "preview") throw new Error("Missing preview");
    expect(p.text).toContain("更加温和");
    expect(p.currentText).toContain("随和");
    expect(p.versionId).toBe(t.versionId);
    const pending = await readWorkspaceTone(t);
    await changeLiveInstructions(t, {
      action: "confirm", versionId: p.versionId, previewId: p.previewId, operationId: randomUUID(),
    });
    await expect(saveWorkspaceTone(t, proposal(pending.revision))).rejects.toMatchObject(conflict);
    expect((await currentExecution(prisma, t)).prompt).toContain("更加温和");
    expect(await readPatch(target, { scope: "representative" })).toEqual(patch);
    expect(await prisma.representativeVersion.count({ where: { representativeId: t.representativeId } })).toBe(1);
  });

  it("rejects legacy targets and any attempt to supply a scope, an owner, raw text or a publish command", async () => {
    const t = await fixture();
    const request = proposal((await readWorkspaceTone(t)).revision);
    for (const extra of [{ scope: "owner" }, { ownerId: randomUUID() }, { text: ownerText }, { publish: true },
      { value: "\0" }, { value: "  " }, { value: { 继承: "Owner" } }, { operationId: "" }, { expectedRevision: null }]) {
      await expect(saveWorkspaceTone(t, { ...request, ...extra })).rejects.toMatchObject(invalid);
    }
    expect((await readWorkspaceDraft(t)).representative.text).toBe(inherited);
    const legacy = await setup(plain, false);
    await expect(readWorkspaceTone(legacy)).rejects.toMatchObject(invalid);
    await expect(saveWorkspaceTone(legacy, request)).rejects.toMatchObject(invalid);
  });
});
