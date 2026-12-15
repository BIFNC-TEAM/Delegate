import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { defaultKnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import { prisma } from "../src/prisma";
import { createRepresentative } from "../src/representative-setup";
import {
  acceptInboundConversationMessage,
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
  async function fixture() {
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
    // Isolate the downstream contract from the separate, gated Agent boundary classifier.
    const version = await prisma.representativeVersion.create({
      data: {
        representativeId: rep.id,
        versionNumber: 1,
        snapshot: { knowledgeSettings: defaultKnowledgeSettings() },
      },
    });
    await prisma.representative.update({
      where: { id: rep.id },
      data: {
        activeVersionId: version.id,
        lifecycleState: "PUBLISHED",
        publicMode: true,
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
    await inbound("普通价格是多少？");
    await inbound("我们需要团队培训");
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
    await act({ action: "restore", leadId: lead.id });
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
