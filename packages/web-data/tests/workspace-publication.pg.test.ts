import { bindAtCurrentRevision } from "./workspace-skill-fixture";
import { createClawHubSkillAdapter, matchClawHubSkillPacks } from "../src/clawhub-skill-adapter";
import { beginSkillTrial, confirmSkillTrial, finishSkillTrial, loadSkillTrialDraft } from "../src/skill-trial";
import { generateAgentsMd } from "../src/workspace/agents";
import { seedCatalog } from "./workspace-catalog-fixture";
import { checkPublicClawHubSkillSelection, listPublicClawHubSkillCatalog } from "../src/public-skill-catalog";
import { duringOwnerSave, edit, newChat } from "./workspace-activation-fixture";
import { claw, textInstallFixture } from "./workspace-skill-fixture";
import { getRepresentativeComputePolicyView, disableRepresentativeCompute } from "../src/compute-policy-view";
import { getRepresentativeOperationsSnapshot, acceptInboundConversationMessage, editConversationMessage, redactConversationMessage } from "../src/conversation-platform";
import { getRepresentativeRuntimeAuthoritySnapshot, getRepresentativeRuntimeSetupSnapshot, getRepresentativeSetupSnapshot } from "../src/representative-setup";
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it, vi, afterEach } from "vitest";
import { activateRepresentativeVersion as restore, listRepresentativeRevisions as revisions,
  previewRepresentativeRestore as reviewRestore, previewRepresentativeVersion as preview, publishRepresentativeVersion as publish } from "../src/conversation-platform";
