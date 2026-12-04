import { beforeEach, describe, expect, it, vi } from "vitest";

const business = vi.hoisted(() => ({
  createServiceRequestBatch: vi.fn(), createServiceRequestSuccessor: vi.fn(),
  getServiceRequest: vi.fn(), getServiceRequestChain: vi.fn(), getServiceBoundaryDraft: vi.fn(),
  listServiceRequests: vi.fn(), resolveServiceRequest: vi.fn(), setServiceBoundaryDraft: vi.fn(),
}));
vi.mock("../src/service-requests", () => business);
import { executeServiceRequestOperation } from "../src/service-request-api";

beforeEach(() => {
  vi.resetAllMocks();
  business.getServiceRequest.mockResolvedValue({ representativeVersionId: "parent-version", options: [{ id: "a", label: "商品A" }] });
  business.createServiceRequestSuccessor.mockResolvedValue({ id: "successor" });
});

describe("retired successor operations", () => {
  for (const role of ["visitor", "owner"] as const) {
    it.each(["follow_up", "answer", "replace"])(`rejects a valid legacy ${role} %s before business access`, async mode => {
      const actor = role === "owner"
        ? { role, ownerId: "owner", representativeId: "rep" }
        : { role, contactId: "contact", audienceIdentityId: "audience", representativeId: "rep" };
      const value = { operation: "successor", id: "parent", mode, idempotencyKey: "same-operation",
        item: { itemId: "item", content: "商品A八折申请", summary: "商品A八折", ruleIds: ["discount"] },
        options: [{ id: "a", label: "商品A" }], reply: { selectedOptionId: "a", text: "商品A" } };

      const context = { actor, conversationId: "conversation", representativeVersionId: "episode-version" };
      await expect(executeServiceRequestOperation(context, value))
        .rejects.toMatchObject({ code: "invalid_operation", status: 400 });
      for (const operation of Object.values(business)) expect(operation).not.toHaveBeenCalled();
    });
  }
});

describe("retired initial create operation", () => {
  it.each(["visitor", "owner"] as const)("rejects a valid legacy %s batch before business access", async role => {
    const actor = role === "owner"
      ? { role, ownerId: "owner", representativeId: "rep" }
      : { role, contactId: "contact", audienceIdentityId: "audience", representativeId: "rep" };
    const context = { actor, conversationId: "conversation", representativeVersionId: "episode-version" };
    business.createServiceRequestBatch.mockResolvedValue({ results: [{ request: { id: "created" } }] });
    const value = { operation: "create", batch: { messageId: "ordinary-audience-message", overflow: false,
      items: [{ itemId: "1", content: "商品A八折申请", summary: "商品A八折", ruleIds: ["discount"] }] } };
    await expect(executeServiceRequestOperation(context, value)).rejects.toMatchObject({ code: "invalid_operation", status: 400 });
    for (const operation of Object.values(business)) expect(operation).not.toHaveBeenCalled();
  });
});
