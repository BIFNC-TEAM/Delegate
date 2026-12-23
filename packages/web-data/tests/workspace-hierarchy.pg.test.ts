import { loadSkillTrialDraft } from "../src/skill-trial";
import { createRepresentative, updateRepresentativeSetup } from "../src/representative-setup";
import { readWorkspaceDraft, readDraftHistory, saveWorkspaceDraft } from "../src/workspace/editor";
import { randomUUID } from "node:crypto";
import { describe, it, expect } from "vitest";
import { backfillWorkspaceBatch, readWorkspacePin } from "../src/workspace/history";
import { prisma } from "../src/prisma";
import { lockManagedWorkspace, lockWorkspaceManager } from "../src/workspace/scope";

async function fixture() {
  const owner = await prisma.owner.create({ data: { displayName: "Fixture" } });
  const rep = await prisma.representative.create({ data: {
    ownerId: owner.id, slug: randomUUID(), displayName: "Support", roleSummary: "Help",
    tone: "friendly", languages: ["en"], handoffPrompt: "Help", freeScope: [],
    paywalledIntents: [], allowedSkills: [], actionGate: {},
  } });
  const version = await prisma.representativeVersion.create({ data: {
    representativeId: rep.id, versionNumber: 1, snapshot: { tone: rep.tone },
  } });
  return { ownerId: owner.id, representativeId: rep.id, versionId: version.id };
}

