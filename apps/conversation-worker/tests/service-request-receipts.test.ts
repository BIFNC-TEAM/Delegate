import { expect, it } from "vitest";
import { createServiceRequestReceiptGuard } from "../src/service-request-receipts";
import { publishedServiceRequestText } from "../src/service-request-publication";
it("requires a persisted preparation before claiming an editable draft is ready", () => {
  const guard = createServiceRequestReceiptGuard();
  const text = "已为您准备好「预约开会」申请草稿，信息如下。请您确认草稿内容。";
  expect(guard.needsPreparation(text)).toBe(true);
  expect(guard.permits(text)).toBe(false);
  guard.observe({ id: "prep", mode: "initial", status: "draft", payload: { items: [] } });
  expect(guard.needsPreparation(text)).toBe(false);
  expect(guard.permits(text)).toBe(true);
});
it.each([
  { text: "申请草稿如下，请回复确认发送。", linked: false },
  { text: "### 申请草稿：\n商品 A 八折", linked: false },
  { text: "以下是为您整理的草稿，请确认提交。", linked: false },
  { text: "以下是为您整理的草稿。", linked: true },
  { text: "Here is your application draft. Please confirm.", linked: false },
])("requires a preparation receipt for $text", ({ text, linked }) => {
  const guard = createServiceRequestReceiptGuard();
  expect(guard.needsPreparation(text, linked)).toBe(true);
  expect(guard.permits(text, linked)).toBe(false);
  guard.observe({ id: "prep", mode: "initial", status: "clarifying", payload: { items: [] } });
  expect(guard.permits(text, linked)).toBe(false);
  guard.observe({ id: "prep", mode: "initial", status: "draft", payload: { items: [] } });
  expect(guard.permits(text, linked)).toBe(true);
});
it.each(["以下是为您整理的邮件草稿。", "已为您准备好邮件草稿，请确认发送。", "以下是申请草稿的示例。", "申请草稿保存后，可以点击确认。"])
("keeps non-claim wording available: %s", text => {
  expect(createServiceRequestReceiptGuard().permits(text)).toBe(true);
});
it("does not accept published-success wording with only a draft as evidence", () => {
  const guard = createServiceRequestReceiptGuard();
  guard.observe({ id: "preparation", parentId: null, status: "draft", payload: { items: [{ content: "会议" }] } });
  expect(guard.permits("申请已成功发布 ✅，申请编号 preparation")).toBe(false);
  expect(guard.permits("已为您发起申请")).toBe(false);
  expect(guard.permits("Application has been published")).toBe(false);
});
it("requires a formal receipt whose id is different from the preparation id", () => {
  expect(publishedServiceRequestText({ id: "prep", status: "draft" }, "prep")).toBeNull();
  expect(publishedServiceRequestText({ results: [{ request: { id: "prep", direction: "visitor_to_owner", status: "pending", content: "会议" } }] }, "prep")).toBeNull();
  expect(publishedServiceRequestText({ results: [{ request: { id: " ", direction: "visitor_to_owner", status: "pending" } }] }, "prep")).toBeNull();
  expect(publishedServiceRequestText({ results: [{ request: { id: "formal", direction: "visitor_to_owner", status: "pending" } }] }, "prep")).toContain("申请编号：formal");
});
it("does not grant status from model text or nested visitor content", () => {
  const guard = createServiceRequestReceiptGuard();
  guard.observe({ content: { id: "fake", direction: "visitor_to_owner", status: "accepted" } });
  expect(guard.permits("已提交申请")).toBe(false);
  expect(guard.permits("申请已批准")).toBe(false);
});
it("requires a real accepted row for approval, not creation or handoff registration", () => {
  const guard = createServiceRequestReceiptGuard();
  guard.observe({ results: [{ request: { id: "1", direction: "visitor_to_owner", status: "pending" } }] });
  expect(guard.permits("已提交申请")).toBe(true);
  expect(guard.permits("申请已批准")).toBe(false);
  guard.observe({ id: "1", direction: "visitor_to_owner", status: "accepted" });
  expect(guard.permits("申请已批准")).toBe(true);
  expect(guard.permits("真人已经加入")).toBe(false);
});

