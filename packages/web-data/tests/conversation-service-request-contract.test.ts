import { describe, expect, it } from "vitest";
import { requestInteractionDisplayText, normalizeRequestOptions, readRequestInteraction, readRequestOptions } from "../src/conversation-service-request-contract";
import { serviceRequestPublicResult } from "../src/service-request-api";
it("keeps immutable original request content and supplies a business-only display field", () => {
  const original = { id: "request", direction: "visitor_to_owner", content: "访客接受商品a九折。规则：预约；规则：优惠；规则：范围。", summary: "九折", options: [{ id: "accept", label: "同意", action: "accept" }] };
  expect(serviceRequestPublicResult(original)).toMatchObject({ content: original.content, displayContent: "访客接受商品a九折。", displaySummary: "九折" });
  expect(original.content).toContain("规则：预约");
});
describe("conversation request boundary", () => {
  it("canonicalizes reserved synonyms without interpreting arbitrary labels as decisions", () => {
    const options = normalizeRequestOptions([{ id: "x", label: "不同意" }, { id: "y", label: "其它" }, { id: "day", label: "周一" }, { id: "z", label: "不同意改变原合同" }]);
    expect(options).toEqual([{ id: "day", label: "周一", action: "complete" }, { id: "z", label: "不同意改变原合同", action: "complete" },
      { id: "reject", label: "拒绝", action: "reject" }, { id: "other", label: "其他", action: "other" }]);
  });
  it.each(["complete", "continue"] as const)("keeps only the system rejection and preserves the %s business choice", action => {
    expect(normalizeRequestOptions([
      { id: "plain", label: "无法接受" },
      { id: "english", label: "  Cannot accept！  " },
      { id: "condition", label: "无法接受周一，周二可以" },
    ], action)).toEqual([
      { id: "condition", label: "无法接受周一，周二可以", action },
      { id: "reject", label: "拒绝", action: "reject" },
      { id: "other", label: "其他", action: "other" },
    ]);
  });
  it("preserves the saved action and id in published request reads", () => {
    const options = [{ id: "plain", label: "无法接受", action: "complete" }];
    expect(readRequestOptions(options, "visitor_to_owner")).toEqual(options);
    expect(readRequestOptions([{ id: "plain", label: "无法接受" }], "owner_to_visitor")[0]).toEqual({
      id: "plain", label: "无法接受", action: "continue",
    });
  });
  it("overrides a client-supplied business action and rejects duplicate choices", () => {
    expect(normalizeRequestOptions([{ id: "a", label: "周一", action: "accept" }])[0]!.action).toBe("complete");
    expect(() => normalizeRequestOptions([{ id: "a", label: "周一" }, { id: "a", label: "周二" }])).toThrow("duplicate_options");
  });
  it("retains existing owner-question answers as continuation actions", () => {
    expect(readRequestOptions([{ id: "a", label: "商品a" }, { id: "other", label: "其他" }], "owner_to_visitor")[0]!.action).toBe("continue");
  });
  it("does not forward arbitrary message JSON or invalid interaction versions", () => {
    expect(readRequestInteraction({ secret: "private" })).toBeNull();
    expect(readRequestInteraction({ serviceRequest: { version: 9, type: "confirmation", preparationId: "x" } })).toBeNull();
    expect(readRequestInteraction({ serviceRequest: { version: 1, type: "clarification", preparationId: "x", revision: 1, question: "a还是b", choices: [{ id: "a", label: "商品a" }] } })).toMatchObject({ type: "clarification", question: "a还是b" });
  });
  it("returns a confirmation hint without internal identity, hash or confirmation keys", () => {
    expect(serviceRequestPublicResult({ status: "draft", confirmedRevision: 1, confirmationMessageId: "internal", payloadHash: "hash", contactId: "contact", payload: { items: [] } }))
      .toEqual({ status: "draft", expiresAt: null, confirmationPending: true, payload: { items: [] } });
  });
  it("does not report a finished run without publication as still confirming", () => {
    expect(serviceRequestPublicResult({ status: "draft", publicationState: "failed", confirmedRevision: 1, confirmationMessageId: "internal" }))
      .toEqual({ status: "draft", expiresAt: null, publicationState: "failed", confirmationPending: false });
  });
});

it("presents a published draft as finished and a receipt without repeating the review request", () => {
 const raw="补充后申请草稿待确认：完整正文。请审核。";
 expect(requestInteractionDisplayText(raw,{version:1,type:"draft",revision:1},{status:"published",revision:1})).toContain("无需再次确认");
 expect(requestInteractionDisplayText(raw,{version:1,type:"request"},undefined,{direction:"visitor_to_owner",parentId:"parent"})).not.toContain("请审核");
 expect(requestInteractionDisplayText(raw,{version:1,type:"draft",revision:1},{status:"draft",revision:1})).toBe(raw);
});

it("normalizes ten ordinary choices repeatedly with exactly two reserved choices", () => {
  const ordinary = Array.from({ length: 10 }, (_, i) => ({ id: `choice-${i}`, label: `选项${i}` }));
  const once = normalizeRequestOptions(ordinary);
  expect(once).toHaveLength(12);
  expect(normalizeRequestOptions(once)).toEqual(once);
  expect(() => normalizeRequestOptions([...ordinary, { id: "extra", label: "额外" }])).toThrow("invalid_options");
});

it("keeps Q/A role evidence in API text for viewer-relative frontend rendering", () => {
  const content = "Q: 访客申请商品b优惠9折\n\nA: 最高95折\n\nQ: 访客重新申请商品b优惠95折";
  const row = { direction: "visitor_to_owner", options: [], content, visitorName: "小林", ownerName: "陈老师" };
  expect(serviceRequestPublicResult(row)).toMatchObject({ content, displayContent: content, visitorName: "小林", ownerName: "陈老师" });
});
