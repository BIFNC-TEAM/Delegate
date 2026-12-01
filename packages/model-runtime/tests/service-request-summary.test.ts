import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { serviceRequestBusinessText } from "@delegate/domain/service-request-content";
const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../src/config", () => ({ resolveModelRuntimeEnv: () => ({ state: "ready" }), resolveProviderAttemptOrder: () => ["openai"] }));
vi.mock("../src/v2/provider", () => ({ resolveV2ModelEnv: () => ({}) }));
vi.mock("../src/faq/provider", () => ({ callProvider: mocks.call }));
import { summarizeServiceRequest, serviceRequestSummaryFromTurns } from "../src/service-request-summary";
beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.restoreAllMocks());
const input = { chain: [{ content: "申请商品a八折。规则：预约；规则：优惠；规则：范围。", ruleIds: ["appointment", "discount", "scope"] }], question: "最低9折", reply: { selectedOptionLabel: "同意" }, rules: { version: 1, boundaries: ["appointment", "discount", "scope"].map(id => ({ id, action: "approve", request: "" })) } };
it("removes only standalone internal classifications, preserving actual business rules and constraints", () => {
  expect(serviceRequestBusinessText("访客接受商品a九折。规则：预约；规则：优惠；规则：范围。")).toBe("访客接受商品a九折。");
  const business = "优惠规则：满200减30；规则：不接受退款。范围：仅商品a。";
  expect(serviceRequestBusinessText(business)).toBe(business);
});
it("separates classification inputs and returns business-only body without changing ruleIds", async () => {
  mocks.call.mockResolvedValue({ replyText: JSON.stringify({ turns: [{ speaker: "visitor", text: "访客申请商品a八折。" }, { speaker: "owner", text: "最低9折。" }, { speaker: "visitor", text: "访客重新申请商品a九折。规则：优惠。" }], summary: "商品a九折。规则：优惠。", ruleIds: ["discount"] }), completion: { status: "complete" } });
  const result = await summarizeServiceRequest(input);
  expect(result).toEqual({ content: "Q: 访客申请商品a八折。\n\nA: 最低9折。\n\nQ: 访客重新申请商品a九折。", summary: "商品a九折。", ruleIds: ["discount"] });
  const prompt = mocks.call.mock.calls[0]![2];
  const data = JSON.parse(prompt.input);
  expect(data.businessHistory[0]).toEqual({ content: "申请商品a八折。" });
  expect(data.internalClassification).toContainEqual({ id: "discount", description: "价格优惠或折扣", action: "approve" });
  expect(prompt.instructions).toContain("不能枚举所有允许审批的类别");
});
it("renders several actual rounds once and ends with the latest complete visitor request", () => {
  const value = { turns: [
    { speaker: "visitor", text: "访客申请商品b优惠9折" }, { speaker: "owner", text: "最高95折" }, { speaker: "visitor", text: "访客重新申请商品b优惠95折" },
    { speaker: "owner", text: "仅限基础款" }, { speaker: "visitor", text: "访客重新申请商品b基础款优惠95折" },
  ], summary: "商品b基础款95折", ruleIds: ["discount"] };
  expect(serviceRequestSummaryFromTurns(value).content).toBe("Q: 访客申请商品b优惠9折\n\nA: 最高95折\n\nQ: 访客重新申请商品b优惠95折\n\nA: 仅限基础款\n\nQ: 访客重新申请商品b基础款优惠95折");
});
it("rejects swapped roles, nonalternating turns, flat paragraphs and a bare agreement as current request", () => {
  const base = { summary: "商品b95折", ruleIds: ["discount"] };
  expect(() => serviceRequestSummaryFromTurns({ ...base, content: "此前申请9折，owner最高95折，访客同意。" })).toThrow();
  expect(() => serviceRequestSummaryFromTurns({ ...base, turns: [{ speaker: "owner", text: "访客申请9折" }, { speaker: "visitor", text: "最高95折" }, { speaker: "visitor", text: "商品b95折" }] })).toThrow("invalid_summary_turns");
  expect(() => serviceRequestSummaryFromTurns({ ...base, turns: [{ speaker: "visitor", text: "申请9折" }, { speaker: "owner", text: "最高95折" }, { speaker: "visitor", text: "访客回复同意" }] })).toThrow("incomplete_current_request");
});
it("does not accept unknown classification or an empty body after removing metadata", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  mocks.call.mockResolvedValue({ replyText: JSON.stringify({ content: "规则：优惠。", summary: "规则：优惠。", ruleIds: ["discount"] }), completion: { status: "complete" } });
  await expect(summarizeServiceRequest(input)).rejects.toThrow("request_summary_unavailable");
  mocks.call.mockResolvedValue({ replyText: JSON.stringify({ turns: [{ speaker: "visitor", text: "申请8折" }, { speaker: "owner", text: "最低9折" }, { speaker: "visitor", text: "访客重新申请商品a9折" }], summary: "九折", ruleIds: ["forged"] }), completion: { status: "complete" } });
  await expect(summarizeServiceRequest(input)).rejects.toThrow("request_summary_unavailable");
});
