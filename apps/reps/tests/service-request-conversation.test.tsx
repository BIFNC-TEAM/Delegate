import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ServiceRequestConversation } from "../../../packages/web-ui/src/service-request-workbench";
import { PublicChatText } from "../app/reps/[slug]/public-chat-text";

type Props = Parameters<typeof ServiceRequestConversation>[0];
const preparation: Props["preparations"][number] = {
  id: "prep", revision: 3, mode: "initial", status: "draft", parentId: null,
  expiresAt: "2099-01-01T00:00:00.000Z",
  payload: { items: [{ itemId: "one", content: "已修改的商品a八折申请", summary: "八折申请", ruleIds: ["discount"], options: [
    { id: "accept", label: "同意", action: "accept" }, { id: "reject", label: "拒绝", action: "reject" }, { id: "other", label: "其他", action: "other" },
  ] }] },
};
const draftMessages: Props["messages"] = [
  { id: "old-question", text: "哪个商品？", serviceRequest: { type: "clarification", preparationId: "prep" } },
  { id: "latest-draft", text: "原始草稿正文", serviceRequest: { type: "draft", preparationId: "prep" } },
  { id: "confirmation", role: "user", text: "确认发送", serviceRequest: { type: "confirmation", preparationId: "prep" } },
];
function render(extra: Partial<Props> = {}) {
  return renderToStaticMarkup(<ServiceRequestConversation messages={draftMessages} preparations={[preparation]} rows={[]} busy={false} perform={async () => undefined} select={() => undefined} {...extra} />);
}
describe("request conversation cards", () => {
  it.each(["zh", "en"] as const)("does not present an unverified confirmation as an unsent draft (%s)", locale => {
    const checking = { ...preparation, checkingConfirmation: true };
    const html = render({ locale, preparations: [checking] });
    expect(html).toContain(locale === "zh" ? "正在核对提交状态" : "Checking submission status");
    expect(html).toContain(preparation.payload.items[0]!.content);
    expect(html).not.toMatch(/尚未发送|not sent|<button|<textarea/i);
    expect(render({ locale, preparations: [{ ...preparation, confirmationPending: true }] })).not.toMatch(/尚未发送|not sent/i);
    expect(render({ locale, preparations: [preparation] })).toMatch(/尚未发送|not sent/i);
  });
  it("renders tables and authorized citation buttons only in ordinary representative replies", () => {
    const text = "**夜场**\n\n|片名|时长|\n|---|---|\n|短片|34 分钟|\n\n[详情](https://example.com/)\n\n<script>unsafe()</script>";
    const start = text.indexOf("34 分钟");
    const markup = render({
      messages: [
        { id: "answer", senderType: "representative", text, citationRanges: [{ id: "range", start, end: start + 5 }] },
        { id: "visitor", senderType: "audience", text: "**visitor**" },
        { id: "operator", senderType: "operator", text: "**operator**" },
        { id: "event", senderType: "representative", text: "**event**", serviceRequest: { type: "confirmation" } },
      ],
      renderReply: message => <PublicChatText messageId={message.id} representativeSlug="cinema"
        text={message.text} ranges={message.citationRanges} />,
    });
    expect(markup).toContain("<table>");
    expect(markup).toContain("<strong>夜场</strong>");
    expect(markup).toContain('data-citation-range="range"');
    expect(markup).not.toMatch(/https:\/\/example|<script|unsafe\(\)/);
    for (const name of ["visitor", "operator", "event"]) expect(markup).toContain(`**${name}**`);
  });

  it("keeps the current editor and confirmation inside the latest draft message, never the answer or older question", () => {
    const html = render();
    const old = html.slice(0, html.indexOf('data-message-id="latest-draft"'));
    const draft = html.slice(html.indexOf('data-message-id="latest-draft"'), html.indexOf('data-message-id="confirmation"'));
    const confirmation = html.slice(html.indexOf('data-message-id="confirmation"'));
    expect(old).not.toContain("<textarea"); expect(confirmation).not.toContain("<textarea");
    expect(draft).toContain("已修改的商品a八折申请"); expect(draft).toContain("确认并发送申请");
    expect(html.match(/确认并发送申请/g)).toHaveLength(1);
  });
  it("renders clarification choices and supplemental input together in the question message", () => {
    const html = render({ messages: [draftMessages[0]!], preparations: [{ ...preparation, status: "clarifying", payload: { ...preparation.payload, question: "哪个商品？", choices: [{ id: "a", label: "商品a" }, { id: "b", label: "商品b" }] } }] });
    expect(html).toContain("商品a</button>"); expect(html).toContain("商品b</button>"); expect(html).toContain("提交补充信息");
  });
  it("restores a published draft as read-only after refresh", () => {
    const html = render({ preparations: [{ ...preparation, status: "published" }] });
    expect(html).toContain("已发布"); expect(html).not.toContain("<textarea"); expect(html).not.toContain("确认并发送申请");
  });
  it("uses current business state to disable a historical owner question", () => {
    const request: Props["rows"][number] = { id: "question", parentId: "original", direction: "owner_to_visitor", status: "disabled", content: "是否接受九折？", summary: "九折", createdAt: "2026-11-30T03:00:00Z", reply: { selectedOptionLabel: "接受" }, options: [{ id: "yes", label: "接受九折", action: "continue" }] };
    const messages = [{ id: "question-message", text: "等待回答", serviceRequest: { type: "request", requestId: "question" } }];
    const html = render({ messages, preparations: [], rows: [request] });
    expect(html).toContain("是否接受九折？"); expect(html).toContain("历史申请 · 已失效"); expect(html).not.toContain("接受九折</button>");
    const pending = render({ messages, preparations: [], rows: [{ ...request, status: "pending", reply: null }] });
    expect(pending).toContain("接受九折</button>");
  });
  it("renders the business display field without changing the original request record", () => {
    const original = "商品a九折。规则：预约；规则：优惠；规则：范围。";
    const row: Props["rows"][number] = { id: "clean-display", parentId: null, direction: "visitor_to_owner", status: "accepted", content: original, displayContent: "商品a九折。", summary: "九折", options: [], reply: null, createdAt: "2026-11-30T03:00:00Z" };
    const html = render({ messages: [{ id: "event", text: "已提交", serviceRequest: { type: "request", requestId: row.id } }], preparations: [], rows: [row] });
    expect(html).toContain("商品a九折。"); expect(html).not.toContain("规则：预约");
    expect(row.content).toBe(original);
  });
});
