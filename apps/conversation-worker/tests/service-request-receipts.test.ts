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
it("does not accept published-success wording with only a draft as evidence", () => {
  const guard = createServiceRequestReceiptGuard();
  guard.observe({ id: "preparation", parentId: null, status: "draft", payload: { items: [{ content: "会议" }] } });
  expect(guard.permits("申请已成功发布 ✅，申请编号 preparation")).toBe(false);
  expect(guard.permits("已为您发起申请")).toBe(false);
  expect(guard.permits("Application has been published")).toBe(false);
});
it("requires a formal receipt whose id is different from the preparation id", () => {
  expect(() => publishedServiceRequestText({ id: "prep", status: "draft" }, "prep")).toThrow();
  expect(() => publishedServiceRequestText({ results: [{ request: { id: "prep", direction: "visitor_to_owner", status: "pending", content: "会议" } }] }, "prep")).toThrow("invalid_publication_receipt");
  expect(publishedServiceRequestText({ results: [{ request: { id: "formal", direction: "visitor_to_owner", status: "pending", content: "会议" } }] }, "prep")).toContain("申请编号：formal");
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