import { prisma as db } from "../src/prisma";
import { createRepresentative, getPublicRepresentativeRuntime, updateRepresentativeSetup } from "../src/representative-setup";
import { readWorkspaceDraft, saveWorkspaceDraft } from "../src/workspace/editor";
import { changeSharedInstructions } from "../src/workspace/impact";
import { readPatch, savePatch } from "../src/workspace/patches";
import { backfillWorkspaceBatch, currentExecution, readExecution } from "../src/workspace/history";
import { getDefaultSkills, readSkillSetup, setPatchChoice } from "../src/workspace/skill-defaults";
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
  const setup = () => updateRepresentativeSetup({ changedBy: ownerId, operationId: randomUUID(), representativeSlug: rep.slug, syncOpenViking: false, input: {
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
  it("rejects unsupported answer policy in readiness, preview and stale confirmation, then accepts a compatible policy", async () => {
    const { setup, full, command, rep, ownerId, counts } = await fixture();
    await setup();
    const stale = command((await preview(full)).previewId);
    const before = await counts();
    const readiness = async () => (await getRepresentativeOperationsSnapshot({
      ownerId, representativeSlug: rep.slug,
    }))?.readiness.find(row => row.id === "answer_policy")?.complete;
    const update = (knowledgePolicy: string) => db.representative.update({ where: { id: rep.id }, data: {
      agentBehavior: { version: 1, answerScope: "open_public", knowledgePolicy, commitmentPolicy: "information_only" },
    } });
    await update("domain_only");
    expect(await readiness()).toBe(false);
    await expect(preview(full)).rejects.toMatchObject({ reason: "answer_policy_unsupported" });
    await expect(publish(stale)).rejects.toMatchObject({ reason: "answer_policy_unsupported" });
    expect(await counts()).toEqual(before);
    await update("domain_first");
    expect(await readiness()).toBe(true);
    const accepted = command((await preview(full)).previewId);
    const release = await publish(accepted);
    expect((await publish(accepted)).id).toBe(release.id);
    expect(await counts()).toEqual([1, 1, 1, 1, 0]);
  });

  it("replays a committed publication after pausing or archiving without allowing a fresh publication", async () => {
    const { setup, full, command, rep, counts } = await fixture();
    await setup();
    const request = command((await preview(full)).previewId);
    const version = await publish(request);
    const original = await counts();
    for (const lifecycleState of ["PAUSED", "ARCHIVED"] as const) {
      await db.representative.update({ where: { id: rep.id }, data: { lifecycleState } });
      expect((await publish(request)).id).toBe(version.id);
      await expect(publish({ ...request, changeSummary: "different" })).rejects.toThrow("WORKSPACE_CONFLICT");
      await expect(preview(full)).rejects.toThrow("WORKSPACE_CONFLICT");
      expect(await counts()).toEqual(original);
    }
  });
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
  it.each(["representative", "owner"] as const)("rechecks first publication after waiting for the %s writer", async lock => {
    const { target, full, command, setup, edit, rep, ownerId, execution, counts } = await fixture();
    await setup();
    const draft = await edit("[开]\n# Style\nFirst", "owner");
    await edit("[开]\n# Style {继承: Owner}\nLocal", "representative", true);
    const old = await preview(full);
    const before = await counts();
    const request = command(old.previewId);
    const saving = { ownerId, representativeId: rep.id };
    await expect(duringOwnerSave(saving, lock, draft.revisionId, "[开]\n# Style\nChanged", () => publish(request)))
      .rejects.toThrow("WORKSPACE_CONFLICT");
    expect(await counts()).toEqual(before);
    expect(await db.workspaceReceipt.count({ where: { ownerId, operationId: request.operationId } })).toBe(0);
    expect((await readWorkspaceDraft(target)).owner.text).toContain("Changed");
    const fresh = await preview(full);
    const version = await publish(command(fresh.previewId));
    expect((await execution(version.id)).prompt).toMatch(/Changed[\s\S]*Local/);
  });
  it("shows the committed Owner draft when publication preview waits for a sibling", async () => {
    const { full, setup, edit, rep, ownerId, counts } = await fixture();
    await setup();
    const draft = await edit("[开]\n# Style\nFirst", "owner");
    await edit("[开]\n# Style {继承: Owner}\nLocal", "representative", true);
    const before = await counts();
    const plan = await duringOwnerSave({ ownerId, representativeId: rep.id }, "owner", draft.revisionId,
      "[开]\n# Style\nChanged", () => preview(full));
    expect(plan.text).toMatch(/Changed[\s\S]*Local/);
    expect(plan.text).not.toContain("First");
    expect(await counts()).toEqual(before);
  });
  it("takes the advanced path before publication and checks inherited input again at commit", async () => {
    const { target, full, command, setup, edit, rep, ownerId, execution, counts } = await fixture();
    await setup();
    const list = (await getDefaultSkills(ownerId)).items;
    await bindAtCurrentRevision({ ownerId, representativeSlug: rep.slug,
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
    const restored = await reviewRestore({ ownerId, representativeSlug: rep.slug, versionId: version.id });
    expect(plan.text).toBe(online.segments.map(s => s.text).join(""));
    expect(restored.text).toBe(plan.text);
    expect(online.prompt).toContain("Updated");
    expect(online.prompt).not.toContain(rep.name);
    expect(version.snapshot).toMatchObject({ identity: { displayName: rep.name } });
    expect(await counts()).toEqual([1, 1, 1, 1, 0]);
  });
  it("only adopts an edited shared file on explicit full release selection", async () => {
    const { full, knowledge, setup, edit, command, where, execution } = await fixture();
    await setup();
    await edit("[开]\n# Return\n7 days\n# Shipping\n3 days", "owner");
    await edit("[开]\n# Return\nLocal", "representative", true);
    await publish(command((await preview(full)).previewId));
    await db.knowledgePack.update({ where, data: { faq: faq("New FAQ") } });
    await edit("[开]\n# Return\n14 days\n# Shipping\n5 days", "owner");
    await edit("[开]\n# Greeting\nHello", "representative", true);
    const retained = await preview(full);
    expect(retained.text).toMatch(/7 days[\s\S]*3 days/);
    expect(retained.newerOwner).toBe(true);
    const latest = await preview({ ...full, owner: "latest" });
    expect(latest.text).toMatch(/14 days[\s\S]*5 days/);
    await expect(preview({ ...knowledge, owner: "latest" })).rejects.toThrow();
    await expect(publish(command(latest.previewId))).rejects.toThrow("WORKSPACE_CONFLICT");
    await edit("[broken]", "owner");
    await expect(preview({ ...full, owner: "latest" })).rejects.toThrow();
    const next = await publish(command(retained.previewId));
    expect((await execution(next.id)).prompt).toContain("7 days");
  });
  it("distinguishes empty selected instructions and additions from unselected ones", async () => {
    const { full, setup, edit } = await fixture();
    await setup();
    await edit("[开]", "owner");
    await edit("[关]", "representative", true);
    const review = await preview(full);
    expect(review.text).toBe("");
    expect(review.files).toEqual({ owner: "empty", representative: "off" });
    expect(review.skills.find(s => s.slug === "spreadsheet-analysis")?.selection).toEqual({ owner: true, representative: false });
    await edit("[开]", "representative", false);
    expect((await preview(full)).files).toEqual({ owner: "unselected", representative: "empty" });
  });
  it("carries a legacy release through a knowledge correction without copying mutable instructions or patches", async () => {
    const { full, knowledge, setup, edit, command, where, ownerId, execution, rep } = await fixture();
    await setup();
    const first = await publish(command((await preview(full)).previewId));
    const original = await db.representativeVersion.create({ data: {
      ...where, versionNumber: 2, status: "PUBLISHED", snapshot: first.snapshot as object,
    } });
    await db.representative.update({ where: { id: rep.id }, data: { activeVersionId: original.id } });
    const { backfillWorkspaceBatch } = await import("../src/workspace/history");
    await backfillWorkspaceBatch(db, { ownerId, limit: 10 });
    await edit("[开]\n# Greeting\nDO_NOT_IMPORT");
    await db.knowledgePack.update({ where, data: { faq: faq("Updated FAQ") } });
    const review = await preview(knowledge);
    expect(review.text).not.toContain("DO_NOT_IMPORT");
    const next = await publish(command(review.previewId, "knowledge"));
    const result = await execution(next.id);
    expect(result.prompt).not.toContain("DO_NOT_IMPORT");
    expect(result.legacyRole).toBe(true);
    expect(result.patches).toHaveLength(1);
    expect(result.patches[0]).toMatchObject({ useOwner: false, useLocal: null, layers: [] });
    expect(next.snapshot).toMatchObject({ knowledge: { faq: faq("Updated FAQ") } });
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
  it("rejects a revoked standalone tool even when the published skill catalog is empty", async () => {
    const { ownerId, rep, setup, full, where, knowledge, command, counts } = await fixture();
    await setup();
    await db.representativeSkillPack.updateMany({ where, data: { enabled: false } });
    const tool = await db.representativeMcpBinding.create({ data: { ...where,
      slug: "lookup", displayName: "Lookup", serverUrl: "https://mcp.example.com/mcp",
      allowedToolNames: ["lookup"], defaultToolName: "lookup", approvalRequired: true } });
    const one = await publish(command((await preview(full)).previewId));
    expect(one.snapshot).toMatchObject({ skills: [], mcpBindings: [{ id: tool.id }] });
    await db.knowledgePack.update({ where, data: { faq: faq("20 days") } });
    const review = await preview(knowledge);
    const restoration = { ownerId, representativeSlug: rep.slug, versionId: one.id };
    const original = await reviewRestore(restoration);
    await db.representativeMcpBinding.update({ where: { id: tool.id }, data: { enabled: false } });
    await expect(publish(command(review.previewId, "knowledge"))).rejects.toThrow("Skill verification");
    await expect(restore({ ...restoration, previewId: original.previewId, operationId: randomUUID(), activatedBy: ownerId }))
      .rejects.toThrow("Skill verification");
    expect(await counts()).toEqual([1, 1, 1, 1, 0]);
  });

  it("filters revoked knowledge labels from both active and pinned model authority while keeping the published FAQ", async () => {
    const { ownerId, rep, where, full, command, setup } = await fixture();
    await setup();
    const titles = ["ARCHIVED", "DETACHED", "PRIVATE", "REJECTED", "RETAINED"];
    const assets = await Promise.all(titles.map(title => db.knowledgeAsset.create({ data: {
      ownerId, kind: "TEXT", status: "READY", title, extractedText: title, visibility: "SELECTED_REPRESENTATIVES",
      checksum: createHash("sha256").update(title).digest("hex"),
      representativeLinks: { create: { ...where, enabled: true, reviewStatus: "APPROVED" } },
    } })));
    const release = await publish(command((await preview(full)).previewId));
    await db.representativeVersionResource.create({ data: {
      ...where, publishedVersionId: release.id, sourceKind: "REPRESENTATIVE_VERSION_RESOURCE",
      resourceKey: "faq/index.md", citationTitle: "Refund", safeText: "7 days",
      contentHash: createHash("sha256").update("7 days").digest("hex"),
    } });
    const labels = async (id?: string) =>
      (await getRepresentativeRuntimeAuthoritySnapshot(rep.slug, id))?.knowledgeResources.map(row => row.title).sort();
    for (const id of [undefined, release.id]) expect(await labels(id)).toEqual([...titles, "Refund"].sort());

    await db.knowledgeAsset.update({ where: { id: assets[0]!.id }, data: { archivedAt: new Date() } });
    await db.knowledgeAssetRepresentative.updateMany({ where: { ...where, assetId: assets[1]!.id }, data: { enabled: false } });
    await db.knowledgeAsset.update({ where: { id: assets[2]!.id }, data: { visibility: "OWNER_ONLY" } });
    await db.knowledgeAssetRepresentative.updateMany({ where: { ...where, assetId: assets[3]!.id }, data: { reviewStatus: "REJECTED" } });
    await db.knowledgeAsset.update({ where: { id: assets[4]!.id }, data: { title: "PRIVATE_DRAFT", visibility: "PUBLIC_MATERIAL" } });
    for (const id of [undefined, release.id]) expect(await labels(id)).toEqual(["RETAINED", "Refund"]);
  });

  it("checks the same bound assets in review and readiness, including stale signatures and title changes", async () => {
    const { ownerId, rep, where, full, knowledge, command, setup } = await fixture();
    await setup();
    const operations = () => getRepresentativeOperationsSnapshot({ representativeSlug: rep.slug, ownerId });
    const asset = await db.knowledgeAsset.create({ data: { ownerId, kind: "TEXT", status: "PROCESSING", title: "双片搭配指南",
      visibility: "SELECTED_REPRESENTATIVES", representativeLinks: { create: { ...where, enabled: true, reviewStatus: "APPROVED" } } } });
    const current = await operations();
    expect(current?.readiness.find(item => item.id === "knowledge")?.complete).toBe(false);
    expect(current?.knowledgeBlockers).toEqual([{ title: "双片搭配指南", version: 1, reason: "processing" }]);
    await expect(preview(full)).rejects.toMatchObject({ reason: "knowledge_not_ready" });
    await db.knowledgeAsset.update({ where: { id: asset.id }, data: { status: "READY", extractedText: "搭配",
      checksum: createHash("sha256").update("搭配").digest("hex") } });
    expect((await operations())?.readiness.find(item => item.id === "knowledge")?.complete).toBe(true);
    const empty = await db.knowledgeAsset.create({ data: { ownerId, kind: "TEXT", status: "READY", title: "空文档",
      visibility: "SELECTED_REPRESENTATIVES", representativeLinks: { create: { ...where, enabled: true, reviewStatus: "APPROVED" } } } });
    expect((await operations())?.knowledgeBlockers).toEqual([{ title: "空文档", version: 1, reason: "invalid" }]);
    await db.knowledgeAssetRepresentative.updateMany({ where: { ...where, assetId: empty.id }, data: { enabled: false } });
    const first = await preview(full);
    expect(first.signature).toBe("Store");
    expect(first.after.knowledgeAssets[0]).toMatchObject({ title: "双片搭配指南", processingVersion: 1 });
    await db.owner.update({ where: { id: ownerId }, data: { displayName: "选片组" } });
    await expect(publish(command(first.previewId))).rejects.toThrow("WORKSPACE_CONFLICT");
    const second = await preview(full);
    await db.knowledgeAsset.update({ where: { id: asset.id }, data: { title: "主持手册" } });
    await expect(publish(command(second.previewId))).rejects.toThrow("WORKSPACE_CONFLICT");
    await publish(command((await preview(full)).previewId));
    await expect(preview(knowledge)).rejects.toMatchObject({ reason: "knowledge_unchanged" });
    await db.knowledgePack.update({ where, data: { identitySummary: "新的简介" } });
    await expect(preview(knowledge)).rejects.toMatchObject({ reason: "full_release_required" });
    const changed = await preview(full);
    expect(changed.before?.knowledgeAssets[0]?.title).toBe("主持手册");
    expect(changed.after.summary).toBe("新的简介");
    expect(changed.before?.summary).not.toBe(changed.after.summary);
    expect((await operations())?.publicIndex).toMatchObject({ projected: 0 });
  });

  it("reviews public sources as one set and stops the trial and release when the tool or grant is revoked", async () => {
    const { ownerId, rep, target, where, full, knowledge, command, setup, counts } = await fixture();
    await setup();
    const link = await db.representativeSkillPack.findFirstOrThrow({ where: { ...where, enabled: true,
      skillPack: { slug: "spreadsheet-analysis" } } });
    const tool = await db.representativeMcpBinding.create({ data: { ...where, representativeSkillPackLinkId: link.id,
      slug: "lookup", displayName: "Lookup", serverUrl: "https://mcp.example.com/mcp",
      allowedToolNames: ["lookup"], defaultToolName: "lookup", approvalRequired: true } });
    const one = await publish(command((await preview(full)).previewId));
    const asset = async (text: string, usageMode: "QA_SOURCE" | "PUBLIC_MATERIAL") =>
      db.knowledgeAsset.create({ data: { ownerId, kind: "TEXT", status: "READY", title: text, extractedText: text,
        checksum: createHash("sha256").update(text).digest("hex"), processingVersion: 1, visibility: "PUBLIC_MATERIAL",
        representativeLinks: { create: { ...where, usageMode, reviewStatus: "APPROVED", enabled: true } } } });
    const terms = await asset("ELIGIBLE_TERMS", "QA_SOURCE");
    const flyer = await asset("DOWNLOAD_ONLY", "PUBLIC_MATERIAL");
    const materials = [{ id: "cases", kind: "case_study", title: "Examples", summary: "NEW_EXAMPLE" }];
    await db.knowledgePack.update({ where, data: { faq: faq("21 days"), materials, identitySummary: "IDENTITY_DRAFT",
      policies: faq("POLICY_DRAFT"), serviceBoundaries: { marker: "BOUNDARY_DRAFT" } } });
    const review = await preview(knowledge);
    expect(review.after.knowledgeAssets).toHaveLength(2);
    const { prepareKnowledgeTrial } = await import("../src/workspace/knowledge-trial");
    const request = { ...target, previewId: review.previewId, changeSummary: "", text: "When can I return this?" };
    const sample = await prepareKnowledgeTrial(request);
    for (const word of ["21 days", "NEW_EXAMPLE", "ELIGIBLE_TERMS"]) expect(sample.trialReference).toContain(word);
    expect(sample.instructions + sample.trialReference).not.toMatch(/DOWNLOAD_ONLY|IDENTITY_DRAFT|POLICY_DRAFT|BOUNDARY_DRAFT/);
    const commit = command(review.previewId, "knowledge");
    await db.representativeMcpBinding.update({ where: { id: tool.id }, data: { enabled: false } });
    await expect(sample.authorize()).rejects.toThrow();
    await expect(publish(commit)).rejects.toThrow();
    expect(await counts()).toEqual([1, 1, 1, 1, 0]);
    await db.representativeMcpBinding.update({ where: { id: tool.id }, data: { enabled: true } });
    const next = await preview(knowledge);
    const two = await publish(command(next.previewId, "knowledge"));
    expect(two.snapshot).toMatchObject({ knowledge: { faq: faq("21 days"), materials },
      mcpBindings: (one.snapshot as { mcpBindings: unknown }).mcpBindings });
    expect(JSON.stringify(two.snapshot)).not.toMatch(/IDENTITY_DRAFT|POLICY_DRAFT|BOUNDARY_DRAFT/);
    expect((two.snapshot as { knowledgeAssets: unknown[] }).knowledgeAssets).toHaveLength(2);
    await db.knowledgePack.update({ where, data: { faq: faq("22 days") } });
    const third = await preview(knowledge);
    const revised = await prepareKnowledgeTrial({ ...request, previewId: third.previewId });
    await db.knowledgeAsset.update({ where: { id: terms.id }, data: { archivedAt: new Date() } });
    await expect(revised.authorize()).rejects.toThrow();
    await expect(publish(command(third.previewId, "knowledge"))).rejects.toThrow();
    await expect(preview(knowledge)).rejects.toThrow();
    expect(await counts()).toEqual([2, 2, 2, 2, 0]);
    expect((await db.representative.findUniqueOrThrow({ where: { id: rep.id } })).activeVersionId).toBe(two.id);
    expect(JSON.stringify(two.snapshot)).toContain(flyer.id);
  });

  it("rejects a different asset grant even when the body and checksum are unchanged", async () => {
    const { ownerId, where, full, knowledge, command, setup, counts, edit } = await fixture();
    await setup();
    const pending = await preview(full);
    await edit("[开]\n# Unselected\nPrivate", "owner");
    await publish(command(pending.previewId));
    const asset = await db.knowledgeAsset.create({ data: { ownerId, kind: "TEXT", status: "READY", title: "Terms",
      checksum: createHash("sha256").update("Terms").digest("hex"), processingVersion: 1, visibility: "SELECTED_REPRESENTATIVES",
      representativeLinks: { create: { ...where, reviewStatus: "APPROVED", enabled: true } } } });
    await expect(preview(knowledge)).rejects.toThrow("WORKSPACE_CONFLICT");
    await db.knowledgeAsset.update({ where: { id: asset.id }, data: { extractedText: "Terms" } });
    const first = await preview(knowledge);
    await db.knowledgeAsset.update({ where: { id: asset.id }, data: { visibility: "PUBLIC_MATERIAL" } });
    await expect(publish(command(first.previewId, "knowledge"))).rejects.toThrow("WORKSPACE_CONFLICT");
    const second = await preview(knowledge);
    await db.knowledgeAsset.update({ where: { id: asset.id }, data: { archivedAt: new Date() } });
    await expect(publish(command(second.previewId, "knowledge"))).rejects.toThrow("WORKSPACE_CONFLICT");
    expect(await counts()).toEqual([1, 1, 1, 1, 0]);
  });
});

async function releasePair() {
  const f = await fixture();
  await f.setup();
  const one = await publish(f.command((await preview(f.full)).previewId));
  const first = await f.execution(one.id);
  const edit = await f.edit("[开]\n# Tone\nRESTORED_WORDING");
  const live = await changeLiveInstructions(f.target, { action: "preview", mode: "personal", revisionId: edit.revisionId });
  if (live.action !== "preview") throw Error("Expected preview");
  await changeLiveInstructions(f.target, { action: "confirm", previewId: live.previewId, versionId: one.id, operationId: randomUUID() });
  const second = await f.execution(one.id);
  await db.knowledgePack.update({ where: f.where, data: { faq: faq("20 days") } });
  const two = await publish(f.command((await preview(f.knowledge)).previewId, "knowledge"));
  const select = (versionId: string, snapshotId?: string) => ({ ownerId: f.ownerId, representativeSlug: f.rep.slug,
    versionId, ...(snapshotId ? { snapshotId } : {}) });
  const prepare = async (versionId: string, snapshotId?: string) => {
    const input = select(versionId, snapshotId);
    const review = await reviewRestore(input);
    return { ...input, previewId: review.previewId, operationId: randomUUID(), activatedBy: f.ownerId };
  };
  const state = () => db.representative.findUniqueOrThrow({ where: { id: f.rep.id },
    select: { workspaceSequence: true, publicationSequence: true, activeVersionId: true } });
  const jobs = () => db.representativeContextSync.count({ where: { ...f.where, trigger: "activate" } });
  return { ...f, one, two, first, second, select, prepare, state, jobs };
}

describe.skipIf(!enabled)("historical restoration", () => {
  it("requires a preview even for one target, selects the original by default and replays without switching again", async () => {
    const { one, two, first, second, select, prepare, state, jobs, execution, edit, target, where, ownerId } = await releasePair();
    await edit("[开]\n# Tone\nPRIVATE_DRAFT");
    await expect(restore({ ...select(two.id), activatedBy: ownerId })).rejects.toThrow();
    await expect(reviewRestore(select(two.id, first.snapshotId))).rejects.toThrow();
    await expect(reviewRestore({ ...select(one.id), ownerId: "wrong" })).rejects.toThrow();
    const choices = await revisions(select(one.id));
    expect(choices).toHaveLength(2);
    expect(choices.map(r => r.source)).toEqual(["full", "personal"]);
    expect((await revisions(select(two.id))).map(r => r.source)).toEqual(["knowledge"]);
    expect(JSON.stringify(choices)).not.toMatch(/PRIVATE_DRAFT|RESTORED_WORDING/);
    expect(choices.find(c => c.published)?.id).toBe(first.snapshotId);
    expect(choices.find(c => c.current)?.id).toBe(second.snapshotId);
    const original = await reviewRestore(select(one.id));
    expect(original.text).not.toContain("RESTORED_WORDING");
    expect(original.snapshotId).toBe(first.snapshotId);
    const before = await state();
    const old = await prepare(one.id);
    await expect(restore(old)).rejects.toThrow("WORKSPACE_CONFLICT");
    await expect(restore({ ...old, snapshotId: second.snapshotId })).rejects.toThrow("WORKSPACE_CONFLICT");
    expect(await state()).toEqual(before);
    const operation = { ...old, snapshotId: first.snapshotId };
    const [a, b] = await Promise.all([restore(operation), restore(operation)]);
    expect(a).toEqual(b);
    expect(await execution(one.id)).toEqual(first);
    expect(await jobs()).toBe(1);
    expect((await state()).publicationSequence).toBe(before.publicationSequence + 1);
    await restore(await prepare(two.id));
    const after = await state();
    expect(await restore(operation)).toEqual(a);
    expect(await state()).toEqual(after);
    expect(await jobs()).toBe(2);
    expect((await readWorkspaceDraft(target)).representative.text).toContain("PRIVATE_DRAFT");
    const audit = await db.eventAudit.findMany({ where: { ...where, type: "REPRESENTATIVE_VERSION_ACTIVATED" } });
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toMatch(/RESTORED_WORDING|PRIVATE_DRAFT|previewId|operationId/);
  });

  it("rejects an intervening round trip, and changes same-version instructions without a new sync", async () => {
    const { one, two, first, second, prepare, state, jobs, execution } = await releasePair();
    const stale = await prepare(one.id, first.snapshotId);
    await restore(await prepare(one.id, first.snapshotId));
    await restore(await prepare(two.id));
    await expect(restore(stale)).rejects.toThrow("WORKSPACE_CONFLICT");
    await restore(await prepare(one.id, first.snapshotId));
    const before = await state();
    const commands = await Promise.all([prepare(one.id, second.snapshotId), prepare(one.id, second.snapshotId)]);
    const results = await Promise.allSettled(commands.map(restore));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(await execution(one.id)).toEqual(second);
    expect(await state()).toEqual({ ...before, workspaceSequence: before.workspaceSequence + 1 });
    expect(await jobs()).toBe(3);
  });

  it("never reconnects a paused channel and leaves a sibling untouched, even with a malformed historical entry", async () => {
    const { ownerId, rep, one, first, select, prepare, state, where } = await releasePair();
    const sibling = await createRepresentative({ ownerName: "Store", representativeName: "Sales" }, { ownerId, operationId: randomUUID() });
    const before = await db.representative.findUniqueOrThrow({ where: { id: sibling.id } });
    const pin = await db.workspaceSnapshot.findUniqueOrThrow({ where: { id: first.snapshotId } });
    const broken = await db.workspaceSnapshot.create({ data: { ownerId, ...where, versionId: one.id, basisId: pin.basisId,
      content: { ...(pin.content as object), segments: [{ scope: "representative", text: "UNKNOWN" }] } } });
    await expect(reviewRestore(select(one.id, broken.id))).rejects.toThrow();
    await expect(reviewRestore(select(one.id, "missing"))).rejects.toThrow();
    const web = { representativeId_kind: { ...where, kind: "WEB" as const } };
    await db.representativeChannelBinding.update({ where: web, data: { desiredState: "PAUSED" } });
    await restore(await prepare(one.id, first.snapshotId));
    expect((await state()).activeVersionId).toBe(one.id);
    expect((await db.representativeChannelBinding.findUniqueOrThrow({ where: web })).desiredState).toBe("PAUSED");
    expect(await db.representative.findUniqueOrThrow({ where: { id: sibling.id } })).toEqual(before);
    expect((await db.representative.findUniqueOrThrow({ where: { id: rep.id } })).lifecycleState).toBe("PUBLISHED");
  });

  it("checks asset access again between review and restoration", async () => {
    const { ownerId, full, command, setup, where, rep } = await fixture();
    await setup();
    const a = await db.knowledgeAsset.create({ data: { ownerId, kind: "TEXT", status: "READY", title: "Terms", extractedText: "Terms",
      checksum: createHash("sha256").update("Terms").digest("hex"), processingVersion: 1, visibility: "SELECTED_REPRESENTATIVES",
      representativeLinks: { create: { ...where, reviewStatus: "APPROVED", enabled: true } } } });
    const one = await publish(command((await preview(full)).previewId));
    await db.knowledgePack.update({ where, data: { faq: faq("14 days") } });
    const two = await publish(command((await preview(full)).previewId));
    const target = { ownerId, representativeSlug: rep.slug, versionId: one.id };
    const { previewId } = await reviewRestore(target);
    await db.knowledgeAsset.update({ where: { id: a.id }, data: { archivedAt: new Date() } });
    await expect(restore({ ...target, activatedBy: ownerId, previewId, operationId: randomUUID() }))
      .rejects.toMatchObject({ reason: "asset" });
    expect((await db.representative.findUniqueOrThrow({ where: { id: rep.id } })).activeVersionId).toBe(two.id);
  });

  it("rechecks the selected release and rejects suspension or withdrawal before commit", async () => {
    const { one, first, prepare, state, ownerId, jobs, rep } = await releasePair();
    const input = await prepare(one.id, first.snapshotId);
    const before = await state();
    const release = await db.workspaceSkillRelease.findFirstOrThrow({ where: { install: {
      ownerId, skillPack: { slug: "spreadsheet-analysis" } } } });
    await db.workspaceSkillRelease.update({ where: { id: release.id }, data: { registryTrustEligible: false } });
    await expect(restore(input)).rejects.toMatchObject({ reason: "skill", item: "spreadsheet-analysis" });
    await db.workspaceSkillRelease.update({ where: { id: release.id }, data: { registryTrustEligible: true } });
    await db.representative.update({ where: { id: rep.id }, data: { lifecycleState: "PAUSED" } });
    await expect(restore(input)).rejects.toThrow("WORKSPACE_CONFLICT");
    expect(await state()).toEqual(before);
    expect(await jobs()).toBe(0);
  });
});

describe.skipIf(!enabled)("confirmed selection history", () => {
  it("copies confirmed empty choices on knowledge release and restores them without editing drafts", async () => {
    const { ownerId, full, knowledge, target, command, setup, where, rep, edit, execution } = await fixture();
    await setup();
    const skill = (await getDefaultSkills(ownerId)).items.find(s => s.slug === "spreadsheet-analysis")!;
    const { installId } = skill;
    const choice = (enabled: boolean, expectedRevision: number) => setPatchChoice(target,
      { installId, enabled, expectedRevision, operationId: randomUUID() });
    await choice(false, 0);
    await edit("[开]", "owner");
    await edit("[开]");
    const v1 = await publish(command((await preview(full)).previewId));
    const snapshot = await execution(v1.id);
    const { releaseId } = snapshot.patches.find(p => p.installId === installId)!;
    const original = { ownerId, versionId: v1.id, representativeSlug: rep.slug };
    const prepare = async (versionId: string) => ({ ...original, versionId, activatedBy: ownerId, operationId: randomUUID(),
      previewId: (await reviewRestore({ ...original, versionId })).previewId });
    const sequences = () => db.representative.findUniqueOrThrow({ where: { id: rep.id },
      select: { publicationSequence: true, workspaceSequence: true } });
    const initial = await sequences();
    const select = async (params: object) => {
      const input = await changeLiveInstructions(target, { action: "preview", ...params });
      if (input.action !== "preview" || input.change !== "basis") throw Error("Expected empty selection");
      await changeLiveInstructions(target, { action: "confirm", versionId: v1.id, previewId: input.previewId, operationId: randomUUID() });
    };
    const selected = await edit("[开]", "representative", true);
    await select({ mode: "personal", owner: "latest", revisionId: selected.revisionId });
    const stale = await prepare(v1.id);
    await choice(true, 1);
    const confirmPatch = () => select({ mode: "patch", installId, releaseId, choiceRevision: 2 });
    await confirmPatch();
    await expect(restore(stale)).rejects.toThrow("WORKSPACE_CONFLICT");
    const revert = await prepare(v1.id);
    const receipt = await restore(revert);
    expect(receipt.change).toBe("basis");
    expect(await restore(revert)).toEqual(receipt);
    expect(await sequences()).toEqual(initial);
    expect(await execution(v1.id)).toEqual(snapshot);
    await select({ mode: "personal", owner: "latest", revisionId: selected.revisionId });
    await confirmPatch();
    const draft = await edit("[开]\n# Test\nPERSONAL_DRAFT");
    await db.knowledgePack.update({ where, data: { faq: faq("28 days") } });
    const v2 = await publish(command((await preview(knowledge)).previewId, "knowledge"));
    for (const [versionId, selected] of [[v1.id, false], [v2.id, true]] as const) {
      const history = await reviewRestore({ ...original, versionId });
      expect(history.selection?.owner).toBe(selected);
      expect(history.patches.find(p => p.slug === skill.slug)?.useOwner).toBe(selected);
      expect(history.text).not.toContain("PERSONAL_DRAFT");
    }
    const file = await edit("[开]\n# Shared\nNEW_OWNER", "owner");
    const patch = await savePatch({ ...target, installId }, { scope: "owner", releaseId,
      expectedRevision: null, text: "NEW_ADDITION", operationId: randomUUID() });
    for (const versionId of [v1.id, v2.id]) {
      await restore(await prepare(versionId));
      for (const source of [{ revisionId: file.revisionId }, { installId, revisionId: patch.revisionId }]) {
        const actual = await changeSharedInstructions(target, { action: "impact", ...source });
        expect(actual.items.map(i => i.slug)).toEqual(versionId === v1.id ? [] : [rep.slug]);
      }
      expect((await readWorkspaceDraft(target)).representative.revisionId).toBe(draft.revisionId);
    }
    expect(await db.workspaceSnapshot.count({ where })).toBe(2);
  });

  it("retains the confirmed inheritance declaration even if its rendered words are unchanged", async () => {
    const { ownerId, target, setup, edit, full, command, knowledge, where, rep } = await fixture();
    await setup();
    await edit("[开]\n# Returns\nKeep totals", "owner");
    await edit("[开]\n# Returns {继承: Owner}", "representative", true);
    const v1 = await publish(command((await preview(full)).previewId));
    const local = await edit("[开]\n# Returns {继承: 最近上级}", "representative", true);
    const input = await changeLiveInstructions(target, { action: "preview", mode: "personal", revisionId: local.revisionId });
    if (input.action !== "preview" || input.change !== "basis") throw Error("Expected equivalent inheritance");
    await changeLiveInstructions(target, { action: "confirm", versionId: v1.id, previewId: input.previewId, operationId: randomUUID() });
    await db.knowledgePack.update({ where, data: { faq: faq("28 days") } });
    const v2 = await publish(command((await preview(knowledge)).previewId, "knowledge"));
    const forVersion = (versionId: string) => reviewRestore({ representativeSlug: rep.slug, ownerId, versionId });
    const first = await forVersion(v1.id);
    const second = await forVersion(v2.id);
    expect(first.text).toBe(second.text);
    expect(first.inheritance).toEqual([{ path: ["Returns"], source: "Owner" }]);
    expect(second.inheritance).toEqual([{ path: ["Returns"], source: "最近上级" }]);
  });
});

describe.skipIf(!enabled)("released access and live restrictions", () => {
  it("leaves Web admission and the queue on the published value in both directions", async () => {
    const { setup, rep, ownerId, full, knowledge, command, where } = await fixture();
    const save = async (publicMode: boolean) => {
      const prior = await getRepresentativeSetupSnapshot(rep.slug);
      await updateRepresentativeSetup({ changedBy: ownerId, operationId: randomUUID(), representativeSlug: rep.slug, input: { ...prior!, publicMode } });
      expect((await getRepresentativeSetupSnapshot(rep.slug))?.publicMode).toBe(publicMode);
    };
    const send = async () => {
      const contact = await db.contact.create({ data: { ...where, sourceChannel: "web" } });
      const { id: conversationId } = await db.conversation.create({ data: { ...where, contactId: contact.id,
        channel: "PRIVATE_CHAT", state: "AI_QUEUED",
        channelBindings: { create: { kind: "WEB", externalConversationId: randomUUID() } },
      } });
      return acceptInboundConversationMessage({ representativeSlug: rep.slug, conversationId,
        clientMessageId: randomUUID(), text: "Check admission", channel: "web" });
    };
    const access = async () => (await getPublicRepresentativeRuntime(rep.slug)).status;
    await setup();
    await publish(command((await preview(full)).previewId));
    await save(false);
    expect(await access()).toBe("available");
    const queued = (await send()).run!;
    expect(queued.id).toBeTruthy();
    // This fixture tests admission. Keep its outbox job away from the separate
    // worker-claim suite, which shares this temporary database.
    await db.outboxEvent.updateMany({ where: { aggregateId: queued.id }, data: {
      availableAt: new Date(Date.now() + 86_400_000),
    } });
    await db.knowledgePack.update({ where, data: { faq: faq("14 days") } });
    await publish(command((await preview(knowledge)).previewId, "knowledge"));
    expect(await access()).toBe("available");
    await publish(command((await preview(full)).previewId));
    expect(await access()).toBe("private");
    await save(true);
    expect(await access()).toBe("private");
    await expect(send()).rejects.toMatchObject({ code: "public_web_disabled" });
    await publish(command((await preview(full)).previewId));
    expect(await access()).toBe("available");
    await db.representativeChannelBinding.updateMany({ where: { ...where, kind: "WEB" }, data: { desiredState: "PAUSED" } });
    await save(true);
    expect(await access()).not.toBe("available");
    await expect(send()).rejects.toMatchObject({ code: "channel_paused" });
    await db.representativeChannelBinding.deleteMany({ where: { ...where, kind: "WEB" } });
    expect(await access()).not.toBe("available");
    await expect(send()).rejects.toMatchObject({ code: "channel_not_connected" });
  });

  it("preserves old execution ceilings and invalidates previews on immediate stop without consuming a new approval", async () => {
    const { setup, rep, full, command, ownerId, where } = await fixture();
    await setup();
    async function edit(enabled: boolean) {
      const before = await getRepresentativeSetupSnapshot(rep.slug);
      const saved = await updateRepresentativeSetup({ changedBy: ownerId, operationId: randomUUID(), representativeSlug: rep.slug,
        input: { ...before!, compute: { ...before!.compute, enabled, maxSessionMinutes: enabled ? 20 : 10 } } });
      expect(saved.compute.enabled).toBe(enabled);
    }
    const release = async () => publish(command((await preview(full)).previewId));
    const check = async (id: string, enabled: boolean) => {
      const actual = await getRepresentativeRuntimeAuthoritySnapshot(rep.slug, id);
      expect(actual?.compute.enabled).toBe(enabled);
      expect((await getRepresentativeRuntimeSetupSnapshot(rep.slug, id))?.compute.enabled).toBe(enabled);
    };
    const profile = () => db.capabilityPolicyProfile.findMany({ where, include: { rules: { orderBy: { id: "asc" } } } });
    const initial = await profile();
    await edit(true);
    expect(await profile()).toEqual(initial);
    const first = await release();
    await check(first.id, true);
    const running = await profile();
    await edit(false);
    expect(await profile()).toEqual(running);
    await check(first.id, true);
    const second = await release();
    await check(first.id, false);
    await edit(true);
    await check(first.id, false);
    await check(second.id, false);
    await expect(reviewRestore({ ownerId, representativeSlug: rep.slug, versionId: first.id })).rejects.toMatchObject({ reason: "capability" });
    const third = await release();
    await check(third.id, true);
    await check(second.id, false);
    await db.knowledgePack.update({ where, data: { faq: faq("24 days") } });
    const old = command((await preview(full)).previewId);
    const view = await getRepresentativeComputePolicyView(rep.slug);
    const stop = { action: "disable", versionId: third.id, operationId: randomUUID(), authoritySequence: view?.authoritySequence };
    await expect(disableRepresentativeCompute(ownerId, rep.slug, { ...stop, action: "enable" })).rejects.toThrow();
    await expect(disableRepresentativeCompute("unauthorized", rep.slug, stop)).rejects.toThrow();
    const receipt = await disableRepresentativeCompute(ownerId, rep.slug, stop);
    await check(first.id, false);
    await check(third.id, false);
    expect((await getRepresentativeSetupSnapshot(rep.slug))?.compute.enabled).toBe(true);
    await expect(publish(old)).rejects.toThrow("WORKSPACE_CONFLICT");
    const fourth = await release();
    expect(await disableRepresentativeCompute(ownerId, rep.slug, stop)).toEqual(receipt);
    expect(await disableRepresentativeCompute(ownerId, rep.slug, { ...stop, stopRunning: false })).toEqual(receipt);
    await expect(disableRepresentativeCompute(ownerId, rep.slug, { ...stop, stopRunning: true }))
      .rejects.toThrow("WORKSPACE_CONFLICT");
    await expect(disableRepresentativeCompute(ownerId, rep.slug, { ...stop, stopRunning: "true" }))
      .rejects.toThrow("WORKSPACE_INVALID");
    await expect(disableRepresentativeCompute(ownerId, rep.slug, { ...stop, operationId: randomUUID() })).rejects.toThrow();
    await check(fourth.id, true);
    expect(await db.eventAudit.count({ where: { ...where, type: "COMPUTE_POLICY_CHANGED",
      payload: { path: ["kind"], equals: "compute_disabled" } } })).toBe(1);
  });
});

describe.skipIf(!enabled)("guarded setup writes", () => {
  it("rejects missing or reused keys, rechecks ownership and commits a single setup revision", async () => {
    const { rep, target, ownerId, where } = await fixture();
    const input = { ...rep, publicMode: true, name: "SETUP_SECRET", knowledgePack: { ...rep.knowledgePack, faq: faq("7 days") } };
    const request = { input, representativeSlug: rep.slug, changedBy: ownerId, operationId: randomUUID() };
    const attempt = (payload: unknown) => updateRepresentativeSetup(payload as typeof request);
    for (const bad of [{ ...request, operationId: undefined }, { ...request, changedBy: undefined },
      { ...request, input: { ...input, knowledgePackRevision: undefined } }, { ...request, operationId: "bad" }]) {
      await expect(attempt(bad)).rejects.toThrow();
    }
    await expect(readWorkspaceDraft(target)).rejects.toThrow("WORKSPACE_SETUP_INCOMPLETE");
    const [first, second] = await Promise.all([attempt(request), attempt(request)]);
    expect(first.knowledgePackRevision).toBe(input.knowledgePackRevision + 1);
    expect(second).toEqual(first);
    await expect(attempt({ ...request, input: { ...input, name: "Another" } })).rejects.toMatchObject({ statusCode: 409 });
    await expect(attempt({ ...request, changedBy: "different-owner" })).rejects.toThrow();
    await expect(attempt({ ...request, operationId: randomUUID() })).rejects.toMatchObject({ statusCode: 409 });
    expect((await getRepresentativeSetupSnapshot(rep.slug))?.name).toBe("SETUP_SECRET");
    const receipt = await db.workspaceReceipt.findUniqueOrThrow({
      where: { ownerId_operationId: { ownerId, operationId: request.operationId } },
    });
    expect(JSON.stringify(receipt)).not.toContain("SETUP_SECRET");
    const next = await attempt({ ...request, operationId: randomUUID(), input: { ...first, name: "Later" } });
    expect(await attempt(request)).toEqual({ ...next, replayedRevision: first.knowledgePackRevision });
    expect((await getRepresentativeSetupSnapshot(rep.slug))?.knowledgePackRevision).toBe(next.knowledgePackRevision);
    expect(await db.representativeContextSync.count({ where })).toBe(0);
    expect(await db.workspaceRevision.count({ where })).toBe(1);
  });
});

const verdictEndpoint = () => vi.fn(async (input: Request | URL | string, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.pathname !== "/api/v1/skills/-/security-verdicts") throw Error("unexpected provider");
  const { items } = JSON.parse(String(init?.body)) as { items: { slug: string; ownerHandle: string; version: string }[] };
  return Response.json({ schema: "clawhub.skill.security-verdicts.v1", items: items.map(({ slug, ownerHandle, version }) => ({
    requestedOwnerHandle: ownerHandle, requestedSlug: slug, requestedVersion: version,
    publisherHandle: ownerHandle, slug, version, checkedAt: Date.now() - 1000,
    ok: true, decision: "pass", reasons: [], security: { status: "clean", passed: true },
  })) });
});

describe.skipIf(!enabled)("published skill choices", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("agrees on menu identity before activation, after activation and after restoring legacy", async () => {
    vi.stubGlobal("fetch", verdictEndpoint());
    const catalog = await seedCatalog(1);
    const version = await db.representativeVersion.create({ data: {
      representativeId: catalog.repId, versionNumber: 2, status: "PUBLISHED",
      snapshot: { ...catalog.snapshot, identity: { displayName: "Catalog" }, publicMode: true, knowledgeAssets: [] },
    } });
    await db.representative.update({ where: { id: catalog.repId }, data: { handoffPrompt: "Help", activeVersionId: version.id } });
    const t = { representativeId: catalog.repId, versionId: version.id, slug: catalog.representativeSlug, ownerId: catalog.ownerId };
    await backfillWorkspaceBatch(db, { ownerId: t.ownerId, limit: 10 });
    async function sendChoice(snapshotId: string | null, stale?: string) {
      const inbound = await newChat(t);
      const menu = await listPublicClawHubSkillCatalog(catalog, 0);
      const text = "$" + menu.skills[0]!.choice + " Polish";
      expect(await checkPublicClawHubSkillSelection(catalog, text)).toBe(true);
      if (stale) {
        expect(await checkPublicClawHubSkillSelection(catalog, stale)).toBe(false);
        await expect(acceptInboundConversationMessage({ ...inbound, text: stale }))
          .rejects.toMatchObject({ statusCode: 409, message: "skill_selection_unavailable" });
        expect(await db.message.count({ where: { conversationId: inbound.conversationId } })).toBe(0);
      }
      const result = await acceptInboundConversationMessage({ ...inbound, text });
      expect(result.run?.workspaceSnapshotId).toBe(snapshotId);
      // Leave no claimable work for the shared database's worker tests.
      await redactConversationMessage({ ...inbound, messageId: result.message.id });
      return text;
    }
    const initial = await sendChoice(null);
    const saved = await edit(t, "representative", "[开]\n# Task\nNew", false);
    const plan = await changeLiveInstructions(t, { action: "preview", mode: "personal", revisionId: saved.revisionId });
    if (plan.action !== "preview") throw Error("Expected preview");
    const applied = await changeLiveInstructions(t, { action: "confirm", previewId: plan.previewId,
      versionId: version.id, operationId: randomUUID() });
    if (applied.action !== "confirmed") throw Error("Expected confirmation");
    const updated = await sendChoice(applied.snapshotId, initial);
    const original = { ownerId: t.ownerId, representativeSlug: t.slug, versionId: version.id };
    const review = await reviewRestore(original);
    await restore({ ...original, activatedBy: t.ownerId, operationId: randomUUID(), previewId: review.previewId, snapshotId: review.snapshotId });
    const choice = await sendChoice(review.snapshotId, updated);
    expect(choice).not.toBe(initial);
    const inbound = await newChat(t);
    const release = { id: catalog.snapshot.skills[0]!.releaseId };
    await db.workspaceSkillRelease.update({ where: release, data: { registryTrustEvidence: { verdictObservedAt: Date.now() - 600_000 } } });
    await expect(acceptInboundConversationMessage({ ...inbound, text: choice }))
      .rejects.toMatchObject({ statusCode: 409, message: "skill_selection_unavailable" });
    await db.workspaceSkillRelease.update({ where: release, data: { registryTrustEvidence: { verdictObservedAt: Date.now() } } });
    const queued = await acceptInboundConversationMessage(await newChat(t));
    const editInput = { representativeSlug: t.slug, conversationId: queued.message.conversationId,
      messageId: queued.message.id, editedBy: "user", text: choice };
    const approval = await db.approvalRequest.create({ data: {
      representativeId: t.representativeId, workspaceSkillReleaseId: release.id, reason: "test",
      requestedActionSummary: "test", riskSummary: "test", status: "REJECTED",
    } });
    await expect(acceptInboundConversationMessage({ ...inbound, text: choice }))
      .rejects.toMatchObject({ statusCode: 409, message: "skill_selection_unavailable" });
    expect(await checkPublicClawHubSkillSelection(catalog, choice)).toBe(false);
    expect((await listPublicClawHubSkillCatalog(catalog, 0)).skills).toHaveLength(0);
    await expect(editConversationMessage(editInput)).rejects.toMatchObject({ statusCode: 409, message: "skill_selection_unavailable" });
    expect(await db.generationRun.findMany({ where: { inputMessageId: queued.message.id } }))
      .toMatchObject([{ id: queued.run!.id, status: "QUEUED" }]);
    expect((await db.message.findUniqueOrThrow({ where: { id: queued.message.id } })).text).toBe(queued.message.text);
    await db.approvalRequest.update({ where: { id: approval.id }, data: { workspaceSkillReleaseId: null } });
    await db.workspaceSkillRelease.update({ where: release, data: { registryTrustEvidence: { verdictObservedAt: Date.now() - 600_000 } } });
    expect((await editConversationMessage(editInput)).action).toBe("replace_queued_run");
    await redactConversationMessage(editInput);
    await db.workspaceSkillRelease.update({ where: release, data: { status: "REJECTED" } });
    expect(await checkPublicClawHubSkillSelection(catalog, choice)).toBe(false);
    for (const text of [choice, "$" + catalog.slugs[0] + " Polish"]) {
      await expect(acceptInboundConversationMessage({ ...inbound, text }))
        .rejects.toMatchObject({ statusCode: 409, message: "skill_selection_unavailable" });
    }
    const where = { conversationId: inbound.conversationId };
    expect(await db.message.count({ where })).toBe(0);
    expect(await db.generationRun.count({ where })).toBe(0);
  });
  it("tries and releases only reviewed knowledge against two superseded packages without affecting the sibling", async () => {
    const { setup, ownerId, target, rep, full, knowledge, command, where, execution, edit } = await fixture();
    await setup();
    vi.stubGlobal("fetch", verdictEndpoint());
    const sibling = await createRepresentative({ ownerName: "Store", representativeName: "Sales" }, { ownerId, operationId: randomUUID() });
    await updateRepresentativeSetup({ representativeSlug: sibling.slug, changedBy: ownerId, operationId: randomUUID(),
      syncOpenViking: false, input: { ...sibling, publicMode: true, knowledgePack: { ...sibling.knowledgePack, faq: faq("5 days") } } });
    const bindPackage = async (name: string) => {
      const { skill, install, releaseData } = await textInstallFixture(name);
      const { id: installId } = await install(ownerId);
      const old = await db.workspaceSkillRelease.findFirstOrThrow({ where: { installId } });
      for (const representativeSlug of [rep.slug, sibling.slug]) {
        await bindAtCurrentRevision({ ownerId, representativeSlug, installId, enabled: true, changedBy: ownerId });
      }
      await savePatch({ ...target, installId }, { scope: "representative", releaseId: old.id, expectedRevision: null,
        expectedChoice: 0, text: "PIN_" + name, operationId: randomUUID() });
      return { name, installId, old, skill, releaseData };
    };
    const skills = [await bindPackage("polish"), await bindPackage("rewrite")];
    await edit("[开]\n# Style\nLIVE_ONLY");
    const one = await publish(command((await preview(full)).previewId));
    const sisterReview = await preview({ ...full, representativeSlug: sibling.slug });
    const sister = await publish({ ...command(sisterReview.previewId), representativeSlug: sibling.slug });
    for (const { name, installId, old, releaseData } of skills) {
      const next = claw("1.1.0", name);
      await db.$transaction([
        db.workspaceSkillRelease.update({ where: { id: old.id }, data: { status: "SUPERSEDED" } }),
        db.workspaceSkillRelease.create({ data: { installId, ...releaseData(next) } }),
        db.workspaceSkillInstall.update({ where: { id: installId }, data: { installedVersion: next.version } }),
        db.representativeSkillPack.updateMany({ where: { workspaceInstallId: installId }, data: { installedVersion: next.version } }),
      ]);
    }
    await edit("[开]\n# Style\nDRAFT_ONLY");
    await db.knowledgePack.update({ where, data: { faq: faq("20 days"), identitySummary: "IDENTITY_DRAFT" } });
    const review = await preview(knowledge);
    const { prepareKnowledgeTrial } = await import("../src/workspace/knowledge-trial");
    const request = { ...target, previewId: review.previewId, changeSummary: "", text: "Polish and rewrite" };
    await expect(prepareKnowledgeTrial({ ...request, slug: sibling.slug })).rejects.toThrow();
    const candidate = await prepareKnowledgeTrial(request);
    expect(candidate.trialReference).toContain("20 days");
    expect(candidate.instructions).toContain("LIVE_ONLY");
    expect(candidate.instructions + candidate.trialReference).not.toMatch(/DRAFT_ONLY|IDENTITY_DRAFT|5 days/);
    const signal = new AbortController().signal;
    const inspect = async (adapter: typeof candidate.fixedSkills) => {
      const result = await adapter.discover({ query: request.text, maximumResults: 5, signal });
      expect(result.items.map(p => p.id)).toEqual(skills.map(s => s.skill.slug));
      return Promise.all(result.items.map(async (entry, i) => {
        expect(entry.version).toEqual("1.0.0");
        const pack = await adapter.load({ ...entry, signal });
        if (!pack) throw Error("Expected pinned contents");
        expect(pack.instructions).toContain("PIN_" + skills[i]!.name);
        return [entry, pack.instructions];
      }));
    };
    const before = await inspect(candidate.fixedSkills);
    const live = await getRepresentativeSetupSnapshot(rep.slug);
    await updateRepresentativeSetup({ representativeSlug: rep.slug, changedBy: ownerId, operationId: randomUUID(),
      syncOpenViking: false, input: { ...live!, name: "Unsaved name" } });
    await candidate.authorize();
    const commit = command(review.previewId, "knowledge");
    const two = await publish(commit);
    expect((await publish(commit)).id).toBe(two.id);
    await expect(candidate.authorize()).rejects.toThrow();
    const published = (await getRepresentativeRuntimeSetupSnapshot(rep.slug, two.id))!;
    const workspace = await execution(two.id);
    const adapter = createClawHubSkillAdapter({ representativeId: rep.id, publishedVersionId: two.id,
      taskText: request.text, workspace, skillPacks: published.skillPacks,
      ...(published.skillMatchingRules ? { matchingRules: published.skillMatchingRules } : {}) });
    expect(published.skillMatchingRules).toEqual(candidate.rules);
    expect(await inspect(adapter)).toEqual(before);
    expect(workspace.patches).toEqual((await execution(one.id)).patches);
    expect(await db.representativeVersion.count({ where })).toBe(2);
    expect((await getRepresentativeSetupSnapshot(rep.slug))?.name).toBe("Unsaved name");
    expect((await db.representative.findUniqueOrThrow({ where: { id: sibling.id } })).activeVersionId).toBe(sister.id);
  });

  it("invalidates a changed patch and full review but keeps exactly the other selected result", async () => {
    const { setup, ownerId, target, rep, full, command, where } = await fixture();
    await setup();
    const { install } = await textInstallFixture();
    const { id: installId } = await install(ownerId);
    const bind = (enabled: boolean) => bindAtCurrentRevision({ ownerId, installId, enabled,
      representativeSlug: rep.slug, changedBy: ownerId });
    await bind(true);
    const sheet = (await getDefaultSkills(ownerId)).items.find(i => i.slug === "spreadsheet-analysis")!;
    const release = (id: string) => db.workspaceSkillRelease.findFirstOrThrow({ where: { installId: id, status: "INSTALLED" } });
    const a = await release(installId);
    const b = await release(sheet.installId);
    const draft = (id: string, explicit = true) => loadSkillTrialDraft(rep.slug, ownerId, db, id, { explicit, mode: "try" });
    const network = verdictEndpoint();
    vi.stubGlobal("fetch", network);
    const record = async (skill: typeof a) => {
      const operationId = randomUUID();
      const info = await draft(skill.id);
      const proof = { mode: "try" as const, operationId, candidateText: "Recorded output" };
      const op = { ...target, ...where, releaseId: skill.id, contentDigest: skill.contentDigest ?? "sha256:" + skill.instructionsSha256,
        fingerprint: info.fingerprint, operationId, mode: proof.mode, explicit: true, text: "Sample" };
      expect(await beginSkillTrial(op)).toBeNull();
      const result = await finishSkillTrial({ op, success: true, candidateRun: randomUUID(), evidence: operationId,
        instructionSources: info.instructionSources, candidateText: proof.candidateText, sources: info.patchSources });
      return { ...target, proof, id: result!.id };
    };
    const changed = await record(a);
    const chosen = await record(b);
    const other = await record(b);
    const plan = await preview(full);
    await savePatch({ ...target, installId }, { scope: "owner", releaseId: a.id, expectedRevision: null,
      text: "Keep amounts", operationId: randomUUID() });
    await expect(confirmSkillTrial(changed)).rejects.toThrow("Run and confirm");
    await expect(confirmSkillTrial({ ...other, proof: chosen.proof })).rejects.toThrow("Run and confirm");
    await confirmSkillTrial(chosen);
    await expect(publish(command(plan.previewId))).rejects.toThrow("WORKSPACE_CONFLICT");
    const selected = await db.representativeSkillTrial.findMany({ where: { ...where, confirmedAt: { not: null } } });
    expect(selected.map(s => s.id)).toEqual([chosen.id]);
    expect(selected[0]?.consumedAt).toBeNull();
    expect(await db.representativeVersion.count({ where })).toBe(0);
    const explicit = await draft(b.id);
    const automatic = await draft(b.id, false);
    expect(explicit.fingerprint).not.toBe(automatic.fingerprint);
    const rank = async () => {
      const setup = await getRepresentativeSetupSnapshot(rep.slug);
      const candidates = [...setup!.skillPacks.filter(p => p.source === "clawhub" && p.enabled), ...automatic.builtins];
      return matchClawHubSkillPacks(candidates, "Polish CSV").map(p => p.releaseId);
    };
    expect(await rank()).toEqual([a.id, b.id]);
    await db.representativeSkillPack.updateMany({ where: { ...where, workspaceInstallId: sheet.installId },
      data: { updatedAt: new Date(Date.now() + 1000) } });
    expect((await draft(b.id, false)).fingerprint).toBe(automatic.fingerprint);
    await bind(false);
    expect(await rank()).toEqual([b.id]);
    expect((await draft(b.id, false)).fingerprint).not.toBe(automatic.fingerprint);
    expect((await draft(b.id)).fingerprint).toBe(explicit.fingerprint);
    await confirmSkillTrial(other);
    for (const [input] of network.mock.calls) {
      expect(new URL(input instanceof Request ? input.url : input).pathname).toBe("/api/v1/skills/-/security-verdicts");
    }
  });

  it("allows reviewed releases and live changes while trial storage is unavailable, preserving unrelated results", async () => {
    const { setup, ownerId, rep, where, full, knowledge, command, target, execution, edit } = await fixture();
    await setup();
    const { installId } = (await getDefaultSkills(ownerId)).items.find(i => i.slug === "spreadsheet-analysis")!;
    const release = await db.workspaceSkillRelease.findFirstOrThrow({ where: { installId, status: "INSTALLED" } });
    const releaseId = release.id;
    const draft = await loadSkillTrialDraft(rep.slug, ownerId, db, releaseId);
    const simulate = async (success: boolean) => {
      const operationId = randomUUID();
      const proof = { mode: "try" as const, operationId, candidateText: success ? "Synthetic answer" : "" };
      const op = { ...target, ...where, releaseId, contentDigest: "sha256:" + release.instructionsSha256,
        fingerprint: draft.fingerprint, operationId, mode: proof.mode, explicit: true, text: "Synthetic task" };
      expect(await beginSkillTrial(op)).toBeNull();
      const result = await finishSkillTrial({ op, success, instructionSources: draft.instructionSources,
        evidence: "fixture", candidateText: proof.candidateText, sources: [], candidateRun: randomUUID() });
      return { result, proof };
    };
    expect((await simulate(false)).result).toBeNull();
    const stale = await simulate(true);
    const id = stale.result!.id;
    await edit("[开]\n# Refunds\nSHARED_BEFORE", "owner");
    await edit("[开]\n# Local\nREP_ONLY", "representative", true);
    await expect(confirmSkillTrial({ ...target, id, proof: stale.proof })).rejects.toThrow("Run and confirm");
    const readTrial = () => db.representativeSkillTrial.findUniqueOrThrow({ where: { id } });
    const retained = await readTrial();
    const unavailable = vi.fn(() => { throw Error("Unexpected model call"); });
    vi.stubGlobal("fetch", unavailable);
    const calls = db.$transaction.bind(db);
    const storage = vi.spyOn(db, "$transaction").mockImplementation((operation: unknown,
      options?: Parameters<typeof db.$transaction>[1]) => calls(async tx => {
      if (typeof operation !== "function") throw Error("Expected an interactive transaction");
      return operation(new Proxy(tx, { get(client, key) {
        if (key === "representativeSkillTrial") throw Error("Trial store unavailable");
        return Reflect.get(client, key);
      } }));
    }, options));
    try {
      const reviewed = await preview(full);
      await savePatch({ ...target, installId }, { scope: "owner", releaseId, operationId: randomUUID(),
        text: "PREVIEW_ADDITION", expectedRevision: null });
      await expect(publish(command(reviewed.previewId))).rejects.toThrow("WORKSPACE_CONFLICT");
      const first = await publish(command((await preview(full)).previewId));
      const activate = async (params: object) => {
        const plan = await changeLiveInstructions(target, { action: "preview", ...params });
        if (plan.action !== "preview" || !plan.previewId) throw Error("Expected preview");
        await changeLiveInstructions(target, { action: "confirm", versionId: first.id,
          operationId: randomUUID(), previewId: plan.previewId });
      };
      const shared = await edit("[开]\n# Refunds\nSHARED_AFTER", "owner");
      await activate({ mode: "shared", revisionId: shared.revisionId });
      const latest = await readPatch({ ...target, installId }, { scope: "owner" });
      await savePatch({ ...target, installId }, { scope: "owner", releaseId, operationId: randomUUID(),
        text: "LIVE_ADDITION", expectedRevision: latest.items[0]!.revisionId });
      await activate({ mode: "patch", installId, releaseId, choiceRevision: 0 });
      await db.knowledgePack.update({ where, data: { faq: faq("21 days") } });
      const second = await publish(command((await preview(knowledge)).previewId, "knowledge"));
      const live = await execution(second.id);
      expect(live.prompt).toContain("SHARED_AFTER");
      expect(live.patches[0]?.layers).toMatchObject([{ text: "LIVE_ADDITION" }]);
      expect(second.versionNumber).toBe(2);
      expect(unavailable).not.toHaveBeenCalled();
    } finally {
      storage.mockRestore();
    }
    expect(await readTrial()).toEqual(retained);
    expect(await db.representativeSkillTrial.count({ where })).toBe(1);
  });

  it("keeps a knowledge-only release on live settings, then serializes a parent opt-out against a new message", async () => {
    const { rep, setup, target, full, command, edit, where, execution, ownerId, knowledge } = await fixture();
    await setup();
    const { installId } = (await getDefaultSkills(ownerId)).items.find(i => i.slug === "spreadsheet-analysis")!;
    const { id: releaseId } = await db.workspaceSkillRelease.findFirstOrThrow({ where: { installId, status: "INSTALLED" } });
    await savePatch({ ...target, installId }, { scope: "owner", releaseId, expectedRevision: null,
      text: "STILL_APPLIES", operationId: randomUUID() });
    await edit("[开]\n# Greeting\nOLD_SHARED", "owner");
    await edit("[开]\n# Returns\nLOCAL_REFUND", "representative", true);
    const one = await publish(command((await preview(full)).previewId));
    const original = await execution(one.id);
    const chat = (versionId: string) => newChat({ ownerId, ...where, versionId, slug: rep.slug });
    const older = await chat(one.id);
    const send = async (input: typeof older) => (await acceptInboundConversationMessage({
      ...input, clientMessageId: randomUUID(),
    })).run!;
    const first = await send(older);
    expect(first.workspaceSnapshotId).toBe(original.snapshotId);
    const off = await edit("[开]\n# Returns\nLOCAL_REFUND");
    const trial = () => loadSkillTrialDraft(rep.slug, ownerId, db, releaseId);
    const candidate = await trial();
    expect(candidate.prompt).not.toContain("OLD_SHARED");
    expect(candidate.patch).toContain("STILL_APPLIES");
    await db.knowledgePack.update({ where, data: { faq: faq("15 days") } });
    const review = await preview(knowledge);
    expect(review.text).toContain("OLD_SHARED");
    await edit("Broken and not selected", "owner");
    expect((await trial()).fingerprint).toBe(candidate.fingerprint);
    const two = await publish(command(review.previewId, "knowledge"));
    const published = await execution(two.id);
    expect(published).toMatchObject({ prompt: original.prompt, patches: original.patches });
    const current = await chat(two.id);
    const previewed = await changeLiveInstructions(target, { action: "preview", mode: "personal", revisionId: off.revisionId });
    if (previewed.action !== "preview" || !previewed.previewId) throw Error("Expected opt-out");
    const confirm = { action: "confirm", versionId: two.id, previewId: previewed.previewId, operationId: randomUUID() };
    const [racing] = await Promise.all([send(current), changeLiveInstructions(target, confirm)]);
    const changed = await execution(two.id);
    expect(changed.prompt).toContain("LOCAL_REFUND");
    expect(changed.prompt).not.toContain("OLD_SHARED");
    expect(changed.patches).toEqual(original.patches);
    expect([published.snapshotId, changed.snapshotId]).toContain(racing.workspaceSnapshotId);
    const newMessage = await send(current);
    expect(newMessage.workspaceSnapshotId).toBe(changed.snapshotId);
    const oldMessage = await send(older);
    expect(oldMessage).toMatchObject({ representativeVersionId: one.id, workspaceSnapshotId: original.snapshotId });
    const inspect = (run: typeof first) => readExecution(db, { ...where, ownerId,
      versionId: run.representativeVersionId!, snapshotId: run.workspaceSnapshotId! });
    expect(await inspect(racing)).toEqual(racing.workspaceSnapshotId === changed.snapshotId ? changed : published);
    const select = { ownerId, representativeSlug: rep.slug, versionId: two.id };
    const revert = async (snapshotId: string) => {
      const choice = { ...select, snapshotId };
      const review = await reviewRestore(choice);
      await restore({ ...choice, previewId: review.previewId, activatedBy: ownerId, operationId: randomUUID() });
    };
    await revert(published.snapshotId);
    expect(await execution(two.id)).toEqual(published);
    const restored = await send(current);
    expect(restored.workspaceSnapshotId).toBe(published.snapshotId);
    await revert(changed.snapshotId);
    expect(await execution(two.id)).toEqual(changed);
    expect(await inspect(restored)).toEqual(published);
    expect(await inspect(newMessage)).toEqual(changed);
    expect(await inspect(first)).toEqual(original);
    expect((await reviewRestore(select)).snapshotId).toBe(published.snapshotId);
    await db.outboxEvent.updateMany({ where: { aggregateId: { in: [first, oldMessage, racing, newMessage, restored].map(r => r.id) } },
      data: { availableAt: new Date(Date.now() + 86_400_000) } });
  });

  it("pins a complete instruction and skill revision on each independent message in a single episode", async () => {
    const { rep, full, setup, command, target, ownerId, edit, counts, where } = await fixture();
    await setup();
    const { installId } = (await getDefaultSkills(ownerId)).items.find(i => i.slug === "spreadsheet-analysis")!;
    const { id: releaseId } = await db.workspaceSkillRelease.findFirstOrThrow({ where: { installId, status: "INSTALLED" } });
    const patch = (text: string, expectedRevision: string | null) => savePatch({ ...target, installId },
      { text, scope: "owner", releaseId, expectedRevision, operationId: randomUUID() });
    const firstPatch = await patch("FIRST_PATCH", null);
    await edit("[开]\n# Tone\nPARENT_ONLY", "owner");
    const base = generateAgentsMd({ name: "TASK_NAME", roleSummary: "TASK_ROLE", tone: "TASK_TONE",
      languages: ["TASK_LANG"], handoffMessage: "TASK_HANDOFF" });
    await edit(base + "\n# Tone\nLOCAL_ONLY\n# Legacy\nOLD_ONLY", "representative", true);
    const { id: versionId } = await publish(command((await preview(full)).previewId));
    const scope = { ...where, versionId, ownerId };
    const input = await newChat({ ...scope, slug: rep.slug });
    const first = (await acceptInboundConversationMessage(input)).run!;
    const counters = () => db.representative.findUniqueOrThrow({ where: { id: rep.id }, select: {
      workspaceSequence: true, publicationSequence: true, activeVersionId: true,
    } });
    const basis = await counters();
    const publicSetup = await getRepresentativeRuntimeSetupSnapshot(rep.slug);
    expect(publicSetup?.name).toBe(rep.name);
    const changed = await edit(base.replace("# 基础配置", "# 基础配置 [关]")
      + "\n# Tone {继承: Owner}\nNOW_LOCAL\n# Legacy [关]\nOLD_ONLY", "representative", true);
    await patch("SECOND_PATCH", firstPatch.revisionId);
    const commit = async (candidate: object, sequence: number) => {
      const plan = await changeLiveInstructions(target, { action: "preview", ...candidate });
      if (plan.action !== "preview" || !plan.previewId) throw Error("Expected runtime preview");
      const confirmation = { action: "confirm", operationId: randomUUID(), versionId, previewId: plan.previewId };
      for (const extra of [{ knowledge: [] }, { installId }, { releaseId }, { tools: [] }]) {
        await expect(changeLiveInstructions(target, { ...confirmation, ...extra })).rejects.toThrow("WORKSPACE_INVALID");
      }
      const result = await changeLiveInstructions(target, confirmation);
      expect(await changeLiveInstructions(target, confirmation)).toEqual(result);
      expect(await counters()).toEqual({ ...basis, workspaceSequence: basis.workspaceSequence + sequence });
      expect(await changeLiveInstructions(target, { action: "preview", ...candidate })).toMatchObject({ change: "none" });
    };
    await commit({ mode: "personal", revisionId: changed.revisionId }, 1);
    expect((await currentExecution(db, scope)).patches[0]!.layers[0]?.text).toBe("FIRST_PATCH");
    await commit({ mode: "patch", installId, releaseId, choiceRevision: 0 }, 2);
    const retry = await acceptInboundConversationMessage(input);
    expect(retry).toMatchObject({ replayed: true, run: { id: first.id, workspaceSnapshotId: first.workspaceSnapshotId } });
    const second = (await acceptInboundConversationMessage({ ...input, text: "Next", clientMessageId: randomUUID() })).run!;
    expect(second.episodeId).toEqual(first.episodeId);
    expect(second.workspaceSnapshotId).not.toBe(first.workspaceSnapshotId);
    expect(second.representativeVersionId).toBe(versionId);
    const before = await readExecution(db, { ...scope, snapshotId: first.workspaceSnapshotId! });
    const after = await readExecution(db, { ...scope, snapshotId: second.workspaceSnapshotId! });
    for (const marker of ["TASK_NAME", "TASK_ROLE", "TASK_TONE", "TASK_LANG", "TASK_HANDOFF"]) {
      expect(before.prompt.split(marker)).toHaveLength(2);
      expect(after.prompt).not.toContain(marker);
    }
    expect(await getRepresentativeRuntimeSetupSnapshot(rep.slug)).toEqual(publicSetup);
    expect(before.prompt).toMatch(/LOCAL_ONLY.*OLD_ONLY/s);
    expect(before.prompt).not.toMatch(/PARENT_ONLY|NOW_LOCAL/);
    expect(after.prompt).toMatch(/PARENT_ONLY.*NOW_LOCAL/s);
    expect(after.prompt).not.toMatch(/OLD_ONLY|LOCAL_ONLY|继承|\[关\]|\[开\]/);
    expect(before.patches[0]?.layers).toMatchObject([{ text: "FIRST_PATCH" }]);
    expect(after.patches[0]?.layers).toMatchObject([{ text: "SECOND_PATCH" }]);
    expect(await counts()).toEqual([1, 3, 1, 1, 0]);
    // Keep the separate worker-claim tests independent in this disposable database.
    await db.outboxEvent.updateMany({ where: { aggregateId: { in: [first.id, second.id] } },
      data: { availableAt: new Date(Date.now() + 86_400_000) } });
  });

  it("compares patch sources across releases and binds each review to its exact representative", async () => {
    const { setup, ownerId, target, rep, full, command, counts, execution, where } = await fixture();
    await setup();
    const { install, releaseData, skill } = await textInstallFixture();
    const registry = verdictEndpoint();
    vi.stubGlobal("fetch", registry);
    const { id: installId } = await install(ownerId);
    const old = await db.workspaceSkillRelease.findFirstOrThrow({ where: { installId } });
    const sibling = await createRepresentative({ ownerName: "Store", representativeName: "Sales" },
      { ownerId, operationId: randomUUID() });
    await updateRepresentativeSetup({ representativeSlug: sibling.slug,
      input: { ...sibling, publicMode: true, knowledgePack: { ...sibling.knowledgePack, faq: faq("7 days") } },
      changedBy: ownerId, operationId: randomUUID() });
    for (const representativeSlug of [rep.slug, sibling.slug]) {
      await bindAtCurrentRevision({ ownerId, representativeSlug, installId, enabled: true, changedBy: ownerId });
    }
    const patch = { ...target, installId };
    const save = (slug: string, text: string, releaseId: string, expectedRevision: string | null, expectedChoice: number) =>
      savePatch({ ...patch, slug }, { scope: "representative", releaseId, expectedRevision, expectedChoice, text, operationId: randomUUID() });
    const initial = await save(rep.slug, "Keep dates", old.id, null, 0);
    const plan = await preview(full);
    await expect(publish({ ...command(plan.previewId), representativeSlug: sibling.slug })).rejects.toThrow("WORKSPACE_CONFLICT");
    await save(sibling.slug, "Only sales", old.id, null, 0);
    const first = await publish(command(plan.previewId));
    const edit = await save(rep.slug, "Keep dates and names", old.id, initial.revisionId, 1);
    await expect(preview(full)).rejects.toThrow("WORKSPACE_NO_RELEASE_CHANGE");
    const draft = (await getRepresentativeSetupSnapshot(rep.slug))!;
    await updateRepresentativeSetup({ representativeSlug: rep.slug, changedBy: ownerId, operationId: randomUUID(),
      input: { ...draft, knowledgePack: { ...draft.knowledgePack, faq: faq("10 days") } } });
    const stale = await preview(full);
    const last = await save(rep.slug, "Keep dates and sums", old.id, edit.revisionId, 1);
    await expect(publish(command(stale.previewId))).rejects.toThrow("WORKSPACE_CONFLICT");
    expect(await counts()).toEqual([1, 1, 1, 1, 0]);
    const approved = await preview(full);
    const next = claw("1.1.0");
    // Reproduce the installed state after a trusted upstream upgrade.
    const [, current] = await db.$transaction([
      db.workspaceSkillRelease.update({ where: { id: old.id }, data: { status: "SUPERSEDED" } }),
      db.workspaceSkillRelease.create({ data: { installId, ...releaseData(next) } }),
      db.workspaceSkillInstall.update({ where: { id: installId }, data: { installedVersion: next.version } }),
      db.representativeSkillPack.updateMany({ where: { workspaceInstallId: installId }, data: { installedVersion: next.version } }),
    ]);
    await expect(publish(command(approved.previewId))).rejects.toThrow("WORKSPACE_CONFLICT");
    await expect(save(rep.slug, "Old editor", old.id, last.revisionId, 1)).rejects.toMatchObject({ status: 409 });
    const previous = await execution(first.id);
    const online = { onlineVersionId: first.id };
    const live = await readPatch(patch, { scope: "representative", ...online });
    expect(live).toMatchObject({ releaseId: old.id, useLocal: true, fallback: "Keep dates", items: [] });
    const saveLive = { ...online, scope: "representative", expectedChoice: live.choiceRevision,
      text: "Only live dates", operationId: randomUUID(), releaseId: old.id, expectedRevision: null };
    await expect(savePatch(patch, { ...saveLive, releaseId: current.id })).rejects.toMatchObject({ status: 409 });
    await expect(savePatch({ ...patch, slug: sibling.slug }, saveLive)).rejects.toMatchObject({ status: 409 });
    const saved = await savePatch(patch, saveLive);
    expect(await savePatch(patch, saveLive)).toEqual(saved);
    const shared = await savePatch(patch, { ...online, scope: "owner", text: "Live owner",
      expectedRevision: null, operationId: randomUUID(), releaseId: old.id });
    const affected = await changeSharedInstructions(target, { action: "impact", revisionId: shared.revisionId, installId });
    expect(affected).toMatchObject({ items: [{ status: "ready", slug: rep.slug }] });
    if (affected.action !== "impact" || !affected.batchId) throw new Error("Expected shared preview");
    const apply = { action: "apply", selection: "all", batchId: affected.batchId };
    expect(await changeSharedInstructions(target, apply)).toMatchObject({ items: [{ status: "applied" }] });
    expect(await changeSharedInstructions(target, apply)).toMatchObject({ items: [{ status: "applied" }] });
    expect((await execution(first.id)).patches.find(p => p.installId === installId)?.layers)
      .toMatchObject([{ text: "Live owner" }, { text: "Keep dates" }]);
    const candidate = await readPatch(patch, { scope: "preview", ...online });
    expect(candidate).toMatchObject({ canApply: true, releaseId: old.id,
      segments: [{ text: "Live owner" }, { text: "Only live dates" }] });
    const previewLive = await changeLiveInstructions(target, { ...online, action: "preview", mode: "patch",
      installId, releaseId: old.id, choiceRevision: candidate.choiceRevision });
    if (previewLive.action !== "preview") throw new Error("Expected preview");
    await changeLiveInstructions(target, { action: "confirm", versionId: first.id,
      previewId: previewLive.previewId, operationId: randomUUID() });
    const now = await execution(first.id);
    expect(now.snapshotId).not.toBe(previous.snapshotId);
    expect((await readExecution(db, { ownerId, ...where, versionId: first.id, snapshotId: previous.snapshotId }))
      .patches.find(p => p.installId === installId)?.layers).toMatchObject([{ text: "Keep dates" }]);
    expect(await readPatch(patch, { scope: "representative" })).toMatchObject({ items: [
      { revisionId: last.revisionId, text: "Keep dates and sums" }, { text: "Keep dates and names" }, { text: "Keep dates" },
    ] });
    const optOut = { ...saveLive, expectedChoice: candidate.choiceRevision, expectedRevision: saved.revisionId,
      useOwner: false, operationId: randomUUID() };
    await savePatch(patch, optOut);
    expect((await readPatch(patch, { scope: "preview", ...online })).segments)
      .toEqual([{ scope: "representative", text: "Only live dates" }]);
    await expect(savePatch(patch, { ...optOut, operationId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    expect(await readPatch(patch, { scope: "preview" })).toMatchObject({
      online: { version: skill.version, versionId: first.id }, useOwner: true, choiceRevision: 1,
    });
    const comparison = { version: skill.version, number: 1,
      layers: [{ scope: "owner", text: "Live owner" }, { scope: "representative", text: "Only live dates" }] };
    expect(await readPatch(patch, { scope: "preview" })).toMatchObject({ comparison, canApply: false, version: next.version });
    const upgraded = await preview(full);
    expect(upgraded.skills.find(s => s.slug === skill.slug)).toMatchObject({ version: next.version, comparison,
      additions: [{ scope: "representative", text: "Keep dates and sums" }] });
    const second = await publish(command(upgraded.previewId));
    const pin = async (id: string) => (await execution(id)).patches.find(p => p.installId === installId);
    expect(await pin(first.id)).toMatchObject({ releaseId: old.id, layers: comparison.layers });
    await expect(readPatch(patch, { scope: "preview", ...online })).rejects.toMatchObject({ status: 409 });
    await expect(savePatch(patch, { ...saveLive, operationId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    expect(await pin(second.id)).toMatchObject({ releaseId: current.id, layers: [{ text: "Keep dates and sums" }] });
    await savePatch(patch, { scope: "owner", text: "Keep amounts", operationId: randomUUID(),
      releaseId: current.id, expectedRevision: null });
    const planPatch = await changeLiveInstructions(target, { action: "preview", mode: "patch", installId,
      releaseId: current.id, choiceRevision: 1 });
    if (planPatch.action !== "preview") throw new Error("Expected preview");
    expect(planPatch.text).toMatch(/Keep amounts.*Keep dates and sums/s);
    const restoreTarget = { ownerId, representativeSlug: rep.slug, versionId: first.id, snapshotId: now.snapshotId };
    const review = await reviewRestore(restoreTarget);
    await restore({ ...restoreTarget, activatedBy: ownerId, previewId: review.previewId, operationId: randomUUID() });
    expect((await execution(first.id)).patches.find(p => p.installId === installId)?.layers).toMatchObject(comparison.layers);
    expect((await readPatch(patch, { scope: "preview" })).comparison?.number).toBe(1);
    expect(await db.workspaceSkillRelease.findUnique({ where: { id: current.id } })).toMatchObject({
      instructions: current.instructions, contentDigest: current.contentDigest, provenanceDigest: current.provenanceDigest,
    });
    expect(registry).toHaveBeenCalled();
    for (const [input] of registry.mock.calls) {
      expect(new URL(input instanceof Request ? input.url : input).pathname).toBe("/api/v1/skills/-/security-verdicts");
    }
    expect(await db.representativeSkillTrial.count({ where })).toBe(0);
  });

  it("keeps a per-representative opt-out over toggles and checks a resumed skill against its last adopted patch", async () => {
    const { setup, ownerId, target, rep, where, full, command, counts, execution } = await fixture();
    await setup();
    const defaults = await getDefaultSkills(ownerId);
    const sheet = defaults.items.find(item => item.slug === "spreadsheet-analysis")!;
    const { installId } = sheet;
    const other = await createRepresentative({ ownerName: "Store", representativeName: "Sales" }, { ownerId, operationId: randomUUID() });
    const sibling = { ownerId, slug: other.slug, installId };
    await updateRepresentativeSetup({ representativeSlug: other.slug, input: other, changedBy: ownerId, operationId: randomUUID() });
    const release = await db.workspaceSkillRelease.findFirstOrThrow({ where: { installId, status: "INSTALLED" } });
    const patch = { ...target, installId };
    const bind = (enabled: boolean) => bindAtCurrentRevision({ ownerId, installId, enabled,
      representativeSlug: rep.slug, changedBy: ownerId });
    const ownerPatch = (text: string, expectedRevision: string | null) => savePatch(sibling,
      { text, scope: "owner", releaseId: release.id, expectedRevision, operationId: randomUUID() });
    const choice = (enabled: boolean, expectedRevision: number) => setPatchChoice(target,
      { installId, expectedRevision, enabled, operationId: randomUUID() });
    const former = await ownerPatch("Keep amounts", null);
    await choice(false, 0);
    const local = await savePatch(patch, { text: "No greeting", scope: "representative", releaseId: release.id,
      expectedChoice: 1, expectedRevision: null, operationId: randomUUID() });
    const publishFull = async () => publish(command((await preview(full)).previewId));
    const first = await publishFull();
    const original = await execution(first.id);
    expect(original.patches[0]).toMatchObject({ useOwner: false, useLocal: true, layers: [{ text: "No greeting" }] });
    const counters = () => db.representative.findUniqueOrThrow({ where: { id: rep.id },
      select: { workspaceSequence: true, publicationSequence: true } });
    const before = await counters();
    await bind(false);
    await bind(true);
    await bind(true);
    await expect(preview(full)).rejects.toThrow("WORKSPACE_NO_RELEASE_CHANGE");
    expect(await counters()).toEqual(before);
    expect(await counts()).toEqual([1, 1, 1, 1, 0]);
    await bind(false);
    const disabled = await publishFull();
    expect((await execution(disabled.id)).patches).toEqual([]);
    await bind(true);
    await bind(true);
    const selected = await preview(full);
    expect(selected.skills.find(s => s.slug === sheet.slug)?.additions).toEqual([{ scope: "representative", text: "No greeting" }]);
    const unselected = await ownerPatch("Keep amounts and currency", former.revisionId);
    const resumed = await publish(command(selected.previewId));
    expect((await execution(resumed.id)).patches).toEqual(original.patches);
    expect((await readSkillSetup(sibling)).items.find(i => i.installId === installId)?.useOwner).toBe(true);
    await choice(true, 2);
    const live = await changeLiveInstructions(target, { action: "preview", mode: "patch",
      releaseId: release.id, installId, choiceRevision: 3 });
    if (live.action !== "preview") throw Error("Expected preview");
    await changeLiveInstructions(target, { action: "confirm", versionId: resumed.id,
      previewId: live.previewId, operationId: randomUUID() });
    await bind(false);
    const paused = await publishFull();
    const changed = await ownerPatch("Keep amounts and dates", unselected.revisionId);
    await bind(true);
    const current = await readPatch(patch, { scope: "preview" });
    expect(current.comparison?.layers[0]?.text).toBe("Keep amounts and currency");
    expect(current.segments[0]?.text).toBe("Keep amounts and dates");
    const plan = await preview(full);
    const item = plan.skills.find(s => s.slug === sheet.slug)!;
    expect(item.comparison?.layers).toEqual(current.comparison?.layers);
    expect(item.additions).toEqual(current.segments);
    await ownerPatch("Keep amounts, dates and units", changed.revisionId);
    await expect(publish(command(plan.previewId))).rejects.toThrow("WORKSPACE_CONFLICT");
    expect((await db.representative.findUniqueOrThrow({ where: { id: rep.id } })).activeVersionId).toBe(paused.id);
    const final = await publishFull();
    expect((await execution(final.id)).patches[0]?.layers[0]?.text).toBe("Keep amounts, dates and units");
    expect((await execution(first.id)).patches).toEqual(original.patches);
    expect((await readPatch(patch, { scope: "representative" })).items[0]?.revisionId).toBe(local.revisionId);
    expect(await db.workspaceSkillRelease.findUnique({ where: { id: release.id } })).toEqual(release);
    expect(await getDefaultSkills(ownerId)).toEqual(defaults);
    expect(await db.representativeSkillTrial.count({ where })).toBe(0);
  }, 30_000);
});
