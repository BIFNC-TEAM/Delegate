import { expect, it } from "vitest";
import { createServiceRequestReceiptGuard } from "../src/service-request-receipts";
import { publishedServiceRequestText } from "../src/service-request-publication";
it.each(["目前已发布的资料没有签到时间。", "按已经发布的说明，无法确认签到卡的样式。", "我在已发布的公开材料中没有查到。",
  "按已发布的说明，包场需提前三天提交申请。", "根据已发布的资料，签到处可以现场登记。", "已发布的说明没有提到申请截止时间。",
  "我查阅了已发布的《青屿夜场执行手册》，这两个问题依照已发布说明无法确认。",
  "我查过已发布的三份资料，没有找到签到桌的开放时间。", "已发布的《执行手册》中没有写明。"])(
  "allows factual references to published material without a submission receipt: %s", text => {
    expect(createServiceRequestReceiptGuard().permits(text)).toBe(true);
  });
it.each(["申请已发布。", "已发布的申请请查看详情。", "你委托发布的资料已发布。", "已发布的资料里没有地址，已为你发起申请。", "按已发布的说明，申请已批准。",
  "下面是我已发布的资料申请，编号 001。", "你的申请属于我已发布的内容。", "这是我已发布的资料。", "代您已发布的说明见下方。",
  "我已发布的《场地申请》已经获批。", "已发布的《联办申请》见下方。", "已发布的《说明》里没有写，我已发布你的申请。",
  "你的申请处理好了，已发布《周六包场》，请在申请记录查看。", "已发布《周六包场》，申请编号 001。", "现在已发布《周六包场》，申请编号001。"])(
  "still checks independent unverified claims: %s", text => {
    expect(createServiceRequestReceiptGuard().permits(text)).toBe(false);
  });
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
  "根据已发布的资料，如果您已提交申请，请耐心等待。提交不代表维修已获批。",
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
  "按已发布的说明，提交不等于维修已获批。但您的申请已经批准。",
  "我已提交成功后才通知您。",
  "申请已批准，提交不等于维修已获批。",
])("still checks each affirmative status claim: %s", text => {
  expect(createServiceRequestReceiptGuard().permits(text)).toBe(false);
});
