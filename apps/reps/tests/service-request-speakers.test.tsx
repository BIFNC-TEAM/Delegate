import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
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
it("renders owner and visitor request details with opposite relative labels", () => {
  const render = (role: "owner" | "visitor") => renderToStaticMarkup(<RequestDetail row={row} role={role} canAct={false} busy={false} perform={async () => null} rows={[row]} select={() => undefined} />);
  expect(render("owner")).toContain(owner);
  expect(render("visitor")).toContain(visitor);
});
it("uses visitor perspective in the chat draft preview and correct perspective in both draft editors", () => {
  const preview = renderToStaticMarkup(<RequestPromptCard target={{ key: "preparation:p", versionKey: "p:1", label: "草稿", compact: false, preparation }} busy={false} perform={async () => null} />);
  expect(preview).toContain(visitor);
  expect(renderToStaticMarkup(<PreparationEditor preparation={preparation} role="visitor" busy={false} perform={async () => null} />)).toContain(visitor);
  expect(renderToStaticMarkup(<PreparationEditor preparation={preparation} role="owner" busy={false} perform={async () => null} />)).toContain(owner);
});
