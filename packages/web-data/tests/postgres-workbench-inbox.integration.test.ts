import { defaultKnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import { randomUUID, createHash } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { readPublishedServiceBoundaries, setServiceBoundaryDraft } from "../src/service-requests";
import { resolveServiceBoundaryAction } from "../src/service-request-contract";
import { prepareInitialRequestTool, confirmInitialPreparation, publishConfirmedInitial, requestServiceHandoffs } from "../src/service-request-preparations";
import { executeConversationRequestOperation } from "../src/conversation-service-request-api";
import { registeredRequestVisitor } from "./c008-postgres-fixture";
import { prisma } from "../src/prisma";
import { WorkbenchPublicationConflict } from "../src/workbench-publication";
import { processRepresentativeOpenVikingSyncJob } from "../src/openviking";
import { createRepresentative, getPublicRepresentativeRuntime, getRepresentativeRuntimeSetupSnapshot, saveRepresentativeChannelDraft, updateRepresentativeSetup } from "../src/representative-setup";
import {
  assignConversationOperator, returnConversationToAi, completeInboxHandoff,
  markConversationRead, findConversationsContainingMessage,
  acceptInboundConversationMessage, activateRepresentativeVersion, publishRepresentativeVersion, inboxListRevision,
  getConversationDetailSnapshot,
  listConversationInboxSnapshot,
  getPublicConversationHistory,
} from "../src/conversation-platform";
import { buildWebConversationThreadId } from "../src/web-audience";
import {
  performInboxAction,
  recordWorkbenchApproval,
  commercialIntent,
} from "../src/workbench-inbox-actions";

const enabled = process.env.DELEGATE_INBOX_E2E === "1";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    !url.pathname.endsWith("_test")
  )
    throw new Error("isolated_test_database_required");
}
it("keeps general and explicitly declined inquiries out of the commercial queue", () => {
  expect(
    ["你好", "你们一般多少钱", "我们不打算采购培训"].map(commercialIntent),
  ).toEqual([null, null, null]);
  for (const question of [
    "我们需要团队培训",
    "你们的产品评审怎么收费？",
    "我想买房，需要先确认什么？",
  ])
    expect(commercialIntent(question)).toBeTruthy();
});
describe.skipIf(!enabled)("workbench inbox with real PostgreSQL", () => {
  afterAll(() => prisma.$disconnect());
  async function publish(withFile = false) {
    const owner = await prisma.owner.create({
      data: { displayName: "测试委托人" },
    });
    const rep = await createRepresentative(
      {
        ownerName: owner.displayName,
        representativeName: "测试代表",
        onboarding: {
          version: 1,
          requestId: randomUUID(),
          step: 3,
          fields: ["产品"],
          customField: "",
          name: "测试代表",
          services: "产品评审",
          tone: 2,
          avatarUrl: "",
        },
      },
      { ownerId: owner.id },
    );
    const text = "Published test document with a reproducible checksum.";
    const asset = withFile ? await prisma.knowledgeAsset.create({ data: {
      ownerId: owner.id, status: "READY", title: "测试文档", kind: "TEXT", extractedText: text,
      checksum: createHash("sha256").update(text).digest("hex"), processingVersion: 3,
    } }) : null;
    const staged = asset ? await updateRepresentativeSetup({ representativeSlug: rep.slug,
      input: { ...rep, knowledgeSettings: defaultKnowledgeSettings([asset.id]) }, syncOpenViking: false }) : rep;
    const draft = await saveRepresentativeChannelDraft(rep.slug, staged.knowledgePackRevision,
      { publicMode: true, groupActivation: "always" });
    const actor = { role: "owner" as const, ownerId: owner.id, representativeId: rep.id };
    const rules = { version: 1, boundaries: draft.knowledgeSettings!.boundaries };
    await setServiceBoundaryDraft(actor, rules);
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    const version = await publishRepresentativeVersion({
      ownerId: owner.id, representativeSlug: rep.slug, publishedBy: owner.id,
      expectedRevision: draft.knowledgePackRevision + 1, expectedLatestVersion: 0,
    }).finally(() => vi.unstubAllEnvs());
    expect(await readPublishedServiceBoundaries(rep.id, version.id)).toEqual(rules);
    return { owner, rep, actor, version, rules, asset };
  }
  it("isolates draft channel rules, disables public access and restores the pinned rules", async () => {
    const { owner, rep, version } = await publish();
    const target = { representativeSlug: rep.slug, ownerId: owner.id };
    const read = () => prisma.representative.findUniqueOrThrow({
      where: { id: rep.id }, select: { groupActivation: true, publicMode: true, activeVersionId: true },
    });
    const save = async (publicMode: boolean, groupActivation: "mention_only" | "reply_or_mention") => {
      const pack = await prisma.knowledgePack.findUniqueOrThrow({ where: { representativeId: rep.id } });
      return saveRepresentativeChannelDraft(rep.slug, pack.revision, { publicMode, groupActivation });
    };
    const release = (revision: number, latest: number) => publishRepresentativeVersion({
      ...target, publishedBy: owner.id, expectedRevision: revision, expectedLatestVersion: latest,
    });
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    try {
      const privateDraft = await save(false, "mention_only");
      expect(await getPublicRepresentativeRuntime(rep.slug)).toMatchObject({
        status: "available", setup: { groupActivation: "always" },
      });
      const v2 = await release(privateDraft.knowledgePackRevision, 1);
      expect(await read()).toEqual({ activeVersionId: v2.id, publicMode: false, groupActivation: "MENTION_ONLY" });
      expect((await getPublicRepresentativeRuntime(rep.slug)).status).not.toBe("available");
      expect(await getRepresentativeRuntimeSetupSnapshot(rep.slug, v2.id)).toMatchObject({ groupActivation: "mention_only" });
      const draft = await save(true, "reply_or_mention");
      expect((await getPublicRepresentativeRuntime(rep.slug)).status).not.toBe("available");
      await release(draft.knowledgePackRevision, 2);
      expect(await getPublicRepresentativeRuntime(rep.slug)).toMatchObject({
        status: "available", setup: { groupActivation: "reply_or_mention" },
      });
      await activateRepresentativeVersion({ ...target, versionId: version.id, activatedBy: owner.id });
      expect(await read()).toEqual({ activeVersionId: version.id, publicMode: true, groupActivation: "ALWAYS" });
      expect(await getPublicRepresentativeRuntime(rep.slug)).toMatchObject({
        status: "available", setup: { groupActivation: "always" },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("preserves the current release when a historical version has a pending document", async () => {
    const { rep, owner, version, asset } = await publish(true);
    const target = { ownerId: owner.id, representativeSlug: rep.slug };
    const activate = () => activateRepresentativeVersion({ ...target, versionId: version.id, activatedBy: owner.id });
    const where = { id: asset!.id };
    vi.stubEnv("DELEGATE_WORKBENCH_PUBLICATION", "true");
    try {
      await prisma.knowledgeAsset.update({ where, data: { status: "READY" } });
      const pack = await prisma.knowledgePack.findUniqueOrThrow({ where: { representativeId: rep.id } });
      const draft = await saveRepresentativeChannelDraft(rep.slug, pack.revision,
        { publicMode: true, groupActivation: "mention_only" });
      const second = await publishRepresentativeVersion({
        ...target, publishedBy: owner.id, expectedRevision: draft.knowledgePackRevision, expectedLatestVersion: 1,
      });
      await prisma.knowledgeAsset.update({ where, data: { status: "PROCESSING" } });
      await expect(activate()).rejects.toThrow(WorkbenchPublicationConflict);
      const unchanged = await prisma.representative.findUniqueOrThrow({ where: { id: rep.id } });
      expect(unchanged.activeVersionId).toBe(second.id);
      expect(unchanged.groupActivation).toBe("MENTION_ONLY");
      await prisma.knowledgeAsset.update({ where, data: { status: "READY" } });
      await expect(activate()).resolves.toMatchObject({ id: version.id });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("pins approved document bytes before starting a binding-only index refresh", async () => {
    const { rep, version, asset } = await publish(true);
    const assetId = asset!.id;
    expect(await prisma.knowledgeAssetRepresentative.findFirst({ where: { representativeId: rep.id, assetId } }))
      .toMatchObject({ enabled: true, reviewStatus: "APPROVED", usageMode: "QA_SOURCE" });
    expect(await prisma.representativeVersionResource.findFirst({ where: { publishedVersionId: version.id, knowledgeAssetId: assetId } }))
      .toMatchObject({ safeText: asset!.extractedText, contentHash: asset!.checksum });
    expect(await prisma.knowledgeIngestionJob.findUnique({ where: { assetId } }))
      .toMatchObject({ status: "pending", checkpoint: { indexProtocol: "scoped", extracted: "yes" } });
    expect(await prisma.knowledgeAsset.findUnique({ where: { id: assetId } }))
      .toMatchObject({ status: "PROCESSING", processingVersion: 3 });

    // Exercise the real BEFORE INSERT guard while the live file is still
    // indexing. Only the external store is replaced with a receipt here.
    const job = await prisma.representativeContextSync.findFirstOrThrow({
      where: { representativeId: rep.id, requestedVersionId: version.id },
    });
    vi.stubEnv("OPENVIKING_ENABLED", "true");
    vi.stubEnv("OPENVIKING_RESOURCE_SYNC_ENABLED", "true");
    vi.stubEnv("OPENVIKING_PROVIDER", "openai");
    vi.stubEnv("OPENAI_API_KEY", "test-model-key");
    const result = await processRepresentativeOpenVikingSyncJob({
      jobId: job.id,
      syncDocument: async ({ document }) => ({
        remoteUri: document.uri,
        contentHash: createHash("sha256").update(document.content).digest("hex"),
      }),
    }).finally(() => vi.unstubAllEnvs());
    expect(result).toEqual({ processed: true, status: "succeeded" });
    expect(await prisma.publicKnowledgeProjectionItem.findFirst({
      where: { publishedVersionId: version.id, knowledgeAssetId: assetId },
    })).toMatchObject({ contentHash: asset!.checksum });
  });
  it("only shows a handoff with a real receipt and keeps repeated requests in one thread", async () => {
    const { owner, rep } = await publish();
    const { context, source, item } = await registeredRequestVisitor(rep);
    const inbox = () => listConversationInboxSnapshot(rep.slug, owner.id, owner.id);
    const handoff = () => requestServiceHandoffs(context, source.id, {
      overflow: false, items: [{ ...item, summary: "想和本人交流", ruleIds: ["human"] }],
    });
    expect((await handoff()).results[0]?.status).toBe("entitlement_required");
    expect((await inbox())?.pending).toHaveLength(0);
    await prisma.representative.update({ where: { id: rep.id }, data: { handoffAccessMode: "FREE" } });
    expect((await handoff()).results[0]?.status).toBe("created");
    await handoff();
    expect((await inbox())?.pending).toMatchObject([{ kind: "handoff", reason: "希望与你本人交流" }]);
  });
  it("does not transfer to the same operator twice or close an unfinished task on return", async () => {
    const { owner, rep } = await publish();
    await prisma.representative.update({ where: { id: rep.id }, data: { handoffAccessMode: "FREE" } });
    const { context, source, item } = await registeredRequestVisitor(rep);
    await requestServiceHandoffs(context, source.id, {
      overflow: false, items: [{ ...item, summary: "请本人处理", ruleIds: ["human"] }],
    });
    const receipt = await prisma.handoffRequest.findFirstOrThrow({ where: { representativeId: rep.id } });
    const conversationId = receipt.conversationId!;
    const input = { conversationId, representativeSlug: rep.slug, operatorId: owner.id, operatorName: "委托人" };
    const take = () => assignConversationOperator(input);
    const release = () => returnConversationToAi(input);
    const complete = () => completeInboxHandoff(rep.slug, conversationId, receipt.id, owner.id);
    const snapshot = () => listConversationInboxSnapshot(rep.slug, owner.id, owner.id);
    await expect(complete()).rejects.toThrow("请先接管");
    const [first, second] = await Promise.all([take(), take()]);
    expect(second.id).toBe(first.id);
    expect(await prisma.conversationAssignment.count({ where: { conversationId } })).toBe(1);
    await Promise.all([release(), release()]);
    expect(await prisma.conversationStateTransition.count({ where: { conversationId, reason: "operator_returned_to_ai" } })).toBe(1);
    expect((await snapshot())?.pending).toHaveLength(1);
    await take();
    await Promise.all([complete(), complete()]);
    expect((await snapshot())?.pending).toHaveLength(0);
    expect((await snapshot())?.handled).toHaveLength(1);
    expect(await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } }))
      .toMatchObject({ state: "HUMAN_ACTIVE", assignedOperatorId: owner.id });
    await release();
    expect((await snapshot())?.pending).toHaveLength(0);
  });

  it("shows confirmed applications only and delivers the owner decision exactly once", async () => {
    const { owner, rep, actor, version, rules } = await publish();
    const { context, source, item } = await registeredRequestVisitor(rep);
    const inbox = () => listConversationInboxSnapshot(rep.slug, owner.id, owner.id);
    const stamp = () => inboxListRevision(rep.slug, owner.id);
    const live = await readPublishedServiceBoundaries(rep.id, version.id);
    expect(resolveServiceBoundaryAction(live!, ["discount"])).toBe("approve");
    await setServiceBoundaryDraft(actor, { ...rules, boundaries: rules.boundaries.map(rule =>
      rule.id === "discount" ? { ...rule, action: "decline" } : rule) });
    expect(await readPublishedServiceBoundaries(rep.id, version.id)).toEqual(rules);
    const prep = await prepareInitialRequestTool(context, source.id, { overflow: false, items: [item] });
    expect((await inbox())?.pending).toEqual([]);
    const confirmed = await confirmInitialPreparation(context, { id: prep.id, revision: prep.revision });
    const before = await stamp();
    await publishConfirmedInitial(context, prep.id, confirmed.confirmationMessageId!);
    const submitted = await stamp();
    expect(submitted).not.toBe(before);
    const list = await inbox();
    expect(list?.pending).toHaveLength(1);
    const task = list!.pending[0]!;
    expect(task.boundary).toBe("特殊报价与折扣");
    const request = task.serviceRequest!;
    const respond = () => executeConversationRequestOperation({ actor, summarize: vi.fn(), generateOptions: vi.fn() },
      { operation: "select", id: request.id, selectedOptionId: "accept", text: "按申请执行" });
    await respond();
    await expect(respond()).rejects.toThrow("state_conflict");
    expect(await stamp()).not.toBe(submitted);
    const done = await inbox();
    expect(done?.pending).toEqual([]);
    expect(done?.handled).toMatchObject([{ id: task.id, status: "accept", reply: "按申请执行" }]);
    expect(await prisma.serviceRequestNotification.count({ where: { requestId: request.id } })).toBe(1);
    expect(await prisma.message.count({ where: { conversationId: context.conversationId, text: { contains: "按申请执行" } } })).toBe(1);
  });
  async function fixture() {
    const {owner, rep, version} = await publish();
    const audienceId = randomUUID(),
      identity = await prisma.audienceIdentity.create({
        data: { audienceKey: "web:" + audienceId },
      });
    const contact = await prisma.contact.create({
      data: {
        representativeId: rep.id,
        displayName: "来访者",
        audienceIdentityId: identity.id,
      },
    });
    const chat = await prisma.conversation.create({
      data: {
        representativeId: rep.id,
        contactId: contact.id,
        audienceIdentityId: identity.id,
        sourceChannel: "web",
        channel: "PRIVATE_CHAT",
        channelThreadId: buildWebConversationThreadId(audienceId),
        episodes: {
          create: { sequence: 1, representativeVersionId: version.id },
        },
        channelBindings: {
          create: { kind: "WEB", externalConversationId: randomUUID() },
        },
      },
      include: { episodes: true },
    });
    const episodeId = chat.episodes[0]!.id;
    const act = (a: Parameters<typeof performInboxAction>[3]) =>
      performInboxAction(rep.slug, chat.id, owner.id, a);
    const history = () =>
      getPublicConversationHistory({
        representativeSlug: rep.slug,
        audienceIdentityId: identity.id,
        audienceId,
      });
    return { owner, rep, chat, episodeId, act, history };
  }
  it("preserves original replies, isolates private suggestions and pins each notice to its revision", async () => {
    const { owner, rep, chat, episodeId, act, history } = await fixture();
    const target = await prisma.message.create({
      data: {
        conversationId: chat.id,
        episodeId,
        senderType: "REPRESENTATIVE",
        deliveryStatus: "SENT",
        text: "有效期七天",
      },
    });
    const suggestion = {
      action: "suggestion" as const,
      messageId: target.id,
      revision: 0,
      requestKey: randomUUID(),
      text: "",
      note: "内部建议不要公开",
    };
    await act(suggestion);
    expect(JSON.stringify(await history())).not.toContain(suggestion.note);
    expect(
      await prisma.message.count({ where: { conversationId: chat.id } }),
    ).toBe(1);
    const fix = {
      action: "correction" as const,
      messageId: target.id,
      revision: 0,
      requestKey: randomUUID(),
      text: "有效期三十天",
      note: "此处已更新",
    };
    await expect(
      performInboxAction(rep.slug, chat.id, "other", fix),
    ).rejects.toThrow();
    await expect(act({ ...fix, text: target.text! })).rejects.toThrow();
    const [a, b] = await Promise.all([act(fix), act(fix)]);
    expect(a.id).toBe(b.id);
    await expect(
      act({ ...fix, text: "过期草稿", requestKey: randomUUID() }),
    ).rejects.toThrow("刚刚更新");
    await act({
      ...fix,
      revision: 1,
      text: "有效期六十天",
      requestKey: randomUUID(),
    });
    const pub = await history();
    expect(pub.messages).toHaveLength(3);
    expect(pub.messages.find((m) => m.id === target.id)).toMatchObject({
      text: "有效期六十天",
      corrected: true,
    });
    expect(
      pub.messages
        .filter((m) => m.correctionNotice)
        .map((m) => m.correctionNotice),
    ).toMatchObject([
      { sequence: 1, before: "有效期七天", after: "有效期三十天" },
      { sequence: 2, before: "有效期三十天", after: "有效期六十天" },
    ]);
    expect(JSON.stringify(pub)).not.toContain(suggestion.note);
    const detail = await getConversationDetailSnapshot(
      rep.slug,
      chat.id,
      owner.id,
    );
    expect(
      detail?.messages.find((m) => m.id === target.id)?.feedback,
    ).toHaveLength(3);
    expect(
      (await prisma.message.findUniqueOrThrow({ where: { id: target.id } }))
        .text,
    ).toBe("有效期七天");
    await prisma.message.update({
      where: { id: target.id },
      data: { redactedAt: new Date() },
    });
    expect(JSON.stringify(await history())).not.toContain("有效期");
  });
  it("keeps approvals and commercial leads independent of conversation control", async () => {
    const { rep, owner, chat, episodeId, act, history } = await fixture();
    const inbound = (text: string) =>
      acceptInboundConversationMessage({
        conversationId: chat.id,
        representativeSlug: rep.slug,
        channel: "web",
        text,
        clientMessageId: randomUUID(),
        queueGeneration: false,
      });
    const inbox = () => listConversationInboxSnapshot(rep.slug, owner.id, owner.id);
    await inbound("普通价格是多少？");
    const cursor = (await inbox())!.conversations[0]!.readCursor!;
    await inbound("我们需要团队培训");
    expect(await findConversationsContainingMessage(rep.slug, owner.id, "普通价格")).toEqual([chat.id]);
    expect(await findConversationsContainingMessage(rep.slug, randomUUID(), "普通价格")).toEqual([]);
    const read = (readCursor: string) => markConversationRead({
      conversationId: chat.id, representativeSlug: rep.slug, operatorId: owner.id, readCursor,
    });
    expect((await read(cursor)).readAt).toBeNull();
    const updated = (await inbox())!;
    expect(updated.metrics.unread).toBeGreaterThan(0);
    await read(updated.conversations[0]!.readCursor!);
    expect((await inbox())?.metrics.unread).toBe(0);
    const lead = await prisma.lead.findFirstOrThrow({
      where: { conversationId: chat.id },
    });
    expect(lead.evidenceMessageId).toBeTruthy();
    expect(
      await prisma.inboxTask.count({ where: { conversationId: chat.id } }),
    ).toBe(0);
    const promo = { action: "promote" as const, leadId: lead.id };
    expect(
      (await Promise.all([act(promo), act(promo)])).map((r) => r.id)[0],
    ).toBe((await act(promo)).id);
    await act({ action: "ignore", leadId: lead.id });
    expect((await inbox())?.metrics.activeLeads).toBe(0);
    await act({ action: "restore", leadId: lead.id });
    expect((await inbox())?.metrics.activeLeads).toBe(1);
    expect(
      await prisma.handoffRequest.count({ where: { conversationId: chat.id } }),
    ).toBe(0);
    const request = await prisma.message.create({
      data: {
        conversationId: chat.id,
        episodeId,
        senderType: "AUDIENCE",
        text: "下周培训能给八折吗？",
        deliveryStatus: "SENT",
      },
    });
    const make = (ruleId: string) =>
      recordWorkbenchApproval({
        conversationId: chat.id,
        messageId: request.id,
        ruleId,
      });
    await expect(make("human")).rejects.toThrow();
    const id = await make("discount");
    expect(await make("discount")).toBe(id);
    const appointment = await make("appointment");
    const decide = {
      action: "decide" as const,
      taskId: id,
      outcome: "accept" as const,
      text: "本次培训可以按八折结算。",
    };
    await Promise.all([act(decide), act(decide)]);
    await expect(act({ ...decide, outcome: "decline" })).rejects.toThrow(
      "已由委托人处理",
    );
    await act({
      action: "decide",
      taskId: appointment,
      outcome: "decline",
      text: "这周无法安排会议。",
    });
    const snap = await listConversationInboxSnapshot(
      rep.slug,
      owner.id,
      owner.id,
    );
    expect(snap?.handled?.map((t) => t.status).sort()).toEqual([
      "accept",
      "decline",
    ]);
    expect(snap?.pending.map((t) => t.kind)).toEqual(["lead"]);
    expect(snap?.leads[0]?.evidence?.text).toBe("我们需要团队培训");
    expect(
      (await history()).messages
        .filter((m) => m.senderType === "operator")
        .map((m) => m.text),
    ).toEqual([decide.text, "这周无法安排会议。"]);
    expect(
      await prisma.conversationAssignment.count({
        where: { conversationId: chat.id },
      }),
    ).toBe(0);
    expect(
      await prisma.conversation.findUniqueOrThrow({ where: { id: chat.id } }),
    ).toMatchObject({ state: chat.state });
  });
});
