import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { serviceRequestBusinessText } from "@delegate/domain/service-request-content";
const mocks = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../src/config", () => ({ resolveModelRuntimeEnv: () => ({ state: "ready" }), resolveProviderAttemptOrder: () => ["openai"] }));
vi.mock("../src/v2/provider", () => ({ resolveV2ModelEnv: () => ({}) }));
vi.mock("../src/faq/provider", () => ({ callProvider: mocks.call }));
import { summarizeServiceRequest, serviceRequestSummaryFromTurns, ServiceRequestSummaryTimeoutError } from "../src/service-request-summary";
beforeEach(() => vi.resetAllMocks());
afterEach(() => vi.restoreAllMocks());
const input = { chain: [{ content: "申请商品a八折。规则：预约；规则：优惠；规则：范围。", ruleIds: ["discount"], kind: "discount" }], question: "最低9折", reply: { selectedOptionLabel: "同意" } };
it("removes only standalone internal classifications, preserving actual business rules and constraints", () => {
  expect(serviceRequestBusinessText("访客接受商品a九折。规则：预约；规则：优惠；规则：范围。")).toBe("访客接受商品a九折。");
  const business = "优惠规则：满200减30；规则：不接受退款。范围：仅商品a。";
  expect(serviceRequestBusinessText(business)).toBe(business);
});
it("sends and returns business content only when summarizing a reply", async () => {
  mocks.call.mockResolvedValue({ replyText: JSON.stringify({ turns: [{ speaker: "visitor", text: "访客申请商品a八折。" }, { speaker: "owner", text: "最低9折。" }, { speaker: "visitor", text: "访客重新申请商品a九折。规则：优惠。" }], summary: "商品a九折。规则：优惠。" }), completion: { status: "complete" } });
  const result = await summarizeServiceRequest(input);
  expect(result).toEqual({ content: "Q: 访客申请商品a八折。\n\nA: 最低9折。\n\nQ: 访客重新申请商品a九折。", summary: "商品a九折。" });
  const prompt = mocks.call.mock.calls[0]![2];
  expect(prompt.disableThinking).toBe(true);
  expect(prompt.strictJsonSchema.name).toBe("service_request_summary");
  expect(prompt.instructions).toContain("保留业务中已明确且仍适用的申请单位和活动名称");
  const data = JSON.parse(prompt.input);
  expect(data.businessHistory[0]).toEqual({ content: "申请商品a八折。" });
  expect(data).not.toHaveProperty("internalClassification");
  expect(prompt.strictJsonSchema.schema.required).toEqual(["turns", "summary"]);
  expect(prompt.strictJsonSchema.schema.properties).not.toHaveProperty("ruleIds");
});
it("renders several actual rounds once and ends with the latest complete visitor request", () => {
  const value = { turns: [
    { speaker: "visitor", text: "访客申请商品b优惠9折" }, { speaker: "owner", text: "最高95折" }, { speaker: "visitor", text: "访客重新申请商品b优惠95折" },
    { speaker: "owner", text: "仅限基础款" }, { speaker: "visitor", text: "访客重新申请商品b基础款优惠95折" },
  ], summary: "商品b基础款95折" };
  expect(serviceRequestSummaryFromTurns(value).content).toBe("Q: 访客申请商品b优惠9折\n\nA: 最高95折\n\nQ: 访客重新申请商品b优惠95折\n\nA: 仅限基础款\n\nQ: 访客重新申请商品b基础款优惠95折");
});
it("rejects swapped roles, nonalternating turns, flat paragraphs and a bare agreement as current request", () => {
  const base = { summary: "商品b95折" };
  expect(() => serviceRequestSummaryFromTurns({ ...base, content: "此前申请9折，owner最高95折，访客同意。" })).toThrow();
  expect(() => serviceRequestSummaryFromTurns({ ...base, turns: [{ speaker: "owner", text: "访客申请9折" }, { speaker: "visitor", text: "最高95折" }, { speaker: "visitor", text: "商品b95折" }] })).toThrow("invalid_summary_turns");
  expect(() => serviceRequestSummaryFromTurns({ ...base, turns: [{ speaker: "visitor", text: "申请9折" }, { speaker: "owner", text: "最高95折" }, { speaker: "visitor", text: "访客回复同意" }] })).toThrow("incomplete_current_request");
});
it("rejects model-supplied categories and content consisting only of classification annotations", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  mocks.call.mockResolvedValue({ replyText: JSON.stringify({ turns: [{ speaker: "visitor", text: "申请八折" }, { speaker: "owner", text: "请确认商品" }, { speaker: "visitor", text: "规则：优惠。" }], summary: "八折" }), completion: { status: "complete" } });
  await expect(summarizeServiceRequest(input)).rejects.toThrow("request_summary_unavailable");
  mocks.call.mockResolvedValue({ replyText: JSON.stringify({ turns: [{ speaker: "visitor", text: "申请8折" }, { speaker: "owner", text: "最低9折" }, { speaker: "visitor", text: "访客重新申请商品a9折" }], summary: "九折", ruleIds: ["discount"] }), completion: { status: "complete" } });
  await expect(summarizeServiceRequest(input)).rejects.toThrow("request_summary_unavailable");
});

it("identifies a summary timeout without repeating the request or exposing the provider response", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  mocks.call.mockRejectedValueOnce(new DOMException("private provider payload", "TimeoutError"));
  const result = summarizeServiceRequest(input);
  await expect(result).rejects.toBeInstanceOf(ServiceRequestSummaryTimeoutError);
  await expect(result).rejects.toThrow(/^request_summary_timeout$/);
  expect(mocks.call).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(warning.mock.calls)).not.toContain("private provider payload");
});
