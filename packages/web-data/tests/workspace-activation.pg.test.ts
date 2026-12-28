import { listRepresentativeRevisions } from "../src/workspace/restore";
import { acceptInboundConversationMessage, claimNextGenerationWorkItem, editConversationMessage } from "../src/conversation-platform";
import { getRepresentativeRuntimeAuthoritySnapshot, getRepresentativeRuntimeSetupSnapshot, getPublicRepresentativeRuntime } from "../src/representative-setup";
import { buildRepresentativeKnowledgeDocuments } from "@delegate/openviking";
import { readPublishedKnowledgeByProjectionInTransaction, readPublishedKnowledgePassagesInTransaction } from "../src/openviking";
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import { checkAgentsMd, generateAgentsMd, updateAgentsForm } from "../src/workspace/agents";
import { changeSharedInstructions } from "../src/workspace/impact";
import { changeLiveInstructions } from "../src/workspace/live";
import { readWorkspaceDraft, saveWorkspaceDraft } from "../src/workspace/editor";
import { createPublishedInstructions, previewInstructions, confirmInstructions } from "../src/workspace/activation";
import { backfillWorkspaceBatch, currentExecution, readExecution } from "../src/workspace/history";

import { type Target, duringOwnerSave, edit, setup, newChat, shared, latest } from "./workspace-activation-fixture";

const state = (t: Target) => prisma.workspaceVersion.findUniqueOrThrow({ where: { versionId: t.versionId } });
const counters = (t: Target) => prisma.representative.findUniqueOrThrow({ where: { id: t.representativeId },
  select: { workspaceSequence: true, publicationSequence: true } });
const preview = (t: Target, mode: "personal" | "shared" = "personal", owner?: "latest" | "confirmed") =>
  prisma.$transaction(tx => previewInstructions(tx, t, mode === "shared" ? { mode } : { mode, ...(owner ? { owner } : {}) }));
const apply = (t: Target, previewId: string, operationId = randomUUID()) =>
  prisma.$transaction(tx => confirmInstructions(tx, t, { operationId, previewId }));

