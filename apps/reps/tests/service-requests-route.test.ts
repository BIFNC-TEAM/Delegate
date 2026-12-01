import { beforeEach, describe, expect, it, vi } from "vitest";
import { executeServiceRequestOperation } from "../../../packages/web-data/src/service-request-api";
const mocks = vi.hoisted(() => ({ principal: vi.fn(), revalidate: vi.fn(), context: vi.fn(), execute: vi.fn(), query: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
vi.mock("../app/reps/[slug]/public-principal", () => ({ resolvePublicAudienceRequestPrincipal: mocks.principal, publicAudiencePrincipalErrorStatus: () => null, setPublicAudienceSessionCookie: vi.fn() }));
vi.mock("@delegate/web-data", async () => ({
  getPublicRepresentativeRuntime: async () => ({ status: "available" }), getServiceRequestVisitorContext: mocks.context,
  executeServiceRequestOperation: mocks.execute, queryServiceRequestOperation: mocks.query,
  serviceRequestPublicResult: (value: unknown) => value,
  ServiceRequestError: (await import("../../../packages/web-data/src/service-request-contract")).ServiceRequestError,
}));
import { GET, POST } from "../app/reps/[slug]/service-requests/route";
const params = () => ({ params: Promise.resolve({ slug: "test" }) });
beforeEach(() => {
  vi.clearAllMocks(); mocks.revalidate.mockResolvedValue(undefined); mocks.principal.mockResolvedValue({ principal: { mode: "authenticated", audienceIdentityId: "verified" }, revalidate: mocks.revalidate, sessionState: {} });
  mocks.context.mockResolvedValue({ actor: { role: "visitor" } }); mocks.query.mockResolvedValue({ items: [] }); mocks.execute.mockResolvedValue({});
});
describe("service request visitor route", () => {
  it("takes identity from the signed principal, not query parameters", async () => {
    await GET(new Request("http://localhost/api?conversationId=conv&audienceIdentityId=forged"), params());
    expect(mocks.context).toHaveBeenCalledWith("test", "verified", "conv");
    expect(mocks.revalidate).toHaveBeenCalledTimes(2);
  });
  it("requires a conversation reference before business access", async () => {
    expect((await GET(new Request("http://localhost/api"), params())).status).toBe(400);
    expect(mocks.context).not.toHaveBeenCalled();
  });
  it("does not dispatch a write if captured auth has been revoked", async () => {
    mocks.revalidate.mockRejectedValue(new Error("revoked"));
    await POST(new Request("http://localhost/api?conversationId=conv", { method: "POST", body: "{}" }), params());
    expect(mocks.execute).not.toHaveBeenCalled();
  });
  it.each(["follow_up", "answer", "replace"])("returns the real dispatcher rejection for retired %s", async mode => {
    mocks.execute.mockImplementation(executeServiceRequestOperation);
    const body = { operation: "successor", id: "parent", mode, idempotencyKey: "retry-key",
      item: { itemId: "item", content: "商品A八折", summary: "商品A八折", ruleIds: ["discount"] },
      options: [{ id: "a", label: "商品A" }], reply: { selectedOptionId: "a", text: "商品A" } };
    const response = await POST(new Request("http://localhost/api?conversationId=conv", { method: "POST", body: JSON.stringify(body) }), params());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_operation" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
  it("rejects legacy create through the real dispatcher even with a complete trusted context", async () => {
    mocks.execute.mockImplementation(executeServiceRequestOperation);
    mocks.context.mockResolvedValue({ actor: { role: "visitor", representativeId: "rep", contactId: "contact", audienceIdentityId: "verified" },
      conversationId: "conv", representativeVersionId: "version" });
    const body = { operation: "create", batch: { messageId: "ordinary-message", overflow: false,
      items: [{ itemId: "1", content: "商品A八折", summary: "商品A八折", ruleIds: ["discount"] }] } };
    const response = await POST(new Request("http://localhost/api?conversationId=conv", { method: "POST", body: JSON.stringify(body) }), params());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_operation" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
});

it("rejects anonymous writes before resolving a conversation or dispatching business work", async () => {
  mocks.principal.mockResolvedValue({ principal: { mode: "anonymous", audienceIdentityId: "anon" }, revalidate: mocks.revalidate });
  const response = await POST(new Request("http://localhost/api", { method: "POST", body: "{}" }), params());
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ error: "authentication_required", suggestedActions: [{ type: "login" }] });
  expect(mocks.context).not.toHaveBeenCalled();
  expect(mocks.execute).not.toHaveBeenCalled();
});
