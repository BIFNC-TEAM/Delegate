import { describe, expect, it } from "vitest";
import type { ConversationInboxSnapshot as Inbox } from "@delegate/web-data";
import { inboxRows } from "../app/dashboard/workbench-inbox-list";

const contact = (id: string, unreadCount: number) => ({
  id,
  contactName: id,
  channel: "web" as const,
  state: "active",
  episodeState: "active" as const,
  isPaid: false,
  unreadCount,
  lastMessage: "你好",
  lastMessageAt: "2026-12-10T00:00:00Z",
  lastSenderType: "audience" as const,
  needsHuman: false,
});
const task = (id: string, conversationId: string) => ({
  id,
  conversationId,
  contactName: conversationId,
  summary: "跟进报价",
  reason: "访客请求",
  status: "open",
  createdAt: "2026-12-10T00:00:00Z",
  priority: 0,
});
const inbox: Inbox = {
  representative: {
    id: "r",
    slug: "1234567",
    displayName: "测试",
    timeZone: "UTC",
  },
  metrics: {
    unread: 4,
    humanActive: 1,
    needsHuman: 1,
    pending: 3,
    activeLeads: 1,
    failed: 0,
  },
  conversations: [
    contact("甲", 4),
    { ...contact("乙", 0), assignedOperatorName: "客服" },
  ],
  pending: [task("1", "甲"), task("2", "甲"), task("3", "乙")],
  handled: [task("4", "乙")],
  leads: [
    {
      id: "l",
      contactName: "乙",
      conversationId: "乙",
      handoffRequestId: "4",
      title: "项目",
      status: "following_up",
      kind: "合作",
      priority: 0,
      updatedAt: "2026-12-10T00:00:00Z",
    },
  ],
};
describe("会话与待处理", () => {
  it("同一会话两件待办分别列出，建议接管按会话计数且与搜索无关", () => {
    const r = inboxRows(
      inbox,
      "pending",
      "suggested",
      "active",
      "报价",
      new Set(),
    );
    expect(r.rows.map((r) => r.id)).toEqual(["1", "2"]);
    expect([...r.suggested]).toEqual(["甲"]);
    expect(
      inboxRows(inbox, "all", "all", "active", "不存在", new Set()).suggested
        .size,
    ).toBe(1);
  });
  it("会话可以按历史消息命中或事项标题找到", () => {
    expect(
      inboxRows(
        inbox,
        "all",
        "all",
        "active",
        "以前说过",
        new Set(["乙"]),
      ).rows.map((r) => r.id),
    ).toEqual(["乙"]);
    expect(
      inboxRows(inbox, "all", "unread", "active", "报价", new Set()).rows.map(
        (r) => r.id,
      ),
    ).toEqual(["甲"]);
  });
  it("处理完成的关联线索退出默认列表但可回看", () => {
    expect(
      inboxRows(inbox, "leads", "all", "active", "", new Set()).rows,
    ).toHaveLength(0);
    expect(
      inboxRows(inbox, "leads", "all", "all", "", new Set()).rows[0]?.id,
    ).toBe("l");
    expect(
      inboxRows(inbox, "handled", "all", "active", "", new Set()).rows[0]?.id,
    ).toBe("4");
  });
  it("C018 过期前缓存的会话摘要不能绕过服务端消息筛选，线索和事项仍可按标题查找", () => {
    for (const tab of ["all", "leads", "pending", "handled"] as const) {
      expect(inboxRows(inbox, tab, "all", "all", "你好", new Set()).rows).toEqual([]);
    }
    expect(inboxRows(inbox, "all", "all", "all", "你好", new Set(["甲"])).rows.map(r => r.id)).toEqual(["甲"]);
    expect(inboxRows(inbox, "leads", "all", "all", "项目", new Set()).rows.map(r => r.id)).toEqual(["l"]);
    expect(inboxRows(inbox, "handled", "all", "all", "报价", new Set()).rows.map(r => r.id)).toEqual(["4"]);
  });
});


it("仅按系统身份本地化列表摘要，搜索使用展示文本，其他人的相同正文保留原文", () => {
  const source = "The human operator returned this conversation to the digital representative.";
  const expected = "真人已结束接待，对外代理将继续回复。";
  const sample = { ...inbox, conversations: (["system","representative","audience","operator","tool"] as const)
    .map((sender) => ({ ...contact(sender, 0), lastMessage: source, lastSenderType: sender })) };
  const rows = (query: string, locale: "zh" | "en") =>
    inboxRows(sample, "all", "all", "active", query, new Set(), locale).rows;
  expect(rows("", "zh").map(row => row.summary)).toEqual([expected,source,source,source,source]);
  expect(rows("真人已结束", "zh").map(row => row.id)).toEqual(["system"]);
  expect(rows("", "en").every(row => row.summary === source)).toBe(true);
});
