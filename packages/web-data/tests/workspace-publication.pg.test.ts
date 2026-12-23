import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { previewRepresentativeVersion as preview, publishRepresentativeVersion as publish } from "../src/conversation-platform";
import { prisma as db } from "../src/prisma";
import { createRepresentative, getPublicRepresentativeRuntime, updateRepresentativeSetup } from "../src/representative-setup";
import { readWorkspaceDraft, saveWorkspaceDraft } from "../src/workspace/editor";
import { currentExecution } from "../src/workspace/history";
import { getDefaultSkills, setPatchChoice } from "../src/workspace/skill-defaults";
import { setWorkspaceSkillRepresentativeBinding } from "../src/workspace-skills";
import { changeLiveInstructions } from "../src/workspace/live";

const enabled = process.env.DELEGATE_WORKSPACE_PG_TEST === "1" && process.env.DELEGATE_POSTGRES_E2E === "1";
if (enabled) {
  const dbUrl = new URL(process.env.DATABASE_URL!);
  if (dbUrl.hostname !== "127.0.0.1" || dbUrl.pathname !== "/workspace_test") throw Error("Expected disposable database");
}
const faq = (summary: string) => [{ id: "return", title: "Refund", kind: "faq" as const, summary }];
async function fixture() {
  const { id: ownerId } = await db.owner.create({ data: { displayName: "Store" } });
  const rep = await createRepresentative({ ownerName: "Store", representativeName: "Support" }, { ownerId, operationId: randomUUID() });
  const target = { ownerId, slug: rep.slug };
  const full = { ownerId, representativeSlug: rep.slug, mode: "full" };
  const knowledge = { ...full, mode: "knowledge" };
  const command = (previewId: string, mode = "full") => ({ ...full, mode, previewId, publishedBy: ownerId, operationId: randomUUID() });
  const setup = () => updateRepresentativeSetup({ representativeSlug: rep.slug, syncOpenViking: false, input: {
    ...rep, publicMode: true, humanInLoop: false, knowledgePack: { ...rep.knowledgePack, faq: faq("7 days") },
  } });
  const edit = async (text: string, scope = "representative", owner = false) => {
    const draft = await readWorkspaceDraft(target);
    return saveWorkspaceDraft(target, { scope, text, action: "save", operationId: randomUUID(),
      expectedRevision: scope === "owner" ? draft.owner.revisionId : draft.representative.revisionId,
      ...(scope === "representative" ? { selection: { owner, representative: true } } : {}) });
  };
  const where = { representativeId: rep.id };
  const execution = (versionId: string) => currentExecution(db, { ...where, ownerId, versionId });
  const counts = async () => Promise.all([db.representativeVersion.count({ where }), db.workspaceSnapshot.count({ where }),
    db.representativeContextSync.count({ where: { ...where, trigger: "publish" } }),
    db.eventAudit.count({ where: { ...where, type: "REPRESENTATIVE_VERSION_PUBLISHED" } }),
    db.representativeSkillTrial.count({ where })]);
  return { target, full, knowledge, command, setup, edit, rep, ownerId, execution, counts, where };
}
describe.skipIf(!enabled)("reviewed publication", () => {
  it("publishes the form alone, retries concurrent confirmations and rejects old callers", async () => {
    const { target, full, knowledge, command, setup, rep, execution, counts } = await fixture();
    await expect(readWorkspaceDraft(target)).rejects.toThrow("WORKSPACE_SETUP_INCOMPLETE");
    await expect(preview(full)).rejects.toThrow("WORKSPACE_SETUP_INCOMPLETE");
    await setup();
    expect((await getPublicRepresentativeRuntime(rep.slug)).status).not.toBe("available");
    await expect(preview(knowledge)).rejects.toThrow("WORKSPACE_CONFLICT");
    const plan = await preview(full);
    expect(plan.text).toContain(rep.name);
    expect(plan.skills.map(s => s.slug).sort()).toEqual(["founder-core", "spreadsheet-analysis"]);
    const input = command(plan.previewId);
    for (const invalid of [full, { ...input, operationId: undefined }, { ...input, previewId: undefined }, { ...input, tools: [] }])
      await expect(publish(invalid)).rejects.toThrow();
    expect(await counts()).toEqual([0, 0, 0, 0, 0]);
    const [one, two] = await Promise.all([publish(input), publish(input)]);
    expect(one.id).toBe(two.id);
    expect((await execution(one.id)).prompt).toContain(rep.name);
    expect((await getPublicRepresentativeRuntime(rep.slug)).status).toBe("available");
    await expect(publish({ ...input, changeSummary: "changed" })).rejects.toThrow("WORKSPACE_CONFLICT");
    await expect(publish(command(plan.previewId))).rejects.toThrow("WORKSPACE_NO_RELEASE_CHANGE");
    await expect(preview(full)).rejects.toThrow("WORKSPACE_NO_RELEASE_CHANGE");
    expect(await counts()).toEqual([1, 1, 1, 1, 0]);
  });
  it("takes the advanced path before publication and checks inherited input again at commit", async () => {
    const { target, full, command, setup, edit, rep, ownerId, execution, counts } = await fixture();
    await setup();
    const list = (await getDefaultSkills(ownerId)).items;
    await setWorkspaceSkillRepresentativeBinding({ ownerId, representativeSlug: rep.slug,
      installId: list.find(i => i.slug === "founder-core")!.installId, enabled: false, changedBy: ownerId });
    await setPatchChoice(target, { installId: list.find(i => i.slug === "spreadsheet-analysis")!.installId,
      expectedRevision: 0, operationId: randomUUID(), enabled: false });
    await edit("[ 开]\n# Style\nBroken");
    await expect(preview(full)).rejects.toThrow("WORKSPACE_CONFLICT");
    await edit("[开]\n# Style\nFirst", "owner");
    const text = "[开]\n# Style {继承: Owner}\nLocal";
    await edit(text, "representative", true);
    const old = await preview(full);
    await edit("[开]\n# Style\nUpdated", "owner");
    await expect(publish(command(old.previewId))).rejects.toThrow("WORKSPACE_CONFLICT");
    expect((await readWorkspaceDraft(target)).representative.text).toBe(text);
    const plan = await preview(full);
    expect(plan.skills.map(s => s.slug)).toEqual(["spreadsheet-analysis"]);
    expect(plan.text).toMatch(/Updated[\s\S]*Local/);
    const version = await publish(command(plan.previewId));
    const online = await execution(version.id);
    expect(online.patches[0]?.useOwner).toBe(false);
    expect(online.prompt).toContain("Updated");
    expect(online.prompt).not.toContain(rep.name);
    expect(version.snapshot).toMatchObject({ identity: { displayName: rep.name } });
    expect(await counts()).toEqual([1, 1, 1, 1, 0]);
  });
  it("keeps the active composition and policy when publishing FAQs despite unrelated drafts", async () => {
    const { full, knowledge, command, setup, edit, rep, execution, counts, where, target } = await fixture();
    await setup();
    const v1 = await publish(command((await preview(full)).previewId));
    const live = await edit("[开]\n# Tone\nKEEP_ME");
    const plan = await changeLiveInstructions(target, { action: "preview", mode: "personal", revisionId: live.revisionId });
    if (plan.action !== "preview") throw Error("Expected preview");
    await changeLiveInstructions(target, { action: "confirm", previewId: plan.previewId, operationId: randomUUID(), versionId: v1.id });
    const before = await execution(v1.id);
    await expect(preview(full)).rejects.toThrow("WORKSPACE_NO_RELEASE_CHANGE");
    await db.knowledgePack.update({ where, data: { faq: faq("14 days"), identitySummary: "DRAFT_IDENTITY" } });
    await db.representative.update({ where: { id: rep.id }, data: { displayName: "DRAFT_NAME", agentBehavior: {
      version: 1, answerScope: "owner_and_domain", knowledgePolicy: "domain_only", commitmentPolicy: "information_only" } } });
    await edit("Broken first line");
    const review = await preview(knowledge);
    expect(review.text).toContain("KEEP_ME");
    expect(JSON.stringify(review)).not.toContain("DRAFT");
    await edit("[开]\n# Tone\nDO_NOT_USE");
    const input = command(review.previewId, "knowledge");
    await expect(db.representativeVersion.create({ data: { ...where, versionNumber: 2,
      snapshot: { ...(v1.snapshot as object), knowledgeBaseVersionId: v1.id, publicMode: false } } }))
      .rejects.toThrow("knowledge publication changed unrelated fields");
    const [first, retry] = await Promise.all([publish(input), publish(input)]);
    expect(first.id).toBe(retry.id);
    expect(first.snapshot).toMatchObject({ identity: { displayName: rep.name }, agentBehavior: rep.agentBehavior,
      knowledge: { faq: faq("14 days") } });
    expect(JSON.stringify(first.snapshot)).not.toContain("DRAFT");
    expect((await execution(first.id))).toMatchObject({ prompt: before.prompt, patches: before.patches });
    expect((await readWorkspaceDraft(target)).representative.text).toContain("DO_NOT_USE");
    expect(await counts()).toEqual([2, 3, 2, 2, 0]);
  });
  it("keeps version, execution, job and receipt atomic on interruption or stale authorization", async () => {
    const { full, command, setup, rep, counts, ownerId } = await fixture();
    await setup();
    const plan = await preview(full);
    const input = command(plan.previewId);
    const release = await db.workspaceSkillRelease.findFirstOrThrow({ where: { install: {
      ownerId, skillPack: { slug: "spreadsheet-analysis" } } } });
    await db.workspaceSkillRelease.update({ where: { id: release.id }, data: { registryTrustEligible: false } });
    await expect(publish(input)).rejects.toThrow("Skill verification");
    await db.workspaceSkillRelease.update({ where: { id: release.id }, data: { registryTrustEligible: true } });
    // Interrupt after version, queue and mapping writes. Only this disposable
    // database has the test trigger. Never use it in a developer database.
    await db.$executeRaw`CREATE FUNCTION interrupt_workspace_publication() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'interrupted publication'; END $$`;
    await db.$executeRaw`CREATE TRIGGER interrupt_workspace_publication BEFORE INSERT ON "EventAudit"
      FOR EACH ROW WHEN (NEW.type = 'REPRESENTATIVE_VERSION_PUBLISHED') EXECUTE FUNCTION interrupt_workspace_publication()`;
    try {
      await expect(publish(input)).rejects.toThrow("interrupted publication");
    } finally {
      await db.$executeRaw`DROP TRIGGER interrupt_workspace_publication ON "EventAudit"`;
      await db.$executeRaw`DROP FUNCTION interrupt_workspace_publication()`;
    }
    expect(await counts()).toEqual([0, 0, 0, 0, 0]);
    expect(await db.workspaceReceipt.count({ where: { ownerId, operationId: input.operationId } })).toBe(0);
    expect((await db.representative.findUniqueOrThrow({ where: { id: rep.id } })).activeVersionId).toBeNull();
    expect((await publish(input)).versionNumber).toBe(1);
    expect(await counts()).toEqual([1, 1, 1, 1, 0]);
  });
  it("rejects a different asset grant even when the body and checksum are unchanged", async () => {
    const { ownerId, where, full, knowledge, command, setup, counts, edit } = await fixture();
    await setup();
    const pending = await preview(full);
    await edit("[开]\\n# Unselected\\nPrivate", "owner");
    await publish(command(pending.previewId));
    const asset = await db.knowledgeAsset.create({ data: { ownerId, kind: "TEXT", status: "READY", title: "Terms",
      checksum: "a".repeat(64), processingVersion: 1, visibility: "SELECTED_REPRESENTATIVES",
      representativeLinks: { create: { ...where, reviewStatus: "APPROVED", enabled: true } } } });
    const first = await preview(knowledge);
    await db.knowledgeAsset.update({ where: { id: asset.id }, data: { visibility: "PUBLIC_MATERIAL" } });
    await expect(publish(command(first.previewId, "knowledge"))).rejects.toThrow("WORKSPACE_CONFLICT");
    const second = await preview(knowledge);
    await db.knowledgeAsset.update({ where: { id: asset.id }, data: { archivedAt: new Date() } });
    await expect(publish(command(second.previewId, "knowledge"))).rejects.toThrow("WORKSPACE_CONFLICT");
    expect(await counts()).toEqual([1, 1, 1, 1, 0]);
  });
});
