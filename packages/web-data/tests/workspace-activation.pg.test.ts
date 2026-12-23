import { claimNextGenerationWorkItem } from "../src/conversation-platform";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import { readWorkspaceDraft, saveWorkspaceDraft } from "../src/workspace/editor";
import { createPublishedInstructions, previewInstructions, confirmInstructions } from "../src/workspace/activation";
import { currentExecution, readExecution } from "../src/workspace/history";

type Target = { ownerId: string; representativeId: string; versionId: string; slug: string };
const shared = "[开]\n# Refund\n7 days\n# Shipping\n3 days";
const latest = shared.replace("7 days", "14 days").replace("3 days", "5 days");
async function edit(t: Target, scope: "representative" | "owner", text: string, owner = true) {
  const draft = await readWorkspaceDraft(t);
  return saveWorkspaceDraft(t, {
    action: "save", expectedRevision: draft[scope].revisionId, scope, text, operationId: randomUUID(),
    ...(scope === "representative" ? { selection: { representative: true, owner } } : {}),
  });
}

async function setup(text: string, owner = true, upper = shared) {
  const { id: ownerId } = await prisma.owner.create({ data: { displayName: "Fixture" } });
  const rep = await prisma.representative.create({ data: {
    ownerId, slug: randomUUID(), displayName: "Shop", roleSummary: "Support", tone: "plain",
    languages: ["en"], handoffPrompt: "Help", freeScope: [], paywalledIntents: [], allowedSkills: [],
    actionGate: {}, lifecycleState: "CONFIGURING",
  } });
  const version = await prisma.representativeVersion.create({ data: {
    representativeId: rep.id, versionNumber: 5, snapshot: { skills: [], knowledge: "unchanged" },
  } });
  const t = { ownerId, representativeId: rep.id, versionId: version.id, slug: rep.slug };
  await edit(t, "owner", upper);
  await edit(t, "representative", text, owner);
  await prisma.$transaction(async tx => {
    await tx.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id, lifecycleState: "PUBLISHED" } });
    await createPublishedInstructions(tx, t);
  });
  return t;
}
const state = (t: Target) => prisma.workspaceVersion.findUniqueOrThrow({ where: { versionId: t.versionId } });
const counters = (t: Target) => prisma.representative.findUniqueOrThrow({ where: { id: t.representativeId },
  select: { workspaceSequence: true, publicationSequence: true } });
const preview = (t: Target, mode: "personal" | "shared" = "personal", owner?: "latest" | "confirmed") =>
  prisma.$transaction(tx => previewInstructions(tx, t, mode === "shared" ? { mode } : { mode, ...(owner ? { owner } : {}) }));
const apply = (t: Target, previewId: string, operationId = randomUUID()) =>
  prisma.$transaction(tx => confirmInstructions(tx, t, { operationId, previewId }));

describe.runIf(process.env.DELEGATE_WORKSPACE_PG_TEST === "1")("workspace activation in a publication transaction", () => {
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
    await edit(t, "owner", "[开]\n# Shipping\n3 days");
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
    const contact = await prisma.contact.create({ data: { representativeId: t.representativeId, sourceChannel: "web" } });
    const { id: conversationId } = await prisma.conversation.create({ data: {
      representativeId: t.representativeId, contactId: contact.id, channel: "PRIVATE_CHAT", state: "AI_QUEUED",
      channelBindings: { create: { kind: "WEB", externalConversationId: randomUUID() } },
    } });
    const { id: episodeId } = await prisma.conversationEpisode.create({ data: {
      conversationId, representativeVersionId: t.versionId, sequence: 1, workspaceSnapshotId: first.snapshotId,
    } });
    await edit(t, "representative", "[开]\n# Tone\nMiddle");
    await apply(t, (await preview(t)).previewId!);
    const queued = await prisma.$transaction(async tx => {
      const { snapshotId } = await currentExecution(tx, t);
      const message = await tx.message.create({ data: { conversationId, episodeId, senderType: "AUDIENCE", text: "Hi" } });
      const run = await tx.generationRun.create({ data: {
        conversationId, episodeId, representativeVersionId: t.versionId, inputMessageId: message.id,
        workspaceSnapshotId: snapshotId, idempotencyKey: randomUUID(), status: "QUEUED",
      } });
      await tx.outboxEvent.create({ data: { conversationId, aggregateType: "generation_run",
        aggregateId: run.id, eventType: "generation.requested", payload: {}, idempotencyKey: randomUUID() } });
      return run;
    });
    await edit(t, "representative", "[开]\n# Tone\nLatest");
    await apply(t, (await preview(t)).previewId!);
    const claimed = await claimNextGenerationWorkItem();
    expect(claimed).toMatchObject({ runId: queued.id, workspaceExecution: {
      snapshotId: queued.workspaceSnapshotId, prompt: expect.stringContaining("Middle"),
    } });
    expect(claimed!.workspaceExecution!.prompt).not.toMatch(/Earliest|Latest/);
    expect((await currentExecution(prisma, t)).prompt).toContain("Latest");
    expect((await readExecution(prisma, { ...t, snapshotId: first.snapshotId })).prompt).toContain("Earliest");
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