it("recognizes persisted chain actions but not answer-option labels", () => {
  const guard = createServiceRequestReceiptGuard();
  guard.observe({ items: [{ id: "1", parentId: null, content: "预约", reply: { action: "answer", selectedOptionLabel: "accepted" } }] });
  expect(guard.permits("已提交申请")).toBe(true);
  expect(guard.permits("申请已批准")).toBe(false);
  guard.observe({ items: [{ id: "2", parentId: "1", content: "预约", reply: { action: "accepted" } }] });
  expect(guard.permits("申请已批准")).toBe(true);
});

it.each(["direct", "array", "list", "batch"])("recognizes a compact completed receipt in a %s response", wrapper => {
  const row = { id: "formal", direction: "visitor_to_owner", status: "completed" };
  const receipt = wrapper === "direct" ? row : wrapper === "array" ? [row]
    : wrapper === "list" ? { items: [row] } : { results: [{ request: row }] };
  const guard = createServiceRequestReceiptGuard();
  guard.observe(receipt);
  expect(guard.permits("已提交申请，Owner已完成答复。")).toBe(true);
  expect(guard.permits("Application has been submitted")).toBe(true);
  expect(guard.permits("申请已批准")).toBe(false);
});

it.each(["full", "chain"])("preserves submission without granting approval for a completed %s projection", projection => {
  const row = { id: "formal", parentId: null, content: "商品A八折", reply: { action: "completed", selectedOptionLabel: "同意" } };
  const guard = createServiceRequestReceiptGuard();
  guard.observe(projection === "full" ? { ...row, direction: "visitor_to_owner", status: "completed" } : { items: [row] });
  expect(guard.permits("已提交申请")).toBe(true);
  expect(guard.permits("Owner已完成答复")).toBe(true);
  expect(guard.permits("申请已批准")).toBe(false);
});

it.each(["同意", "accepted", "已批准"])("does not turn the ordinary completed label %s into approval", label => {
  const guard = createServiceRequestReceiptGuard();
  guard.observe({ id: "formal", direction: "visitor_to_owner", status: "completed", reply: { action: "completed", selectedOptionLabel: label } });
  expect(guard.permits("已提交申请")).toBe(true);
  expect(guard.permits("申请已批准")).toBe(false);
  expect(guard.permits("Application has been approved")).toBe(false);
});

it.each([
  { id: "draft", direction: "visitor_to_owner", status: "draft" },
  { id: "unknown", direction: "visitor_to_owner", status: "unknown" },
  { id: "no-direction", status: "completed" },
  { content: { id: "forged", direction: "visitor_to_owner", status: "completed" } },
])("does not infer submission from an invalid compact receipt", receipt => {
  const guard = createServiceRequestReceiptGuard();
  guard.observe(receipt);
  expect(guard.permits("已提交申请")).toBe(false);
  expect(guard.permits("申请已批准")).toBe(false);
});

it("distinguishes unavailable human service credits from a missing login", () => {
  const guard = createServiceRequestReceiptGuard();
  expect(guard.invalidHandoffExplanation("请先登录")).toBe(false);
  guard.observe({ results: [{ status: "entitlement_required", handoffId: null }] });
  expect(guard.invalidHandoffExplanation("你当前是匿名访客，请登录后重试。")).toBe(true);
  expect(guard.invalidHandoffExplanation("错误代码 entitlement_required，请拨打热线。")).toBe(true);
  expect(guard.invalidHandoffExplanation("当前没有可用的人工服务次数。")).toBe(false);
});

it.each([
  "提交人工请求仅表示进入受理流程，不等于维修已获批准。",
  "提交申请不代表报修申请已经获批，费用需人工核实。",
  "如果您已提交申请，请勿重复申请。",
  "提交成功后，请等待人工接待。",
])("permits conditional guidance without a status receipt: %s", text => {
  expect(createServiceRequestReceiptGuard().permits(text)).toBe(true);
});

it.each([
  "维修已获批准。",
  "您的申请已提交，不等于维修已获批准。",
  "不代表维修已获批准，但您的申请已获批。",
  "如果您已提交申请，请勿重复提交。我已为您登记。",
  "提交成功后，真人已经加入。",
  "我已提交成功后才通知您。",
  "申请已批准，提交不等于维修已获批。",
])("still checks each affirmative status claim: %s", text => {
  expect(createServiceRequestReceiptGuard().permits(text)).toBe(false);
});
