import { beforeEach, describe, expect, it, vi } from "vitest";
import { executeServiceRequestOperation } from "../../../packages/web-data/src/service-request-api";
const mocks = vi.hoisted(() => ({ auth: vi.fn(), actor: vi.fn(), execute: vi.fn(), query: vi.fn() }));
vi.mock("../app/api/dashboard/auth", () => ({ requireDashboardApiOwnerSession: mocks.auth, dashboardAuthErrorResponse: () => null }));
vi.mock("@delegate/web-data", async () => ({
  getServiceRequestOwnerActor: mocks.actor, executeServiceRequestOperation: mocks.execute,
  queryServiceRequestOperation: mocks.query, serviceRequestPublicResult: (value: unknown) => value,
  ServiceRequestError: (await import("../../../packages/web-data/src/service-request-contract")).ServiceRequestError,
}));
import { GET, POST } from "../app/api/dashboard/representatives/[slug]/service-requests/route";
const context = () => ({ params: Promise.resolve({ slug: "test" }) });
beforeEach(() => {
  vi.clearAllMocks(); mocks.auth.mockResolvedValue({ ownerId: "owner" }); mocks.actor.mockResolvedValue({ role: "owner", ownerId: "owner", representativeId: "rep" });
  mocks.execute.mockResolvedValue({ id: "request" }); mocks.query.mockResolvedValue({ items: [] });
});
describe("service request owner HTTP route", () => {
  it("does not allow unauthenticated local-owner writes", async () => {
    mocks.auth.mockResolvedValue(null);
    expect((await POST(new Request("http://localhost/api", { method: "POST", body: "{}" }), context())).status).toBe(401);
    expect(mocks.actor).not.toHaveBeenCalled(); expect(mocks.execute).not.toHaveBeenCalled();
  });
  it("uses the authenticated owner and marks list responses private", async () => {
    const response = await GET(new Request("http://localhost/api?box=received"), context());
    expect(mocks.actor).toHaveBeenCalledWith("test", "owner");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
  it.each(["follow_up", "answer", "replace"])("returns the real dispatcher rejection for retired %s", async mode => {
    mocks.execute.mockImplementation(executeServiceRequestOperation);
    const body = { operation: "successor", id: "parent", mode, idempotencyKey: "retry-key",
      item: { itemId: "item", content: "合作数量？", summary: "合作数量", ruleIds: ["discount"] },
      options: [{ id: "a", label: "商品A" }], reply: { selectedOptionId: "a", text: "商品A" } };
    const response = await POST(new Request("http://localhost/api", { method: "POST", body: JSON.stringify(body) }), context());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_operation" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.execute.mock.calls[0]![0]).toEqual({ actor: { role: "owner", ownerId: "owner", representativeId: "rep" } });
  });
  it("rejects malformed JSON", async () => {
    expect((await POST(new Request("http://localhost/api", { method: "POST", body: "{" }), context())).status).toBe(400);
    expect(mocks.execute).not.toHaveBeenCalled();
  });
  it("rejects legacy create through the real dispatcher", async () => {
    mocks.execute.mockImplementation(executeServiceRequestOperation);
    const body = { operation: "create", batch: { messageId: "ordinary-message", overflow: false,
      items: [{ itemId: "1", content: "商品A八折", summary: "商品A八折", ruleIds: ["discount"] }] } };
    const response = await POST(new Request("http://localhost/api", { method: "POST", body: JSON.stringify(body) }), context());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_operation" });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
});