describe.runIf(process.env.DELEGATE_WORKSPACE_PG_TEST === "1")("workspace ownership and immutable pins", () => {
  it("rejects foreign identities, mismatched versions and rewrites", async () => {
    const a = await fixture();
    const b = await fixture();
    await expect(prisma.$transaction(tx => lockManagedWorkspace(tx, a.ownerId, b.representativeId)))
      .rejects.toMatchObject({ statusCode: 404 });
    expect(await prisma.$transaction(tx => lockManagedWorkspace(tx, a.ownerId, a.representativeId)))
      .toEqual({ platform: "platform", owner: a.ownerId, representative: a.representativeId });
    const revision = { ownerId: a.ownerId, representativeId: a.representativeId, content: { test: true } };
    await expect(prisma.workspaceRevision.create({ data: { ...revision, ownerId: b.ownerId } }))
      .rejects.toMatchObject({ code: "P2003" });
    const basis = await prisma.workspaceRevision.create({ data: revision });
    const snapshot = { ...a, basisId: basis.id, content: { text: "A" } };
    for (const foreign of [{ versionId: b.versionId }, { ...b }]) {
      await expect(prisma.workspaceSnapshot.create({ data: { ...snapshot, ...foreign } }))
        .rejects.toMatchObject({ code: "P2003" });
    }
    const pin = await prisma.workspaceSnapshot.create({ data: snapshot });
    await expect(prisma.workspaceRevision.update({ where: { id: basis.id }, data: { content: {} } }))
      .rejects.toThrow(/immutable/);
    await expect(prisma.workspaceSnapshot.update({ where: { id: pin.id }, data: { content: {} } }))
      .rejects.toThrow(/immutable/);
    const pointers = { publishedId: pin.id, currentId: pin.id, basisId: basis.id };
    await expect(prisma.workspaceVersion.create({ data: { ...b, ...pointers } }))
      .rejects.toMatchObject({ code: "P2003" });
    await prisma.workspaceVersion.create({ data: { ...a, ...pointers } });
    const newer = await prisma.workspaceSnapshot.create({ data: { ...snapshot, content: { text: "B" } } });
    await prisma.workspaceVersion.update({ where: { versionId: a.versionId }, data: { currentId: newer.id } });
    await expect(prisma.workspaceVersion.update({ where: { versionId: a.versionId }, data: { publishedId: newer.id } }))
      .rejects.toThrow(/immutable/);
  });

  it("pins an independent new message without changing its episode", async () => {
    const rep = await fixture();
    const other = await fixture();
    const { representativeId, ownerId, versionId } = rep;
    const basis = await prisma.workspaceRevision.create({ data: { representativeId, ownerId, content: {} } });
    const create = () => prisma.workspaceSnapshot.create({ data: { ...rep, basisId: basis.id, content: {} } });
    const [s1, s2] = await Promise.all([create(), create()]);
    const contact = await prisma.contact.create({ data: { representativeId, sourceChannel: "web" } });
    const conv = await prisma.conversation.create({ data: { representativeId, contactId: contact.id, channel: "PRIVATE_CHAT" } });
    const conversationId = conv.id;
    const data = { conversationId, representativeVersionId: versionId, sequence: 1, workspaceSnapshotId: s1.id };
    await expect(prisma.conversationEpisode.create({ data: { ...data, representativeVersionId: null } })).rejects.toThrow();
    await expect(prisma.conversationEpisode.create({ data: { ...data, representativeVersionId: other.versionId } })).rejects.toThrow();
    const episode = await prisma.conversationEpisode.create({ data });
    const msg = await prisma.message.create({ data: { conversationId, episodeId: episode.id, senderType: "AUDIENCE", text: "A" } });
    const run = await prisma.generationRun.create({ data: {
      conversationId, episodeId: episode.id, inputMessageId: msg.id, representativeVersionId: versionId,
      workspaceSnapshotId: s2.id, idempotencyKey: randomUUID(),
    } });
    expect(run.workspaceSnapshotId).toBe(s2.id);
    expect(episode.workspaceSnapshotId).toBe(s1.id);
    await expect(prisma.generationRun.update({ where: { id: run.id }, data: { workspaceSnapshotId: s1.id } }))
      .rejects.toThrow(/immutable/);
  });

  it("resumes backfill under concurrent writers, with no draft or cross-tenant fallback", async () => {
    const a = await fixture();
    const b = await fixture();
    const before = await prisma.representative.findUniqueOrThrow({ where: { id: a.representativeId } });
    const chunk = await backfillWorkspaceBatch(prisma, { ownerId: a.ownerId, limit: 1 });
    expect(chunk.created).toBe(1);
    const later = await prisma.representativeVersion.create({
      data: { representativeId: a.representativeId, versionNumber: 2, snapshot: { tone: "later" } },
    });
    const again = await Promise.all([1, 2].map(() => backfillWorkspaceBatch(prisma, { ownerId: a.ownerId, limit: 10 })));
    expect(again[0]!.created + again[1]!.created).toBe(1);
    expect(await prisma.workspaceVersion.count({ where: { ownerId: a.ownerId } })).toBe(2);
    expect(await prisma.workspaceSnapshot.count({ where: { ownerId: a.ownerId } })).toBe(2);
    expect(await prisma.workspaceRevision.count({ where: { ownerId: a.ownerId } })).toBe(2);
    expect(await prisma.workspaceVersion.count({ where: { ownerId: b.ownerId } })).toBe(0);
    expect((await backfillWorkspaceBatch(prisma, { ownerId: a.ownerId, limit: 10 })).created).toBe(0);
    expect(await prisma.representative.findUniqueOrThrow({ where: { id: a.representativeId } })).toEqual(before);
    const state = await prisma.workspaceVersion.findUniqueOrThrow({ where: { versionId: a.versionId } });
    const original = await readWorkspacePin(prisma, { ...a, snapshotId: state.publishedId });
    expect(original.content).toMatchObject({ format: "legacy", versionId: a.versionId, patches: [] });
    await expect(readWorkspacePin(prisma, { ...b, snapshotId: state.publishedId })).rejects.toThrow();
    await expect(readWorkspacePin(prisma, { ...a, versionId: later.id, snapshotId: state.publishedId })).rejects.toThrow();
    await expect(readWorkspacePin(prisma, { ...a, snapshotId: "" })).rejects.toThrow();
    await expect(prisma.representativeVersion.update({ where: { id: a.versionId }, data: { snapshot: {} } }))
      .rejects.toThrow(/immutable/);
  });
});

