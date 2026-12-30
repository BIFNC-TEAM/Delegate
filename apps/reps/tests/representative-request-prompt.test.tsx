import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RequestPromptCard, requestPromptTargets, acknowledgeRequestPrompt, requestPromptIsOpen } from "../app/reps/[slug]/representative-request-prompt";

import { PreparationEditor } from "@delegate/web-ui/service-request-controls";

type Snapshot = Parameters<typeof requestPromptTargets>[0];
const draft: Snapshot["preparations"][number] = {
  id: "prep", revision: 4, mode: "initial", status: "draft", parentId: null, expiresAt: "2099-01-01T00:00:00Z",
  payload: { items: [{ itemId: "one", content: "商品a八折申请", summary: "八折", ruleIds: ["discount"], options: [{ id: "accept", label: "同意", action: "accept" }, { id: "reject", label: "拒绝", action: "reject" }, { id: "other", label: "其他", action: "other" }] }] },
};
const question: Snapshot["requests"]["items"][number] = {
  id: "question", parentId: "original", direction: "owner_to_visitor", status: "pending", content: "是否接受九折？", summary: "补问", createdAt: "2026-11-30T03:00:00Z", reply: null,
  options: [{ id: "yes", label: "接受九折", action: "continue" }, { id: "other", label: "其他", action: "other" }],
};
const perform = async () => undefined;
describe("original chat composer request prompt", () => {
  it("keeps the question and choices without duplicate headings or inert chain buttons", () => {
    const target = requestPromptTargets({ preparations: [], requests: { items: [question] } })[0]!;
    const html = renderToStaticMarkup(<RequestPromptCard target={target} busy={false} perform={perform} />);
    expect(html).toContain("是否接受九折？");
    expect(html).toContain("接受九折");
    expect(html).toContain('aria-label="回答创建者的问题"');
    expect(html).not.toContain("上一条申请");
    expect(html).not.toContain("<h3");
  });
  it.each(["failed", "pending", "held"] as const)("offers only safe recovery actions for %s clarification", state => {
    const target = requestPromptTargets({ preparations: [{ ...draft, status: "clarifying", clarificationState: state, payload: { ...draft.payload, awaitingAgent: true } }], requests: { items: [] } })[0]!;
    const html = renderToStaticMarkup(<RequestPromptCard target={target} busy={false} perform={perform} />);
    expect(html).toContain("取消准备");
    expect(html.includes(">重试整理</button>")).toBe(state === "failed");
    expect(html).not.toContain("提交补充信息");
    expect(target.compact).toBe(state !== "failed");
    if (state === "failed") expect(html).toContain('role="alert"');
  });
  it("replaces failure state immediately after a retry acknowledgement", () => {
    const p = { ...draft, status: "clarifying", clarificationState: "failed" as const, payload: { ...draft.payload, awaitingAgent: true } };
    const result = { ...p, revision: p.revision + 1, clarificationState: undefined };
    const next = acknowledgeRequestPrompt({ preparations: [p], requests: { items: [] } }, { operation: "retry_clarification", id: p.id }, result);
    expect(next.preparations[0]!.revision).toBe(result.revision);
    expect(requestPromptTargets(next)[0]!.compact).toBe(true);
    expect(next.preparations[0]!.clarificationState).toBe("pending");
    const acknowledgedKey = requestPromptTargets(next)[0]!.versionKey;
    const polled = { ...next, preparations: [{ ...result, clarificationState: "pending" as const }] };
    expect(requestPromptTargets(polled)[0]!.versionKey).toBe(acknowledgedKey);
    expect(requestPromptIsOpen(requestPromptTargets(polled)[0], new Set(), acknowledgedKey)).toBe(true);
  });
  it("offers draft preview and confirmation directly, without navigating to the request page", () => {
    const target = requestPromptTargets({ preparations: [draft], requests: { items: [] } })[0]!;
    const html = renderToStaticMarkup(<RequestPromptCard target={target} busy={false} perform={perform} />);
    expect(html).toContain("商品a八折申请"); expect(html).toContain("修改草稿"); expect(html).toContain("确认并发送申请");
    expect(html).not.toContain("href=");
  });
  it("renders clarification choices and free input in the same prompt", () => {
    const target = requestPromptTargets({ preparations: [{ ...draft, status: "clarifying", payload: { ...draft.payload, question: "哪个商品？", choices: [{ id: "a", label: "商品a" }, { id: "b", label: "商品b" }] } }], requests: { items: [] } })[0]!;
    const html = renderToStaticMarkup(<RequestPromptCard target={target} busy={false} perform={perform} />);
    expect(html).toContain("商品a</button>"); expect(html).toContain("商品b</button>"); expect(html).toContain("提交补充信息");
  });
  it("does not offer a second answer while the selected owner question already has a draft", () => {
    const targets = requestPromptTargets({ preparations: [{ ...draft, mode: "answer", parentId: question.id }], requests: { items: [question] } });
    expect(targets).toHaveLength(1); expect(targets[0]?.preparation?.parentId).toBe(question.id);
  });
  it("ignores legacy expiry and excludes published drafts and resolved or outgoing applications", () => {
    expect(requestPromptTargets({ preparations: [{ ...draft, expiresAt: "2000-01-01T00:00:00Z" }, { ...draft, id: "published", status: "published" }], requests: { items: [{ ...question, status: "disabled" }, { ...question, id: "outgoing", direction: "visitor_to_owner" }] } }).map(t => t.key)).toEqual(["preparation:prep"]);
  });
  it("keeps multiple questions as distinct explicit targets and supplies actual owner options", () => {
    const targets = requestPromptTargets({ preparations: [], requests: { items: [question, { ...question, id: "another" }] } });
    expect(new Set(targets.map(t => t.key)).size).toBe(2);
    const html = renderToStaticMarkup(<RequestPromptCard target={targets.find(t => t.request?.id === question.id)!} busy={false} perform={perform} />);
    expect(html).toContain("是否接受九折？"); expect(html).toContain("接受九折</button>"); expect(html).not.toContain("href=");
  });
  it("shrinks confirmed drafts into a publishing status rather than leaving confirmation controls", () => {
    const target = requestPromptTargets({ preparations: [{ ...draft, confirmationPending: true }], requests: { items: [] } })[0]!;
    const html = renderToStaticMarkup(<RequestPromptCard target={target} busy={false} perform={perform} />);
    expect(target.compact).toBe(true); expect(target.label).not.toContain("待确认");
    expect(html).toContain("正在提交申请"); expect(html).not.toContain("<button");
  });
  it("removes completed controls immediately after a successful acknowledgement, without waiting for polling", () => {
    const snapshot: Snapshot = { preparations: [draft], requests: { items: [question] } };
    const confirmed = acknowledgeRequestPrompt(snapshot, { operation: "confirm", id: draft.id }, { ...draft, confirmationPending: true });
    expect(requestPromptTargets(confirmed).find(t => t.preparation)?.compact).toBe(true);
    const answered = acknowledgeRequestPrompt(snapshot, { operation: "select", id: question.id }, { ...question, status: "rejected" });
    expect(requestPromptTargets(answered).some(t => t.request)).toBe(false);
    const published = acknowledgeRequestPrompt(snapshot, { operation: "confirm", id: draft.id }, { ...question, id: "published", direction: "visitor_to_owner" });
    expect(published.preparations[0]?.status).toBe("published");
    expect(requestPromptTargets(published).some(t => t.preparation?.id === draft.id)).toBe(false);
  });
  it("waits compactly after a clarification and recognizes the next question as a new interaction", () => {
    const clarification = { ...draft, status: "clarifying", payload: { ...draft.payload, question: "哪个商品？" } };
    const snapshot = { preparations: [clarification], requests: { items: [] } };
    const original = requestPromptTargets(snapshot)[0]!;
    const answered = acknowledgeRequestPrompt(snapshot, { operation: "clarify", id: draft.id }, { status: "accepted" });
    const waiting = requestPromptTargets(answered)[0]!;
    expect(waiting.compact).toBe(true);
    const next = requestPromptTargets({ ...snapshot, preparations: [{ ...draft, revision: draft.revision + 2 }] })[0]!;
    expect(next.compact).toBe(false); expect(next.versionKey).not.toBe(original.versionKey);
    expect(next.versionKey).not.toBe(waiting.versionKey);
    const collapsed = new Set([original.versionKey, waiting.versionKey]);
    expect(requestPromptIsOpen(original, collapsed, null)).toBe(false);
    expect(requestPromptIsOpen(waiting, collapsed, null)).toBe(false);
    expect(requestPromptIsOpen(next, collapsed, null)).toBe(true);
    expect(requestPromptIsOpen(waiting, collapsed, waiting.versionKey)).toBe(true);
  });
  it("keeps an unpublished failed confirmation compact and offers explicit recovery without claiming submission", () => {
    const target = requestPromptTargets({ preparations: [{ ...draft, publicationState: "failed" }], requests: { items: [] } })[0]!;
    expect(target.compact).toBe(true); expect(target.label).toBe("上次提交未完成");
    expect(requestPromptIsOpen(target, new Set(), null)).toBe(false);
    const html = renderToStaticMarkup(<RequestPromptCard target={target} busy={false} perform={perform} />);
    expect(html).toContain("重新检查草稿"); expect(html).toContain("取消此草稿"); expect(html).not.toContain("确认并发送申请");
  });
});

describe("shared request editing surfaces", () => {
  it("shows one editable reply, preserves both fixed options, and returns to preview before sending", () => {
    const html = renderToStaticMarkup(<PreparationEditor preparation={draft} busy={false}
      perform={perform} embedded onBack={() => undefined} />);
    expect(html.match(/<input /g)).toHaveLength(1);
    expect(html.match(/class="sr-remove"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="删除选项 同意"');
    expect(html).toContain("<span>拒绝</span>");
    expect(html).toContain("<span>其他</span>");
    expect(html).toContain("返回预览");
    expect(html).not.toContain("确认并发送申请");
    expect(html).not.toContain("<h2");
  });

  it("keeps independent confirmation in the owner workspace with localized fixed choices", () => {
    const html = renderToStaticMarkup(<PreparationEditor preparation={draft} busy={false}
      perform={perform} role="owner" locale="en" />);
    expect(html).toContain("Confirm and send request");
    expect(html).toContain("<span>Decline</span>");
    expect(html).toContain("<span>Other</span>");
    expect(html).not.toContain("Back to preview");
  });
});