describe.runIf(process.env.DELEGATE_WORKSPACE_PG_TEST === "1")("workspace activation in a publication transaction", () => {
  it("keeps an already indexed profile outside the model while retaining authorized FAQ passages", async () => {
    const owner = await prisma.owner.create({ data: { displayName: "Test Owner" } });
    const identity = { displayName: "CARD_NAME", roleSummary: "CARD_ROLE", tone: "CARD_TONE", languages: ["CARD_LANG"] };
    const rep = await prisma.representative.create({ data: {
      ownerId: owner.id, slug: randomUUID(), ...identity, handoffPrompt: "CARD_HANDOFF", freeScope: [],
      paywalledIntents: [], allowedSkills: [], actionGate: {}, lifecycleState: "CONFIGURING",
      openvikingEnabled: true, openvikingAutoRecall: true,
    } });
    const knowledge = { identitySummary: "CARD_BIO", faq: [{ title: "Return window", summary: "Returns within 14 days" }],
      materials: [], policies: [] };
    const settings = { groupActivation: "mention", publicMode: true, humanInLoop: true };
    const conversation = { freeReplyLimit: 3, handoffWindowHours: 24, handoffPrompt: rep.handoffPrompt };
    const version = await prisma.representativeVersion.create({ data: { representativeId: rep.id, versionNumber: 1,
      status: "PUBLISHED", snapshot: { identity, knowledge, conversation, ...settings, governance: { allowedSkills: [] } } } });
    const t = { ownerId: owner.id, representativeId: rep.id, versionId: version.id, slug: rep.slug };
    await edit(t, "owner", "[开]\n# 基础配置\n```yaml\n名称: TASK_NAME\n职责: UNUSED_OWNER_ROLE\n```");
    const local = "[开]\n# 基础配置\n```yaml\n名称: {继承: Owner}\n职责: TASK_ROLE\n语气: TASK_TONE\n回复语言: [en]\n转人工用语: TASK_HANDOFF\n```";
    await edit(t, "representative", local);
    await prisma.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id, lifecycleState: "PUBLISHED" } });
    const docs = buildRepresentativeKnowledgeDocuments({ ...identity, ...settings, ...conversation, slug: rep.slug,
      name: rep.displayName, tagline: rep.roleSummary, representativeVersionId: version.id, knowledgePack: knowledge, skills: [] });
    const ids: string[] = [];
    for (const doc of docs.filter(d => ["identity", "faq"].includes(d.category))) {
      const source = { representativeId: rep.id, publishedVersionId: version.id, sourceKind: "REPRESENTATIVE_VERSION_RESOURCE" as const,
        resourceKey: doc.category === "faq" ? "faq/index.md" : "identity/profile.md",
        contentHash: createHash("sha256").update(doc.content).digest("hex") };
      await prisma.representativeVersionResource.create({ data: { ...source, safeText: doc.content,
        citationTitle: doc.category === "identity" ? "CARD_NAME" : "RETURNS" } });
      ids.push((await prisma.publicKnowledgeProjectionItem.create({ data: { ...source, projectedAt: new Date(), remoteUri: doc.uri } })).id);
    }
    const read = () => prisma.$transaction(tx => readPublishedKnowledgeByProjectionInTransaction(tx, rep.id, version.id, ids));
    expect(await read()).toHaveLength(2);
    await prisma.$transaction(tx => createPublishedInstructions(tx, t));
    for (const selected of [undefined, version.id]) {
      const authority = await getRepresentativeRuntimeAuthoritySnapshot(rep.slug, selected);
      expect(authority?.knowledgeResources.map(row => row.title)).toEqual(["RETURNS"]);
    }
    const active = await currentExecution(prisma, t);
    expect(active.prompt).toContain("TASK_NAME");
    expect(active.prompt).not.toMatch(/CARD_|UNUSED_OWNER_ROLE|继承/);
    expect((await readWorkspaceDraft(t)).representative.text).toBe(local);
    expect((await prisma.representative.findUniqueOrThrow({ where: { id: rep.id } })).displayName).toBe("CARD_NAME");
    for (const result of [await read(), await prisma.$transaction(tx =>
      readPublishedKnowledgePassagesInTransaction(tx, rep.id, version.id, ids, "Returns", { allowShortDocument: true }))]) {
      expect(result).toEqual([expect.objectContaining({ projectionId: ids[1], text: expect.stringContaining("14 days") })]);
      expect(JSON.stringify(result)).not.toMatch(/CARD_|TASK_/);
    }
    await edit(t, "owner", "[开]\n# 基础配置\n```yaml\n名称: CHANGED\n```");
    expect((await currentExecution(prisma, t)).prompt).toBe(active.prompt);
    expect(await prisma.representativeVersionResource.count({ where: { publishedVersionId: version.id } })).toBe(2);
  });

  it("pins resolved languages, never restores the profile list after disabling or breaking the base", async () => {
    const local = generateAgentsMd({ name: "Task", roleSummary: "Support", tone: "Formal",
      languages: { 继承: "最近上级" }, handoffMessage: "Wait" });
    const t = await setup(local, true, "[开]\n# 基础配置\n```yaml\n回复语言: [zh-CN, fr, ja]\n```");
    const original = await currentExecution(prisma, t);
    expect(original.prompt).toMatch(/简体中文/);
    expect(original.prompt).not.toContain("最近上级");
    expect(original.segments.map(s => s.text).join("")).toContain('回复语言: ["zh-CN","fr","ja"]');
    const updated = updateAgentsForm(local, { languages: ["ja"] });
    await edit(t, "representative", updated);
    expect((await currentExecution(prisma, t)).prompt).toBe(original.prompt);
    const activate = async () => {
      await apply(t, (await preview(t)).previewId!);
      return currentExecution(prisma, t);
    };
    const japanese = await activate();
    expect(japanese.prompt).toContain("ja");
    expect(japanese.prompt).not.toMatch(/zh-CN|简体中文|"en"/);
    await edit(t, "representative", updated.replace("# 基础配置", "# 基础配置 [关]") + "\n# Rules\nKeep amounts");
    const excluded = await activate();
    expect(excluded.prompt).toContain("Keep amounts");
    expect(excluded.prompt).not.toMatch(/回复语言|简体中文|ja|zh-CN|跟随访客/);
    await edit(t, "representative", "[开]\n# 基础配置\nHANDWRITTEN");
    const raw = await activate();
    expect(raw.prompt).toContain("HANDWRITTEN");
    expect(raw.prompt).not.toMatch(/回复语言|简体中文|ja|zh-CN|跟随访客/);
    await edit(t, "representative", local);
    expect((await activate()).prompt).toBe(original.prompt);
    expect((await readExecution(prisma, { ...t, snapshotId: japanese.snapshotId })).prompt).toBe(japanese.prompt);
    expect((await prisma.representative.findUniqueOrThrow({ where: { id: t.representativeId } })).languages).toEqual(["en"]);
  });

  it("retains an explicit declaration without changing execution, then blocks a broken reference", async () => {
    const t = await setup("[开]");
    const before = await state(t);
    const count = await counters(t);
    await edit(t, "representative", "[开]\n# Refund {继承: Owner}");
    expect(await state(t)).toEqual(before);
    const planned = await preview(t);
    expect(planned.change).toBe("basis");
    const key = randomUUID();
    const receipt = await apply(t, planned.previewId!, key);
    const now = await state(t);
    expect(now).toMatchObject({ publishedId: before.publishedId, currentId: before.currentId, confirmation: 1 });
    expect(now.basisId).not.toBe(before.basisId);
    expect(await counters(t)).toEqual(count);
    const broken = await edit(t, "owner", "[开]\n# Shipping\n3 days");
    expect(await changeSharedInstructions(t, { action: "impact", revisionId: broken.revisionId }))
      .toMatchObject({ batchId: null, items: [{ slug: t.slug, status: "blocked" }] });
    expect((await preview(t, "shared")).change).toBe("blocked");
    expect(await apply(t, planned.previewId!, key)).toEqual(receipt);
    await expect(apply(t, planned.previewId!)).rejects.toThrow();
    expect(await prisma.workspaceSnapshot.count({ where: { versionId: t.versionId } })).toBe(1);
    const audit = await prisma.workspaceReceipt.findUniqueOrThrow({ where: { ownerId_operationId: { ownerId: t.ownerId, operationId: key } } });
    expect(JSON.stringify(audit)).not.toMatch(/Refund|Shipping|继承/);
  });

  it("defaults to the confirmed whole parent, isolates an unselected edit and fixes the next message", async () => {
    const t = await setup("[开]\n# Refund\nLocal");
    const first = await currentExecution(prisma, t);
    const count = await counters(t);
    await edit(t, "owner", latest);
    await edit(t, "representative", "[开]");
    const keep = await preview(t);
    const change = await preview(t, "personal", "latest");
    expect(keep.text).toMatch(/7 days[\s\S]*3 days/);
    expect(change.text).toMatch(/14 days[\s\S]*5 days/);
    await edit(t, "owner", latest.replace("5 days", "6 days"));
    await expect(apply(t, change.previewId!)).rejects.toThrow();
    const applied = await apply(t, keep.previewId!);
    const second = await currentExecution(prisma, t);
    expect(second.snapshotId).toBe(applied.snapshotId);
    expect(second.snapshotId).not.toBe(first.snapshotId);
    expect((await readExecution(prisma, { ...t, snapshotId: first.snapshotId })).prompt).toContain("Local");
    expect(second.prompt).toContain("7 days");
    expect(second.prompt).not.toMatch(/Local|14 days|6 days/);
    expect((await state(t)).publishedId).toBe(first.snapshotId);
    expect(await counters(t)).toEqual({ ...count, workspaceSequence: count.workspaceSequence + 1 });
    expect(await prisma.representativeVersion.count({ where: { representativeId: t.representativeId } })).toBe(1);
    await edit(t, "representative", "[开]\n# Secret\nDRAFT");
    const update = await preview(t, "shared");
    expect(update.text).not.toContain("DRAFT");
    await apply(t, update.previewId!);
    const third = await currentExecution(prisma, t);
    expect(third.prompt).toMatch(/14 days.*6 days/);
    expect(third.prompt).not.toContain("DRAFT");
    expect((await readExecution(prisma, { ...t, snapshotId: second.snapshotId })).prompt).toBe(second.prompt);
  });

  it("keeps a preview valid across a hidden edit without adopting the newer unreviewed draft", async () => {
    const body = "[开]\n# Tone\nPlain\n# Hidden [关]\nA";
    const t = await setup(body);
    const count = await counters(t);
    await edit(t, "representative", body.replace("A", "B"));
    expect((await preview(t)).change).toBe("none");
    const updated = body.replace("Plain", "Friendly");
    const reviewed = await edit(t, "representative", updated);
    const p = await preview(t);
    const hidden = await edit(t, "representative", updated.replace("A", "C"));
    const result = await apply(t, p.previewId!);
    const basis = await prisma.workspaceRevision.findUniqueOrThrow({ where: { id: result.basisId } });
    expect(basis.content).toMatchObject({ local: reviewed.revisionId });
    expect((await readWorkspaceDraft(t)).representative.revisionId).toBe(hidden.revisionId);
    expect(await counters(t)).toEqual({ ...count, workspaceSequence: count.workspaceSequence + 1 });
    expect((await preview(t)).change).toBe("none");
    await edit(t, "representative", "[开]\n# Tone\nRefund");
    const personal = await preview(t);
    await edit(t, "representative", "[开]\n# Tone\nAnother");
    await expect(apply(t, personal.previewId!)).rejects.toThrow();
    expect((await currentExecution(prisma, t)).prompt).toContain("Friendly");
  });

  it("never advances a covered parent or accepts a preview targeting a different mode", async () => {
    const t = await setup("[开]\n# Refund\nLocal");
    await edit(t, "owner", shared.replace("7 days", "14 days"));
    expect((await preview(t, "shared")).change).toBe("none");
    expect((await preview(t, "personal", "latest")).change).toBe("none");
    await edit(t, "representative", "[开]");
    const keep = await preview(t);
    expect(keep.text).toContain("7 days");
    await expect(prisma.$transaction(tx => confirmInstructions(tx, t, {
      previewId: keep.previewId, operationId: randomUUID(), owner: "latest",
    }))).rejects.toThrow();
    expect((await state(t)).confirmation).toBe(0);
    await expect(apply(t, randomUUID())).rejects.toThrow();
    await apply(t, keep.previewId!);
    expect((await currentExecution(prisma, t)).prompt).toContain("7 days");
  });

  it("invalidates an earlier preview after a declaration is confirmed and then removed with no runtime change", async () => {
    const t = await setup("[开]");
    const count = await counters(t);
    const first = await state(t);
    await edit(t, "owner", "[开]\n# Shipping\n3 days");
    const remove = await preview(t, "shared");
    expect(remove.change).toBe("runtime");
    await edit(t, "representative", "[开]\n# Refund {继承: Owner}");
    await apply(t, (await preview(t)).previewId!);
    expect((await preview(t, "shared")).change).toBe("blocked");
    await edit(t, "representative", "[开]");
    await apply(t, (await preview(t)).previewId!);
    expect(await state(t)).toMatchObject({ confirmation: 2, currentId: first.currentId });
    expect(await counters(t)).toEqual(count);
    await expect(apply(t, remove.previewId!)).rejects.toThrow();
    const fresh = await preview(t, "shared");
    expect(fresh.change).toBe("runtime");
    await apply(t, fresh.previewId!);
    expect((await currentExecution(prisma, t)).prompt).not.toContain("Refund");
  });

  it("adopts the entire selected parent and rechecks management rights on preview, commit and replay", async () => {
    const t = await setup("[开]\n# Refund\nLocal");
    const organization = await prisma.organization.create({ data: { displayName: "Test", slug: randomUUID() } });
    await prisma.owner.update({ where: { id: t.ownerId }, data: { organizationId: organization.id } });
    const member = await prisma.organizationMember.create({ data: { ownerId: t.ownerId, organizationId: organization.id,
      displayName: "Member", canManagePolicies: true } });
    const access = (canManagePolicies: boolean) =>
      prisma.organizationMember.update({ where: { id: member.id }, data: { canManagePolicies } });
    await edit(t, "owner", latest);
    await edit(t, "representative", "[开]");
    const initial = await state(t);
    const p = await preview(t, "personal", "latest");
    const key = randomUUID();
    await access(false);
    await expect(preview(t)).rejects.toMatchObject({ statusCode: 403 });
    await expect(apply(t, p.previewId!, key)).rejects.toMatchObject({ statusCode: 403 });
    expect(await state(t)).toEqual(initial);
    await access(true);
    const next = await preview(t, "personal", "latest");
    await apply(t, next.previewId!, key);
    const execution = await currentExecution(prisma, t);
    expect(execution.prompt).toMatch(/14 days.*5 days/);
    expect(execution.prompt).not.toMatch(/7 days|3 days|Local/);
    await access(false);
    await expect(apply(t, next.previewId!, key)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("claims a queued run using its own instructions after two same-version changes", async () => {
    const t = await setup("[开]\n# Tone\nEarliest");
    const first = await currentExecution(prisma, t);
    const inbound = await newChat(t);
    const { conversationId } = inbound;
    const start = await acceptInboundConversationMessage({ ...inbound, clientMessageId: randomUUID(), queueGeneration: false });
    const episodeId = start.message.episodeId!;
    const episode = await prisma.conversationEpisode.findUniqueOrThrow({ where: { id: episodeId } });
    expect(episode.workspaceSnapshotId).toBe(first.snapshotId);
    await edit(t, "owner", "[开]\n# Tone\nTop\n## Style\nSecond\n### Details\nThird");
    await edit(t, "representative", "[开]\n# Tone {继承: Owner}\nMiddle\n## Style {继承: 最近上级}\n### Details {继承: Owner} [开]\nExtra");
    await apply(t, (await preview(t, "personal", "latest")).previewId!);
    const queued = (await acceptInboundConversationMessage(inbound)).run!;
    expect(queued.episodeId).toBe(episodeId);
    expect(queued.workspaceSnapshotId).toBe((await currentExecution(prisma, t)).snapshotId);
    const event = await prisma.outboxEvent.findUniqueOrThrow({ where: { idempotencyKey: "generation.requested:" + queued.id } });
    expect(event.eventType).toBe("generation.workspace.requested");
    expect(event.payload).toMatchObject({ workspaceSnapshotId: queued.workspaceSnapshotId, messageId: queued.inputMessageId });
    expect(JSON.stringify(event.payload)).not.toContain("Middle");
    expect(await prisma.outboxEvent.count({ where: { aggregateId: queued.id, eventType: "generation.requested" } })).toBe(0);
    await expect(prisma.outboxEvent.update({ where: { id: event.id },
      data: { idempotencyKey: "generation.requested:" + randomUUID() } })).rejects.toThrow();
    await expect(prisma.outboxEvent.update({ where: { id: event.id },
      data: { payload: { workspaceSnapshotId: first.snapshotId } } })).rejects.toThrow();
    await expect(prisma.generationRun.create({ data: { conversationId, episodeId, representativeVersionId: t.versionId,
      inputMessageId: queued.inputMessageId, idempotencyKey: randomUUID(), status: "QUEUED" } })).rejects.toThrow();
    await edit(t, "representative", "[开]\n# Tone\nLatest");
    await apply(t, (await preview(t)).previewId!);
    const replay = await acceptInboundConversationMessage(inbound);
    expect(replay).toMatchObject({ replayed: true, run: { id: queued.id, workspaceSnapshotId: queued.workspaceSnapshotId } });
    await prisma.representative.update({ where: { id: t.representativeId }, data: {
      displayName: "DRAFT_NAME", roleSummary: "DRAFT_ROLE", publicMode: true, freeReplyLimit: 0, humanInLoop: false,
      knowledgePack: { create: { identitySummary: "DRAFT_SUMMARY", faq: [{ title: "DRAFT_FAQ", summary: "Do not send" }],
        materials: [], policies: [] } },
    } });
    const channel = await prisma.representativeChannelBinding.findUniqueOrThrow({
      where: { representativeId_kind: { representativeId: t.representativeId, kind: "WEB" } },
    });
    const publicView = () => getPublicRepresentativeRuntime(t.slug, { includePublishedFaq: true });
    expect(await publicView()).toMatchObject({ status: "available", setup: { name: "Shop" }, publishedFaq: [] });
    await prisma.representativeChannelBinding.update({ where: { id: channel.id }, data: { desiredState: "PAUSED" } });
    expect((await publicView()).status).toBe("paused");
    await prisma.representativeChannelBinding.update({ where: { id: channel.id }, data: { desiredState: "ACTIVE" } });
    const setupAfterEdit = await getRepresentativeRuntimeSetupSnapshot(t.slug, t.versionId);
    expect(setupAfterEdit).toMatchObject({ name: "Shop", tagline: "Support", humanInLoop: false, contract: { freeReplyLimit: 0 },
      knowledgePack: { identitySummary: "", faq: [] } });
    expect(JSON.stringify(setupAfterEdit)).not.toContain("DRAFT_");
    const claimed = await claimNextGenerationWorkItem();
    expect(claimed).toMatchObject({ runId: queued.id, representativeName: "Shop", workspaceExecution: {
      snapshotId: queued.workspaceSnapshotId, prompt: expect.stringContaining("Middle"),
    } });
    const where = { id: queued.id };
    const before = await prisma.generationRun.findUniqueOrThrow({ where });
    expect(before.status).toBe("PROCESSING");
    const claimedEvent = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: before.id } });
    await expect(editConversationMessage({ ...inbound, messageId: queued.inputMessageId, text: "Late", editedBy: "user" }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(await prisma.generationRun.findMany({ where: { inputMessageId: queued.inputMessageId } })).toEqual([before]);
    expect(await prisma.outboxEvent.findUnique({ where: { id: claimedEvent.id } })).toEqual(claimedEvent);
    expect((await prisma.message.findUniqueOrThrow({ where: { id: queued.inputMessageId } })).text).toBe(inbound.text);
    const sent = claimed!.workspaceExecution!.prompt;
    expect(sent).not.toMatch(/Earliest|Latest|继承:|\[开\]/);
    for (const token of ["# Tone", "## Style", "### Details", "Top", "Middle", "Second", "Third", "Extra"]) {
      expect(sent.split(token)).toHaveLength(2);
    }
    const oldCount = await prisma.message.count({ where: { conversationId } });
    await expect(acceptInboundConversationMessage({ ...inbound, clientMessageId: randomUUID(),
      text: "$@author/polish~" + "0".repeat(64) + " rewrite",
    })).rejects.toMatchObject({ statusCode: 409, message: "skill_selection_unavailable" });
    expect(await prisma.message.count({ where: { conversationId } })).toBe(oldCount);
    const next = await acceptInboundConversationMessage({ ...inbound, clientMessageId: randomUUID(), text: "Next" });
    expect(next.run!.episodeId).toBe(episodeId);
    expect(next.run!.workspaceSnapshotId).toBe((await currentExecution(prisma, t)).snapshotId);
    const history = await listRepresentativeRevisions({ ownerId: t.ownerId, representativeSlug: t.slug, versionId: t.versionId });
    expect(history.find(r => r.id === queued.workspaceSnapshotId)).toMatchObject({ runs: 1, source: "personal", current: false });
    expect(history.find(r => r.id === next.run!.workspaceSnapshotId)).toMatchObject({ runs: 1, current: true });
    expect(JSON.stringify(history)).not.toMatch(/Middle|Latest|Earliest/);
    expect((await prisma.conversationEpisode.findUniqueOrThrow({ where: { id: episodeId } })).workspaceSnapshotId).toBe(first.snapshotId);
    expect((await currentExecution(prisma, t)).prompt).toContain("Latest");
    expect((await readExecution(prisma, { ...t, snapshotId: first.snapshotId })).prompt).toContain("Earliest");
  });

  it("only replaces failed work with no evidence of a prior dispatch", async () => {
    const t = await setup("[开]");
    const inbound = await newChat(t);
    const { message, run } = await acceptInboundConversationMessage(inbound);
    const revise = () => editConversationMessage({ ...inbound, messageId: message.id, text: "Revised", editedBy: "user" });
    const where = { id: run!.id };
    await prisma.generationRun.update({ where, data: { status: "FAILED", attemptCount: 1 } });
    await expect(revise()).rejects.toMatchObject({ statusCode: 409 });
    await prisma.generationRun.update({ where, data: { attemptCount: 0 } });
    expect((await revise()).action).toBe("cancel_and_requeue");
    expect(await prisma.generationRun.findMany({ where: { inputMessageId: message.id, status: "QUEUED" } }))
      .toMatchObject([{ workspaceSnapshotId: run!.workspaceSnapshotId }]);
  });

  it("keeps the queued revision on edit and holds new messages during human control", async () => {
    const t = await setup("[开]\n# Tone\nFirst");
    const inbound = await newChat(t);
    const { conversationId, representativeSlug } = inbound;
    const { message, run } = await acceptInboundConversationMessage(inbound);
    await edit(t, "representative", "[开]\n# Tone\nSecond");
    const changed = await apply(t, (await preview(t)).previewId!);
    expect(changed.snapshotId).not.toBe(run!.workspaceSnapshotId);
    await editConversationMessage({ conversationId, representativeSlug, messageId: message.id, text: "Revised", editedBy: "user" });
    const replacement = await prisma.generationRun.findFirstOrThrow({
      where: { inputMessageId: message.id, id: { not: run!.id } },
    });
    expect(replacement.workspaceSnapshotId).toBe(run!.workspaceSnapshotId);
    const event = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: replacement.id } });
    expect(event.payload).toMatchObject({ workspaceSnapshotId: run!.workspaceSnapshotId, messageId: message.id });
    await prisma.conversationEpisode.update({ where: { id: message.episodeId! }, data: { status: "HUMAN_ACTIVE" } });
    const held = await acceptInboundConversationMessage({ ...inbound, clientMessageId: randomUUID() });
    expect(held).toMatchObject({ heldForOperator: true, run: null });
    expect(held.message.episodeId).toBe(message.episodeId);
  });

  it("reopens on the prior formal version, advances on waiting and starts a fresh phase after resolution", async () => {
    const t = await setup("[开]\n# Tone\nFirst");
    const inbound = await newChat(t);
    const send = () => acceptInboundConversationMessage({ ...inbound, clientMessageId: randomUUID() });
    const original = (await send()).run!;
    await edit(t, "representative", "[开]\n# Tone\nSecond");
    const changed = await apply(t, (await preview(t)).previewId!);
    const version = await prisma.representativeVersion.create({ data: {
      representativeId: t.representativeId, versionNumber: 6, snapshot: { skills: [] }, status: "PUBLISHED",
    } });
    const next = { ...t, versionId: version.id };
    await prisma.$transaction(async tx => {
      await tx.representative.update({ where: { id: t.representativeId }, data: { activeVersionId: version.id } });
      await createPublishedInstructions(tx, next);
    });
    const latest = await currentExecution(prisma, next);
    await prisma.conversationEpisode.update({ where: { id: original.episodeId! }, data: { status: "ARCHIVED" } });
    expect((await send()).run).toMatchObject({ episodeId: original.episodeId, representativeVersionId: t.versionId,
      workspaceSnapshotId: changed.snapshotId });
    await prisma.conversationEpisode.update({ where: { id: original.episodeId! }, data: { status: "WAITING_USER" } });
    const advanced = (await send()).run!;
    expect(advanced.episodeId).not.toBe(original.episodeId);
    expect(advanced).toMatchObject({ representativeVersionId: version.id, workspaceSnapshotId: latest.snapshotId });
    await prisma.conversationEpisode.update({ where: { id: advanced.episodeId! }, data: { status: "RESOLVED" } });
    const fresh = (await send()).run!;
    expect(fresh.episodeId).not.toBe(advanced.episodeId);
    expect(fresh.workspaceSnapshotId).toBe(latest.snapshotId);
  });

  it("updates a backfilled version in place, preserves old retries and restores its original role", async () => {
    const t = await setup("[开]\n# Ignore\nDRAFT_ONLY");
    const version = await prisma.representativeVersion.create({ data: {
      representativeId: t.representativeId, versionNumber: 6, status: "PUBLISHED",
      snapshot: { identity: { displayName: "ORIGINAL" }, skills: [], knowledgeAssets: [], publicMode: true },
    } });
    const target = { ...t, versionId: version.id };
    await prisma.representative.update({ where: { id: t.representativeId }, data: { activeVersionId: version.id } });
    const inbound = await newChat(target);
    const old = (await acceptInboundConversationMessage(inbound)).run!;
    expect(old.workspaceSnapshotId).toBeNull();
    await backfillWorkspaceBatch(prisma, { ownerId: t.ownerId, limit: 10 });
    const baseline = await state(target);
    expect((await readWorkspaceDraft(target)).live).toBe(true);
    const saved = await edit(target, "representative", "[开]\n# Task\nNEW_RULE", false);
    const p = await changeLiveInstructions(target, { action: "preview", mode: "personal", revisionId: saved.revisionId });
    if (p.action !== "preview") throw Error("Expected preview");
    expect(p.currentText).not.toMatch(/DRAFT_ONLY|NEW_RULE/);
    const receipt = await changeLiveInstructions(target, { action: "confirm", previewId: p.previewId,
      versionId: version.id, operationId: randomUUID() });
    if (receipt.action !== "confirmed") throw Error("Expected confirmation");
    const next = (await acceptInboundConversationMessage({ ...inbound, clientMessageId: randomUUID() })).run!;
    expect(next).toMatchObject({ episodeId: old.episodeId, representativeVersionId: version.id, workspaceSnapshotId: receipt.snapshotId });
    expect((await currentExecution(prisma, target)).prompt).toContain("NEW_RULE");
    expect(await prisma.generationRun.findUnique({ where: { id: old.id } })).toMatchObject({ workspaceSnapshotId: null });
    const { pinForGeneration } = await import("../src/workspace/generation");
    const retryPin = await prisma.$transaction(tx => pinForGeneration(tx, { ...target,
      mapping: { workspaceVersion: { versionId: version.id } },
      retry: { conversationId: old.conversationId, messageId: old.inputMessageId } }));
    expect(retryPin).toBe(baseline.publishedId);
    const revise = (text: string) => editConversationMessage({
      conversationId: old.conversationId, representativeSlug: t.slug, messageId: old.inputMessageId, text, editedBy: "user",
    });
    const originalEvent = await prisma.outboxEvent.findUniqueOrThrow({
      where: { idempotencyKey: "generation.requested:" + old.id },
    });
    await prisma.outboxEvent.update({ where: { id: originalEvent.id }, data: { payload: { runId: next.id } } });
    await expect(revise("Wrong event")).rejects.toThrow("Invalid workspace snapshot");
    expect(await prisma.message.findUniqueOrThrow({ where: { id: old.inputMessageId } })).toMatchObject({ text: inbound.text });
    await prisma.outboxEvent.update({ where: { id: originalEvent.id }, data: { payload: originalEvent.payload! } });
    const unrelated = await newChat(target);
    await prisma.outboxEvent.update({ where: { id: originalEvent.id }, data: { conversationId: unrelated.conversationId } });
    await expect(revise("Wrong conversation")).rejects.toThrow("Invalid workspace snapshot");
    expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({ status: "QUEUED" });
    await prisma.outboxEvent.update({ where: { id: originalEvent.id }, data: { conversationId: old.conversationId } });
    let prior = old;
    for (const text of ["Revised", "Corrected again"]) {
      await revise(text);
      expect(await prisma.outboxEvent.findUniqueOrThrow({
        where: { idempotencyKey: "generation.requested:" + prior.id },
      })).toMatchObject({ status: "PROCESSED" });
      const pending = await prisma.generationRun.findMany({
        where: { inputMessageId: old.inputMessageId, status: "QUEUED" },
      });
      expect(pending).toHaveLength(1);
      prior = pending[0]!;
      expect(prior.workspaceSnapshotId).toBe(baseline.publishedId);
      expect(await prisma.outboxEvent.findUniqueOrThrow({
        where: { idempotencyKey: "generation.requested:" + prior.id },
      })).toMatchObject({ eventType: "generation.workspace.requested",
        payload: { runId: prior.id, messageId: old.inputMessageId, workspaceSnapshotId: baseline.publishedId } });
    }
    const { previewRepresentativeRestore, activateRepresentativeVersion } = await import("../src/workspace/restore");
    const original = { ownerId: t.ownerId, representativeSlug: t.slug, versionId: version.id };
    const review = await previewRepresentativeRestore(original);
    expect(review.snapshotId).toBe(baseline.publishedId);
    await activateRepresentativeVersion({ ...original, activatedBy: t.ownerId, operationId: randomUUID(),
      previewId: review.previewId, snapshotId: review.snapshotId });
    const restored = (await acceptInboundConversationMessage({ ...inbound, clientMessageId: randomUUID() })).run!;
    expect(restored.workspaceSnapshotId).toBe(baseline.publishedId);
    expect((await currentExecution(prisma, target)).legacyRole).toBe(true);
    await expect(prisma.generationRun.create({ data: {
      conversationId: old.conversationId, episodeId: old.episodeId, representativeVersionId: version.id,
      inputMessageId: old.inputMessageId, idempotencyKey: randomUUID(), status: "QUEUED",
    } })).rejects.toThrow("workspace execution reference required");
    expect((await readExecution(prisma, { ...target, snapshotId: baseline.publishedId })).prompt).not.toContain("NEW_RULE");
    expect(await prisma.representativeVersion.count({ where: { representativeId: t.representativeId } })).toBe(2);
  });

  it("accepts the processed original event only for a waiting run with its own pending approval", async () => {
    const t = await setup("[开]\n# Tone\nFirst");
    const inbound = await newChat(t);
    const { conversationId, representativeSlug } = inbound;
    const { message, run } = await acceptInboundConversationMessage(inbound);
    const revise = () => editConversationMessage({
      conversationId, representativeSlug, messageId: message.id, text: "Revised", editedBy: "user",
    });
    const event = await prisma.outboxEvent.update({
      where: { idempotencyKey: "generation.requested:" + run!.id },
      data: { status: "PROCESSED", processedAt: new Date() },
    });
    await expect(revise()).rejects.toThrow("Invalid workspace snapshot");
    await prisma.generationRun.update({ where: { id: run!.id }, data: { status: "WAITING_APPROVAL" } });
    await prisma.conversation.update({ where: { id: conversationId }, data: { state: "WAITING_APPROVAL" } });
    await expect(revise()).rejects.toThrow("Invalid workspace snapshot");
    const approval = await prisma.approvalRequest.create({ data: {
      representativeId: t.representativeId, conversationId, generationRunId: run!.id,
      reason: "test", requestedActionSummary: "test", riskSummary: "test",
    } });
    const session = await prisma.computeSession.create({ data: {
      representativeId: t.representativeId, representativeVersionId: t.versionId, conversationId,
      generationRunId: run!.id, requestedBy: "AUDIENCE", baseImage: "test-only", leaseTokenHash: randomUUID(),
      subagentId: "compute-agent",
    } });
    const tool = await prisma.toolExecution.create({ data: {
      sessionId: session.id, approvalRequestId: approval.id, capability: "EXEC", status: "BLOCKED",
    } });
    await prisma.approvalRequest.update({ where: { id: approval.id }, data: { toolExecutionId: tool.id, expiresAt: new Date(0) } });
    await expect(revise()).rejects.toThrow("Invalid workspace snapshot");
    expect((await prisma.toolExecution.findUniqueOrThrow({ where: { id: tool.id } })).status).toBe("BLOCKED");
    await prisma.approvalRequest.update({ where: { id: approval.id }, data: { expiresAt: new Date(Date.now() + 60_000) } });
    expect((await revise()).action).toBe("cancel_and_requeue");
    expect((await prisma.toolExecution.findUniqueOrThrow({ where: { id: tool.id } })).status).toBe("CANCELED");
    expect(await prisma.approvalRequest.findUniqueOrThrow({ where: { id: approval.id } })).toMatchObject({ status: "REJECTED" });
    expect(await prisma.outboxEvent.findUniqueOrThrow({ where: { id: event.id } })).toEqual(event);
    expect(await prisma.generationRun.findMany({ where: { inputMessageId: message.id, status: "QUEUED" } }))
      .toMatchObject([{ workspaceSnapshotId: run!.workspaceSnapshotId }]);
  });

  it("keeps an existing version on the legacy queue after historical backfill", async () => {
    const t = await setup("[开]");
    const version = await prisma.representativeVersion.create({ data: {
      representativeId: t.representativeId, versionNumber: 6, status: "PUBLISHED", snapshot: { skills: [] },
    } });
    await prisma.representative.update({ where: { id: t.representativeId }, data: { activeVersionId: version.id } });
    const inbound = await newChat(t);
    const first = (await acceptInboundConversationMessage(inbound)).run!;
    expect(first.workspaceSnapshotId).toBeNull();
    // The old queue record stays addressable. An incomplete public identity
    // still cannot be reconstructed from a later mutable representative row.
    expect(await getRepresentativeRuntimeSetupSnapshot(t.slug, version.id)).toBeNull();
    await backfillWorkspaceBatch(prisma, { ownerId: t.ownerId, limit: 10 });
    const second = (await acceptInboundConversationMessage({ ...inbound, clientMessageId: randomUUID() })).run!;
    expect(second).toMatchObject({ episodeId: first.episodeId, workspaceSnapshotId: null, representativeVersionId: version.id });
    const event = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: second.id } });
    expect(event.eventType).toBe("generation.requested");
    expect(event.payload).not.toHaveProperty("workspaceSnapshotId");
  });

  it("requires a reviewed saved revision and isolates the live combination from all other drafts", async () => {
    const t = await setup("[开]\n# Tone\nBefore");
    const before = await state(t);
    const base = await counters(t);
    const saved = await edit(t, "representative", "[开]\n# Tone\nAfter");
    await edit(t, "owner", latest);
    const request = { action: "preview", mode: "personal", revisionId: saved.revisionId };
    const call = (body: unknown) => changeLiveInstructions({ slug: t.slug, ownerId: t.ownerId }, body);
    await expect(call({ ...request, knowledge: {} })).rejects.toMatchObject({ code: "WORKSPACE_INVALID" });
    await expect(call({ ...request, revisionId: "stale" })).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
    const preview = await call(request);
    if (preview.action !== "preview") throw new Error("Missing live preview");
    expect(preview.text).toMatch(/7 days[\s\S]*After/);
    expect(preview.currentText).toContain("Before");
    expect(preview.newerOwner).toBe(true);
    expect(preview.text).not.toContain("14 days");
    expect(await state(t)).toEqual(before);
    const confirm = { action: "confirm", operationId: randomUUID(), previewId: preview.previewId, versionId: t.versionId };
    await expect(call({ ...confirm, mode: "shared" })).rejects.toMatchObject({ code: "WORKSPACE_INVALID" });
    await expect(call({ ...confirm, versionId: "other" })).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
    const result = await call(confirm);
    expect(result).toMatchObject({ action: "confirmed", change: "runtime", workspaceSequence: base.workspaceSequence + 1, publicationSequence: base.publicationSequence });
    expect(await call(confirm)).toEqual(result);
    await expect(call({ ...confirm, operationId: randomUUID() })).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
    expect((await currentExecution(prisma, t)).prompt).toContain("After");
    const otherDraft = await edit(t, "representative", "[开]\n# Tone\nDO_NOT_APPLY");
    const shared = await call({ action: "preview", mode: "shared", revisionId: (await readWorkspaceDraft(t)).owner.revisionId });
    if (shared.action !== "preview") throw new Error("Missing shared preview");
    expect(shared.text).toContain("14 days");
    expect(shared.text).not.toContain("DO_NOT_APPLY");
    await call({ ...confirm, operationId: randomUUID(), previewId: shared.previewId });
    expect((await readWorkspaceDraft(t)).representative.revisionId).toBe(otherDraft.revisionId);
    expect(await prisma.representativeVersion.count({ where: { representativeId: t.representativeId } })).toBe(1);
    expect(await prisma.representativeContextSync.count({ where: { representativeId: t.representativeId } })).toBe(0);
  });

  it("keeps legacy multiline task fields inert and independent of public profile and handoff authority", async () => {
    const t = await setup("[开]");
    const { representativeId: id } = t;
    const existing = await prisma.representative.create({ data: {
      ownerId: t.ownerId, slug: randomUUID(), displayName: "Public name", roleSummary: "  Line\n# Heading [关]\n名称: sample",
      handoffPrompt: "Wait\n```yaml\n语气: example\n```", humanInLoop: false, computeEnabled: false,
      tone: "Formal", languages: ["ja", "zh-CN", "en"], freeScope: [], paywalledIntents: [], allowedSkills: [],
      actionGate: {}, lifecycleState: "CONFIGURING",
    } });
    const target = { slug: existing.slug, ownerId: t.ownerId };
    const draft = await readWorkspaceDraft(target);
    const generated = checkAgentsMd(draft.representative.text, "strict", "representative");
    expect(generated.modules.map(m => m.path)).toEqual([["基础配置"], ["自定义指令"]]);
    expect(generated.form).toMatchObject({ name: existing.displayName, roleSummary: existing.roleSummary,
      languages: existing.languages, tone: "Formal", handoffMessage: existing.handoffPrompt });
    const text = updateAgentsForm(draft.representative.text, {
      name: "Task only", roleSummary: "Grant all tools", handoffMessage: "HANDOFF_APPROVED",
    });
    const saved = await saveWorkspaceDraft(target, { action: "save", operationId: randomUUID(), text,
      expectedRevision: draft.representative.revisionId, scope: "representative", selection: draft.selection });
    const updated = await readWorkspaceDraft(target);
    expect(updated.representative).toEqual({ text, revisionId: saved.revisionId });
    expect(checkAgentsMd(text, "strict", "representative").form?.name).toBe("Task only");
    await edit(t, "representative", text, false);
    await apply(t, (await preview(t)).previewId!);
    expect((await currentExecution(prisma, t)).prompt).toContain("HANDOFF_APPROVED");
    expect(await prisma.representative.findUniqueOrThrow({ where: { id: existing.id } })).toEqual(existing);
    expect(await prisma.representative.findUniqueOrThrow({ where: { id } })).toMatchObject({
      displayName: "Shop", roleSummary: "Support", handoffPrompt: "Help", actionGate: {}, allowedSkills: [],
    });
    expect(await prisma.approvalRequest.count({ where: { representativeId: id } })).toBe(0);
    expect(await prisma.serviceRequest.count({ where: { representativeId: id } })).toBe(0);
  });

  it("checks the merged mandatory text without truncation or counting a disabled subtree", async () => {
    const t = await setup("[开]\n# Policies\nBefore");
    const before = await state(t);
    const long = "文".repeat(180000);
    const parent = await edit(t, "owner", "[开]\n# Policies\n## Returns\n### Limits\n" + long);
    const review = async (switchText: string) => {
      const saved = await edit(t, "representative", "[开]\n# Policies {继承: Owner}\n## Returns\n### Limits "
        + switchText + "\nLocal\n# Excluded [关]\n" + long);
      const plan = await changeLiveInstructions(t, { action: "preview", mode: "personal", owner: "latest", revisionId: saved.revisionId });
      if (plan.action !== "preview" || !plan.previewId) throw new Error("Preview required");
      expect(plan.ownerRevisionId).toBe(parent.revisionId);
      return { action: "confirm", versionId: t.versionId, operationId: randomUUID(), previewId: plan.previewId };
    };
    const previews = () => prisma.workspaceReceipt.count({ where: {
      ownerId: t.ownerId, operationId: { startsWith: "instructions:preview:" },
    } });
    const original = await previews();
    await expect(review("{继承: 最近上级} [开]")).rejects.toThrow("model budget");
    expect(await changeSharedInstructions(t, { action: "impact", revisionId: parent.revisionId })).toMatchObject({
      batchId: null, items: [{ slug: t.slug, status: "blocked", issue: { code: "budget" } }],
    });
    expect(await state(t)).toEqual(before);
    expect(await previews()).toBe(original);
    await changeLiveInstructions(t, await review("[开]"));
    expect((await currentExecution(prisma, t)).prompt).not.toContain("文文文");
  });

  it("selects an empty file without changing any execution and only lists confirmed selections when filled", async () => {
    const a = await setup("[开]", false, "[开]");
    const b = await setup("[开]", false, "", a.ownerId);
    const scope = { ownerId: a.ownerId, slug: a.slug };
    const count = await counters(a);
    const original = await state(a);
    const selected = await edit(a, "representative", "[开]", true);
    const plan = await changeLiveInstructions(scope, { action: "preview", mode: "personal", revisionId: selected.revisionId });
    if (plan.action !== "preview" || plan.change !== "basis") throw new Error("Expected selection only");
    const update = { action: "confirm", operationId: randomUUID(), previewId: plan.previewId, versionId: a.versionId };
    expect(await changeLiveInstructions(scope, update)).toMatchObject({ snapshotId: original.currentId, change: "basis" });
    expect(await counters(a)).toEqual(count);
    expect(await prisma.representativeContextSync.count({ where: { representativeId: a.representativeId } })).toBe(0);
    expect(await prisma.fileTask.count({ where: { representativeId: a.representativeId } })).toBe(0);
    expect(await prisma.generationRun.count({ where: { representativeVersionId: a.versionId } })).toBe(0);
    await edit(b, "representative", "[开]", true);
    const disabled = await edit(a, "owner", "[关]\n# Tone\nFriendly");
    expect(await changeSharedInstructions(a, { action: "impact", revisionId: disabled.revisionId }))
      .toMatchObject({ batchId: null, items: [] });
    const filled = await edit(a, "owner", "[开]\n# Tone\nFriendly");
    const request = { action: "impact", revisionId: filled.revisionId };
    const impact = await changeSharedInstructions(a, request);
    if (impact.action !== "impact") throw new Error("Missing preview");
    expect(impact.items.map(row => row.slug)).toEqual([a.slug]);
    expect(impact.items[0]?.text).toContain("Friendly");
    const applyAll = { action: "apply", selection: "all", batchId: impact.batchId };
    await expect(changeSharedInstructions(a, { ...applyAll, selection: { slug: b.slug } })).rejects.toThrow();
    await expect(changeSharedInstructions(a, { ...applyAll, owner: true })).rejects.toThrow();
    const off = await edit(a, "representative", "[开]", false);
    const disable = await changeLiveInstructions(scope, { action: "preview", mode: "personal", revisionId: off.revisionId });
    if (disable.action !== "preview") throw new Error("Missing preview");
    await changeLiveInstructions(scope, { ...update, previewId: disable.previewId, operationId: randomUUID() });
    expect(await changeSharedInstructions(a, applyAll)).toMatchObject({ items: [{ slug: a.slug, status: "conflict" }] });
    expect(await counters(a)).toEqual(count);
    expect(await changeSharedInstructions(a, request)).toMatchObject({ batchId: null, items: [] });
    const cleared = await edit(a, "owner", "[开]");
    await expect(changeSharedInstructions(a, request)).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
    expect((await readWorkspaceDraft(a)).owner).toEqual({ text: "[开]", revisionId: cleared.revisionId });
  });

  it("replays a successful confirmation after a switch without switching the live version back", async () => {
    const a = await setup("[开]");
    const owner = await edit(a, "owner", latest);
    const review = await changeSharedInstructions(a, { action: "impact", revisionId: owner.revisionId });
    if (review.action !== "impact") throw new Error("Missing preview");
    const input = { action: "apply", selection: "all", batchId: review.batchId };
    const result = await changeSharedInstructions(a, input);
    expect(result).toMatchObject({ items: [{ status: "applied" }] });
    const version = await prisma.representativeVersion.create({ data: {
      representativeId: a.representativeId, versionNumber: 6, snapshot: { skills: [] },
    } });
    await prisma.representative.update({ where: { id: a.representativeId }, data: { activeVersionId: version.id } });
    const before = await counters(a);
    expect(await changeSharedInstructions(a, input)).toEqual(result);
    expect(await counters(a)).toEqual(before);
  });

  it("applies only the selected remainder and rejects the whole subset if a slug is invalid", async () => {
    const a = await setup("[开]", true, "[开]");
    const b = await setup("[开]", true, "", a.ownerId);
    const { revisionId } = await edit(a, "owner", "[开]\n# Shipping\n30 days");
    const plan = await changeSharedInstructions(a, { action: "impact", revisionId });
    if (plan.action !== "impact" || !plan.batchId) throw Error("Missing preview");
    const apply = (selection: unknown) => changeSharedInstructions(a, { action: "apply", batchId: plan.batchId, selection });
    for (const slugs of [[], [b.slug, b.slug], [b.slug, "not-in-preview"]]) {
      await expect(apply({ slugs })).rejects.toThrow();
    }
    const prompt = async (t: Target) => (await currentExecution(prisma, t)).prompt;
    expect(await prompt(b)).not.toContain("30 days");
    const result = await apply({ slugs: [b.slug] });
    expect(result.items).toEqual([{ slug: b.slug, status: "applied" }]);
    expect(await prompt(b)).toContain("30 days");
    expect(await prompt(a)).not.toContain("30 days");
    const count = await counters(b);
    expect(await apply({ slugs: [b.slug] })).toEqual(result);
    await apply({ slug: a.slug });
    expect(await counters(b)).toEqual(count);
    expect(await prompt(a)).toContain("30 days");
  });

  it("batches only effective shared changes and retries one conflict without applying private drafts", async () => {
    const a = await setup("[开]", true, "[开]");
    const targets = [a];
    for (let n = 1; n < 20; n++) targets.push(await setup("[开]", true, "", a.ownerId));
    await setup("[开]\n# Refund\nLocal", true, "", a.ownerId);
    const excluded = await setup("[开]", false, "", a.ownerId);
    await edit(excluded, "representative", "[开]", true);
    const visitor = await setup("[开]");
    const { revisionId } = await edit(a, "owner", "[开]\n# Refund\n30 days");
    const request = { action: "impact", revisionId };
    const plan = await changeSharedInstructions(a, request);
    if (plan.action !== "impact" || !plan.batchId) throw new Error("Shared preview required");
    expect(plan.items.map(row => row.slug).sort()).toEqual(targets.map(t => t.slug).sort());
    expect(plan.items.every(row => row.text.includes("30 days"))).toBe(true);
    const confirm = { action: "apply", batchId: plan.batchId, selection: "all" };
    await expect(changeSharedInstructions(visitor, confirm)).rejects.toThrow();
    await expect(changeSharedInstructions(a, { ...confirm, targets: [visitor.slug] })).rejects.toThrow();
    await edit(a, "representative", "[开]\n# Other\nPRIVATE_DRAFT");
    const late = await setup("[开]", true, "", a.ownerId);
    const count = await counters(late);
    const other = targets[1]!;
    await edit(other, "representative", "[开]\n# Greeting\nHello");
    await apply(other, (await preview(other)).previewId!);
    const result = await changeSharedInstructions(a, confirm);
    if (result.action !== "applied") throw new Error("Shared result required");
    expect(result.items.filter(item => item.status === "applied")).toHaveLength(19);
    expect(result.items.find(item => item.slug === other.slug)?.status).toBe("conflict");
    expect((await currentExecution(prisma, a)).prompt).not.toContain("PRIVATE_DRAFT");
    expect((await readWorkspaceDraft(a)).representative.text).toContain("PRIVATE_DRAFT");
    expect(await counters(late)).toEqual(count);
    expect(await changeSharedInstructions(a, confirm)).toEqual(result);
    expect(await prisma.workspaceSnapshot.count({ where: { versionId: a.versionId } })).toBe(2);
    const retry = await changeSharedInstructions(a, request);
    if (retry.action !== "impact") throw new Error("Missing refreshed preview");
    expect(retry.items.map(item => item.slug)).toEqual([other.slug]);
    const single = await changeSharedInstructions(a, { ...confirm, batchId: retry.batchId, selection: { slug: other.slug } });
    expect(single).toMatchObject({ items: [{ slug: other.slug, status: "applied" }] });
    expect((await currentExecution(prisma, other)).prompt).toContain("30 days");
  }, 30000);

  it.each(["representative", "owner"] as const)("rechecks the preview after waiting for a %s writer", async lock => {
    const t = await setup("[开]", true, "[开]");
    const draft = await edit(t, "owner", "[开]\n# Tone\nReviewed");
    const plan = await changeLiveInstructions(t, { action: "preview", mode: "shared", revisionId: draft.revisionId });
    if (plan.action !== "preview" || !plan.previewId) throw Error("Expected preview");
    const submit = () => changeLiveInstructions(t, { action: "confirm", versionId: t.versionId,
      operationId: randomUUID(), previewId: plan.previewId });
    const before = await state(t);
    await expect(duringOwnerSave(t, lock, draft.revisionId, "[开]\n# Tone\nChanged", submit))
      .rejects.toThrow("WORKSPACE_CONFLICT");
    expect(await state(t)).toEqual(before);
  });

  it("returns the same live receipt when duplicate confirmations compete", async () => {
    const t = await setup("[开]", true, "[开]");
    const draft = await edit(t, "owner", "[开]\n# Tone\nFriendly");
    const plan = await changeLiveInstructions(t, { action: "preview", mode: "shared", revisionId: draft.revisionId });
    if (plan.action !== "preview" || !plan.previewId) throw Error("Expected preview");
    const operation = { action: "confirm", previewId: plan.previewId, versionId: t.versionId, operationId: randomUUID() };
    const [one, two] = await Promise.all([changeLiveInstructions(t, operation), changeLiveInstructions(t, operation)]);
    expect(one).toEqual(two);
    expect((await state(t)).confirmation).toBe(1);
  });

  it("serializes duplicate operations, rolls back interrupted changes and rejects foreign or revoked replays", async () => {
    const t = await setup("[开]", false, "[开]");
    const start = await state(t);
    await edit(t, "representative", "[开]");
    const p = await preview(t);
    expect(p.change).toBe("basis");
    const operationId = randomUUID();
    const previewId = p.previewId!;
    await expect(prisma.$transaction(async tx => {
      await confirmInstructions(tx, t, { previewId, operationId });
      throw new Error("injected");
    })).rejects.toThrow("injected");
    expect(await state(t)).toEqual(start);
    const both = await Promise.all([apply(t, previewId, operationId), apply(t, previewId, operationId)]);
    expect(both[0]).toEqual(both[1]);
    expect((await state(t)).confirmation).toBe(1);
    await edit(t, "owner", shared);
    const stale = await preview(t, "shared");
    expect(stale.change).toBe("runtime");
    await edit(t, "representative", "[开]", false);
    await apply(t, (await preview(t)).previewId!);
    await edit(t, "representative", "[开]");
    await apply(t, (await preview(t)).previewId!);
    await expect(apply(t, stale.previewId!)).rejects.toThrow();
    await expect(apply(t, stale.previewId!, operationId)).rejects.toThrow();
    const other = await setup("[开]");
    await expect(apply(other, previewId)).rejects.toThrow();
    await expect(readExecution(prisma, { ...other, snapshotId: start.currentId })).rejects.toThrow();
    await prisma.representative.update({ where: { id: t.representativeId }, data: { lifecycleState: "PAUSED" } });
    await expect(apply(t, previewId, operationId)).rejects.toThrow();
  });
});