describe.runIf(process.env.DELEGATE_WORKSPACE_PG_TEST === "1")("workspace drafts", () => {
  it("refuses missing and stale identities without creating owners, representatives or default links", async () => {
    const first = await prisma.owner.create({ data: { displayName: "First owner" } });
    const second = await prisma.owner.create({ data: { displayName: "Second owner" } });
    const input = { ownerName: first.displayName, representativeName: "Authenticated support", slug: randomUUID() };
    const counts = () => Promise.all([prisma.owner.count(), prisma.representative.count(),
      prisma.representativeSkillPack.count(), prisma.knowledgePack.count(), prisma.wallet.count()]);
    const before = await counts();
    for (const options of [undefined, {}, { ownerId: "   " }, { ownerId: randomUUID() }]) {
      await expect(Reflect.apply(createRepresentative, null, [input, options])).rejects.toMatchObject({ statusCode: 401 });
    }
    expect(await counts()).toEqual(before);
    const result = await createRepresentative(input, { ownerId: second.id });
    expect(result.ownerName).toBe(second.displayName);
    expect(result.handoffPrompt).not.toContain(first.displayName);
    const stored = await prisma.representative.findUniqueOrThrow({ where: { id: result.id },
      include: { skillPackLinks: { include: { workspaceInstall: true } } } });
    expect(stored.ownerId).toBe(second.id);
    const enabled = stored.skillPackLinks.filter(link => link.enabled);
    expect(enabled.length).toBeGreaterThan(0);
    expect(enabled.every(link => link.workspaceInstall?.ownerId === second.id)).toBe(true);
  });

  it("holds the membership and Owner scope stable through the provisioning transaction", async () => {
    const org = await prisma.organization.create({ data: { displayName: "Test", slug: randomUUID() } });
    const owner = await prisma.owner.create({ data: { displayName: "Member", organizationId: org.id } });
    const member = await prisma.organizationMember.create({
      data: { ownerId: owner.id, organizationId: org.id, displayName: "Member", canManagePolicies: true },
    });
    const busy = { code: "P2010", meta: { code: "55P03" } };
    await prisma.$transaction(async tx => {
      await lockWorkspaceManager(tx, owner.id);
      // Use a different connection. NOWAIT tests the lock deterministically, without timers.
      await expect(prisma.$queryRaw`SELECT id FROM "Owner" WHERE id = ${owner.id} FOR UPDATE NOWAIT`)
        .rejects.toMatchObject(busy);
      await expect(prisma.$queryRaw`SELECT id FROM "OrganizationMember" WHERE id = ${member.id} FOR UPDATE NOWAIT`)
        .rejects.toMatchObject(busy);
    });
    await prisma.organizationMember.update({ where: { id: member.id }, data: { canManagePolicies: false } });
    await expect(prisma.$transaction(tx => lockWorkspaceManager(tx, owner.id))).rejects.toMatchObject({ statusCode: 403 });
  });

  it("checks the current organization on each creation before provisioning any defaults", async () => {
    const org = () => prisma.organization.create({ data: { displayName: "Test", slug: randomUUID() } });
    const [mine, other] = await Promise.all([org(), org()]);
    const owner = await prisma.owner.create({ data: { displayName: "Member", organizationId: mine.id } });
    const create = () => createRepresentative({
      ownerName: owner.displayName, representativeName: "Member support", slug: randomUUID(),
    }, { ownerId: owner.id });
    const counts = () => Promise.all([prisma.representative.count(), prisma.agentWallet.count(), prisma.wallet.count(),
      prisma.knowledgePack.count(), prisma.capabilityPolicyProfile.count(), prisma.workspaceSkillInstall.count(),
      prisma.workspaceSkillRelease.count(), prisma.representativeSkillPack.count()]);
    async function denied() {
      const before = await counts();
      await expect(create()).rejects.toMatchObject({ statusCode: 403 });
      expect(await counts()).toEqual(before);
    }
    await denied();
    const member = await prisma.organizationMember.create({
      data: { displayName: "Member", organizationId: other.id, ownerId: owner.id, canManagePolicies: true },
    });
    await denied();
    const where = { id: member.id };
    await prisma.organizationMember.update({ where, data: { organizationId: mine.id, canManagePolicies: false } });
    await denied();
    await prisma.organizationMember.update({ where, data: {
      canManagePolicies: true, canManageBilling: false, canApproveCompute: false,
    } });
    const created = await create();
    expect(created.name).toBe("Member support");
    await prisma.organizationMember.update({ where, data: { canManagePolicies: false } });
    await denied();
    expect(await prisma.representative.count({ where: { ownerId: owner.id } })).toBe(1);
  });

  it("fixes the initial task fields at first setup, independently of later public profile edits", async () => {
    const owner = await prisma.owner.create({ data: { displayName: "Owner" } });
    const created = await createRepresentative({
      ownerName: owner.displayName, representativeName: "Public", slug: "ws-" + randomUUID(), tagline: "Help",
    }, { ownerId: owner.id });
    const target = { ownerId: owner.id, slug: created.slug };
    await expect(readWorkspaceDraft(target)).rejects.toMatchObject({ code: "WORKSPACE_SETUP_INCOMPLETE" });
    const first = await updateRepresentativeSetup({ changedBy: target.ownerId, operationId: randomUUID(), representativeSlug: target.slug, input: {
      ...created, name: "First", tone: "formal", languages: ["en", "zh-CN"],
    }, syncOpenViking: false });
    const saved = await readWorkspaceDraft(target);
    expect(saved.representative.text).toContain("First");
    expect(saved.representative.text).toContain("formal");
    const changed = await updateRepresentativeSetup({ changedBy: target.ownerId, operationId: randomUUID(), representativeSlug: target.slug, input: {
      ...first, name: "Public changed", languages: ["ja"],
    }, syncOpenViking: false });
    expect(changed.name).toBe("Public changed");
    expect(await readWorkspaceDraft(target)).toEqual(saved);
  });

  async function editor() {
    const { ownerId, representativeId } = await fixture();
    const { slug } = await prisma.representative.update({
      where: { id: representativeId }, data: { lifecycleState: "CONFIGURING" },
    });
    return { ownerId, slug };
  }
  const save = (text: string, expectedRevision: string | null = null) => ({
    action: "save", scope: "owner", text, expectedRevision, operationId: randomUUID(),
  });

  it("requires setup and current authority even for replay, rejects forged scope and missing keys", async () => {
    const a = await editor();
    const b = await editor();
    const op = save("[开]\nHello");
    await saveWorkspaceDraft(a, op);
    await expect(saveWorkspaceDraft({ ...a, ownerId: b.ownerId }, op)).rejects.toMatchObject({ statusCode: 404 });
    for (const bad of [{ ...op, selection: {} }, { ...op, scope: "group" }, { ...op, ownerId: a.ownerId },
      { ...op, operationId: undefined }, { ...op, expectedRevision: undefined }, { ...op, scope: "representative" }]) {
      await expect(saveWorkspaceDraft(a, bad)).rejects.toMatchObject({ code: "WORKSPACE_INVALID" });
    }
    await prisma.representative.update({ where: { slug: a.slug }, data: { lifecycleState: "DRAFT" } });
    await expect(readWorkspaceDraft(a)).rejects.toMatchObject({ code: "WORKSPACE_SETUP_INCOMPLETE" });
    await expect(saveWorkspaceDraft(a, op)).rejects.toMatchObject({ code: "WORKSPACE_SETUP_INCOMPLETE" });
  });

  it("serializes first Owner writes across representatives, replays only matching receipts after later changes", async () => {
    const a = await editor();
    const b = await editor();
    await prisma.representative.update({ where: { slug: b.slug }, data: { ownerId: a.ownerId } });
    b.ownerId = a.ownerId;
    const ops = [save("[开]\nA"), save("[开]\nB")];
    const results = await Promise.allSettled([saveWorkspaceDraft(a, ops[0]), saveWorkspaceDraft(b, ops[1])]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { code: "WORKSPACE_CONFLICT" } });
    const i = results[0]!.status === "fulfilled" ? 0 : 1;
    const first = (await readWorkspaceDraft(a)).owner;
    expect(first).toEqual((await readWorkspaceDraft(b)).owner);
    expect(first.text).toBe(ops[i]!.text);
    const next = await saveWorkspaceDraft(a, save("[开]\nC", first.revisionId));
    expect(await saveWorkspaceDraft(a, save("[开]\nC", next.revisionId))).toEqual(next);
    expect(await saveWorkspaceDraft(i ? b : a, ops[i])).toEqual({ revisionId: first.revisionId });
    await expect(saveWorkspaceDraft(i ? b : a, { ...ops[i], text: "forged" })).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
    expect(await prisma.workspaceRevision.count({ where: { ownerId: a.ownerId } })).toBe(2);
  });

  it("applies file selection before parsing and tracks only selected, effective trial sources", async () => {
    const a = await editor();
    const b = await editor();
    await prisma.representative.update({ where: { slug: b.slug }, data: { ownerId: a.ownerId } });
    b.ownerId = a.ownerId;
    const inspect = (target: typeof a) => loadSkillTrialDraft(target.slug, target.ownerId);
    async function write(target: typeof a, owner: boolean, body: string) {
      const prev = await readWorkspaceDraft(target);
      return saveWorkspaceDraft(target, { ...save(body, prev.representative.revisionId),
        scope: "representative", selection: { owner, representative: true } });
    }
    const body = "[开]\n# Tone\nLocal";
    const local = await write(a, true, body);
    await write(b, false, body);
    const invalid = await saveWorkspaceDraft(a, save("broken start"));
    await expect(inspect(a)).rejects.toMatchObject({ code: "WORKSPACE_INVALID" });
    const unselected = await inspect(b);
    const closed = await saveWorkspaceDraft(a, save("[关]\n# Refund\nHidden", invalid.revisionId));
    const before = await inspect(a);
    expect(before.prompt).not.toContain("Hidden");
    expect(before.instructionSources).toEqual([{ revisionId: local.revisionId, scope: "representative", line: 2 }]);
    const shared = "[开]\n# Tone\nOwner tone\n## Greeting\nHello\n# Refund\nKeep dates\n# Other [关]\nSecret";
    const active = await saveWorkspaceDraft(a, save(shared, closed.revisionId));
    const enabled = await inspect(a);
    expect(enabled.prompt).toContain("Keep dates");
    expect(enabled.prompt).toContain("Hello");
    expect(enabled.prompt).not.toMatch(/Owner tone|Secret|\[开\]|\[关\]/);
    expect(enabled.instructionSources).toEqual([
      { revisionId: local.revisionId, scope: "representative", line: 2 },
      { revisionId: active.revisionId, scope: "owner", line: 4 },
      { revisionId: active.revisionId, scope: "owner", line: 6 },
    ]);
    expect(enabled.fingerprint).not.toBe(before.fingerprint);
    const changed = await saveWorkspaceDraft(a, save(shared.replace("Secret", "Hidden").replace("Owner tone", "Another"), active.revisionId));
    const covered = await inspect(a);
    expect(covered.fingerprint).toBe(enabled.fingerprint);
    expect(covered.instructionSources[1]?.revisionId).toBe(changed.revisionId);
    expect((await inspect(b)).fingerprint).toBe(unselected.fingerprint);
    await write(a, true, "[开]\n# Tone [关]\nLocal");
    expect((await inspect(a)).prompt).toContain("Another");
    await write(a, true, "[开]\n# Refund {继承: Owner}\nKeep amount");
    expect((await inspect(a)).prompt).toMatch(/Keep dates.*Keep amount/);
    await saveWorkspaceDraft(a, save("[关]", changed.revisionId));
    await expect(inspect(a)).rejects.toMatchObject({ code: "WORKSPACE_INVALID" });
  });

  it("keeps draft history scoped, newest first, and stable during pagination", async () => {
    const a = await editor();
    const b = await editor();
    const older = await saveWorkspaceDraft(a, save("[关]"));
    const recent = await saveWorkspaceDraft(a, save("[开]", older.revisionId));
    const page = await readDraftHistory(a, { history: "owner" });
    expect(page.items.map(row => row.revisionId)).toEqual([recent.revisionId, older.revisionId]);
    await saveWorkspaceDraft(a, save("[开]\\nchanged", recent.revisionId));
    const tail = await readDraftHistory(a, { history: "owner", before: "2" });
    expect(tail.items).toMatchObject([{ ...older, text: "[关]" }]);
    expect((await readDraftHistory(a, { history: "representative" })).items).toEqual([]);
    await expect(readDraftHistory({ ...a, ownerId: b.ownerId }, { history: "owner" }))
      .rejects.toMatchObject({ statusCode: 404 });
    for (const query of [{ history: "platform" }, { history: "owner", before: "-2" }, { history: "owner", id: b.ownerId }]) {
      await expect(readDraftHistory(a, query)).rejects.toMatchObject({ code: "WORKSPACE_INVALID" });
    }
  });

  it("preserves invalid handwritten drafts, rejects stale generated bases and never writes live state", async () => {
    const a = await editor();
    const initial = await readWorkspaceDraft(a);
    expect(initial.owner).toEqual({ text: "[关]", revisionId: null });
    expect(initial.selection).toEqual({ owner: false, representative: true });
    expect(initial.representative.text).toContain("# 自定义指令 [关]");
    const op = { ...save("missing switch", initial.representative.revisionId), scope: "representative", selection: initial.selection };
    await prisma.representative.update({ where: { slug: a.slug }, data: { tone: "new" } });
    await expect(saveWorkspaceDraft(a, op)).rejects.toMatchObject({ code: "WORKSPACE_CONFLICT" });
    const edited = { ...op, expectedRevision: (await readWorkspaceDraft(a)).representative.revisionId };
    const [one, two] = await Promise.all([saveWorkspaceDraft(a, edited), saveWorkspaceDraft(a, edited)]);
    expect(one).toEqual(two);
    expect((await readWorkspaceDraft(a)).representative).toEqual({ text: edited.text, ...one });
    expect(await prisma.representative.findUnique({ where: { slug: a.slug } })).toMatchObject({
      tone: "new", activeVersionId: null, workspaceSequence: 0, publicationSequence: 0,
    });
  });
});
