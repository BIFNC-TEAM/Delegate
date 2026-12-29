import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { requestNoticeText } from "../../../packages/web-ui/src/service-request-workbench";
import { requestConversationDisplay, requestConversationCanonical, RequestDetail, PreparationEditor, type Preparation, type RequestRow } from "../../../packages/web-ui/src/service-request-controls";
import { RequestPromptCard } from "../app/reps/[slug]/representative-request-prompt";
const raw = "Q: 访客申请商品b优惠9折\n\nA: 商品b最高95折，是否接受？\n\nQ: 访客重新申请商品b优惠95折";
const names = { visitorName: "一二三四五六七八九", ownerName: "陈老师" };
const owner = "一二三四五六七八: 访客申请商品b优惠9折\n\n我: 商品b最高95折，是否接受？\n\n一二三四五六七八: 访客重新申请商品b优惠95折";
const visitor = "我: 访客申请商品b优惠9折\n\n陈老师: 商品b最高95折，是否接受？\n\n我: 访客重新申请商品b优惠95折";
it("formats the same stable Q/A according to the actual viewer", () => {
  expect(requestConversationDisplay(raw, "owner", names)).toBe(owner);
  expect(requestConversationDisplay(raw, "visitor", names)).toBe(visitor);
  expect(requestConversationCanonical(owner, "owner", names)).toBe(raw);
  expect(requestConversationCanonical(visitor, "visitor", names)).toBe(raw);
});
it("handles missing names, Unicode truncation and ordinary text conservatively", () => {
  expect(requestConversationDisplay(raw, "visitor")).toContain("owner: 商品b");
  expect(requestConversationDisplay(raw, "owner")).toMatch(/^访客:/);
  expect(requestConversationDisplay(raw, "owner", { visitorName: "😀一二三四五六七八" })).toMatch(/^😀一二三四五六七:/);
  expect(requestConversationDisplay("Q: ordinary question", "visitor", names)).toBe("Q: ordinary question");
  expect(requestConversationCanonical("访客自己编辑的自由文本", "visitor", names)).toBe("访客自己编辑的自由文本");
});
it("shows the prior fixed-owner transcript correctly to visitors without rewriting it", () => {
  expect(requestConversationDisplay(owner, "visitor", names)).toBe(visitor);
  expect(requestConversationDisplay(owner, "owner", names)).toBe(owner);
});
const item = { itemId: "1", content: raw, summary: "95折", ruleIds: ["discount"], options: [] };
const preparation: Preparation = { ...names, id: "p", revision: 1, status: "draft", mode: "answer", parentId: "parent", payload: { items: [item] } };
const row: RequestRow = { ...names, id: "r", direction: "visitor_to_owner", status: "pending", parentId: null, content: raw, summary: "95折", options: [], createdAt: "2026-11-30T00:00:00Z", reply: null };
it("does not attribute a save or an outdated progress notice to another request", () => {
  const notice = { requestId: "r", text: "Saved" };
  expect(requestNoticeText(notice, "r", [])).toBe("Saved");
  expect(requestNoticeText(notice, "next", [])).toBe("");
  const pending = { ...notice, confirmationId: preparation.id };
  expect(requestNoticeText(pending, "r", [{ ...preparation, confirmationPending: true }])).toBe("Saved");
  expect(requestNoticeText(pending, "r", [])).toBe("");
  const clarifying = { ...notice, clarificationId: preparation.id };
  expect(requestNoticeText(clarifying, "r", [{ ...preparation, status: "clarifying", payload: { items: [], awaitingAgent: true } }])).toBe("Saved");
  expect(requestNoticeText(clarifying, "r", [preparation])).toBe("");
});
it("clears an intake notice after a reply, including an unsuccessful preparation", () => {
  const notice = { requestId: undefined, text: "Waiting", intakeMessageId: "sent" };
  const messages = [{ id: "before", senderType: "representative", text: "Old" }, { id: "sent", role: "user", text: "New" }];
  expect(requestNoticeText(notice, undefined, [], messages)).toBe("Waiting");
  expect(requestNoticeText(notice, undefined, [], [...messages, { id: "result", senderType: "system", text: "Failed" }])).toBe("");
});
it("renders owner and visitor request details with opposite relative labels", () => {
  const render = (role: "owner" | "visitor") => renderToStaticMarkup(<RequestDetail row={row} role={role} canAct={false} busy={false} perform={async () => null} rows={[row]} select={() => undefined} />);
  expect(render("owner")).toContain(owner);
  expect(render("visitor")).toContain(visitor);
});
it("labels a pending owner question for the actual recipient while an answer draft is open", () => {
  const question = { ...row, direction: "owner_to_visitor" };
  const render = (role: "owner" | "visitor", locale: "zh" | "en") => renderToStaticMarkup(
    <RequestDetail row={question} role={role} locale={locale} canAct={false} busy={false} perform={async () => null} rows={[question]} select={() => undefined} />
  );
  expect(render("visitor", "zh")).toContain("请检查并发送你的补充回复");
  expect(render("visitor", "zh")).not.toContain("等待对方回复");
  expect(render("owner", "zh")).toContain("向访客补问");
  expect(render("owner", "zh")).toContain("等待对方回复");
  expect(render("visitor", "en")).toContain("Review and send your reply");
  expect(render("owner", "en")).toContain("Question for the visitor");
});
it.each(["follow_up", "answer", "unknown_internal_code"])("never prints raw reply actions in history: %s", action => {
  const archived = { ...row, status: "disabled", reply: { action, text: "现场设备齐全吗？" } };
  const render = (locale: "zh" | "en") => renderToStaticMarkup(
    <RequestDetail row={archived} role="visitor" locale={locale} canAct={false} busy={false} perform={async () => null} rows={[archived]} select={() => undefined} />
  );
  const html = render("zh");
  expect(html).not.toContain(action);
  expect(html).toContain("现场设备齐全吗？");
  if (action === "follow_up") {
    expect(html).toContain("补问");
    expect(render("en")).toContain("Follow-up question");
  }
});
it("uses visitor perspective in the chat draft preview and correct perspective in both draft editors", () => {
  const preview = renderToStaticMarkup(<RequestPromptCard target={{ key: "preparation:p", versionKey: "p:1", label: "草稿", compact: false, preparation }} busy={false} perform={async () => null} />);
  expect(preview).toContain(visitor);
  expect(renderToStaticMarkup(<PreparationEditor preparation={preparation} role="visitor" busy={false} perform={async () => null} />)).toContain(visitor);
  expect(renderToStaticMarkup(<PreparationEditor preparation={preparation} role="owner" busy={false} perform={async () => null} />)).toContain(owner);
});
