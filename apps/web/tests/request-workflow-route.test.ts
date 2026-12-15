import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(), actor: vi.fn(), query: vi.fn(), execute: vi.fn(),
  preparations: vi.fn(), transaction: vi.fn(), names: vi.fn(),
  summarize: vi.fn(), options: vi.fn(),
}));
vi.mock("../app/api/dashboard/auth", () => ({
  requireDashboardApiOwnerSession: mocks.auth, dashboardAuthErrorResponse: () => null,
}));
vi.mock("@delegate/model-runtime", () => ({
  summarizeServiceRequest: mocks.summarize, generateServiceRequestOptions: mocks.options,
}));
vi.mock("@delegate/web-data", async () => ({
  getServiceRequestOwnerActor: mocks.actor, queryWorkflowRequests: mocks.query,
  executeConversationRequestOperation: mocks.execute, withServiceRequestPartyNames: mocks.names,
  serviceRequestPublicResult: (value: unknown) => value, prisma: { $transaction: mocks.transaction },
  parseRequestWorkflowJson: (await import("../../../packages/web-data/src/request-workflow-body")).parseRequestWorkflowJson,
  ServiceRequestError: (await import("../../../packages/web-data/src/service-request-contract")).ServiceRequestError,
}));
import { ServiceRequestError } from "@delegate/web-data";
import { GET, POST } from "../app/api/dashboard/representatives/[slug]/request-workflow/route";

const context = () => ({ params: Promise.resolve({ slug: "test-rep" }) });
const actor = { role: "owner", ownerId: "session-owner", representativeId: "rep" };
const tx = { serviceRequestPreparation: { findMany: mocks.preparations } };
const handlers = { GET, POST };
function request(method: "GET" | "POST", body: unknown = {}) {
  return new Request("http://localhost/api?box=received", {
    method, ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
}
function expectNoBusinessCalls() {
  for (const mock of [mocks.query, mocks.transaction, mocks.preparations, mocks.execute, mocks.summarize, mocks.options]) {
    expect(mock).not.toHaveBeenCalled();
  }
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ ownerId: actor.ownerId }); mocks.actor.mockResolvedValue(actor);
  mocks.query.mockResolvedValue({ items: [] }); mocks.execute.mockResolvedValue({ status: "saved" });
  mocks.preparations.mockResolvedValue([{ id: "draft" }]);
  mocks.names.mockImplementation(async (_tx: unknown, rows: unknown) => rows);
  mocks.transaction.mockImplementation(async (operation: (client: typeof tx) => Promise<unknown>) => operation(tx));
});
describe("owner request workflow route authorization", () => {
  it.each([
    { method: "GET" as const, session: null }, { method: "POST" as const, session: null },
    { method: "GET" as const, session: {} }, { method: "POST" as const, session: {} },
  ])("rejects $method without a trusted owner ($session)", async ({ method, session }) => {
    mocks.auth.mockResolvedValue(session);
    const response = await handlers[method](request(method), context());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "authentication_required" });
    expect(mocks.actor).not.toHaveBeenCalled(); expectNoBusinessCalls();
  });
  it.each(["GET", "POST"] as const)("rejects an unrelated owner on %s before business work", async method => {
    mocks.actor.mockRejectedValue(new ServiceRequestError("forbidden", 403));
    const response = await handlers[method](request(method), context());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "forbidden" });
    expect(mocks.actor).toHaveBeenCalledWith("test-rep", actor.ownerId); expectNoBusinessCalls();
  });
  it("binds GET requests and drafts to the session owner and resolved representative", async () => {
    const response = await GET(request("GET"), context());
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.actor).toHaveBeenCalledWith("test-rep", actor.ownerId);
    expect(mocks.query).toHaveBeenCalledWith(actor, expect.any(URLSearchParams));
    expect(mocks.preparations).toHaveBeenCalledWith({
      where: { ownerId: actor.ownerId, representativeId: actor.representativeId,
        actorRole: "owner", status: { in: ["draft", "clarifying"] } }, orderBy: { createdAt: "desc" },
    });
    expect(await response.json()).toEqual({ requests: { items: [] }, preparations: [{ id: "draft" }] });
    expect(mocks.execute).not.toHaveBeenCalled();
  });
  it("keeps POST authority in trusted context when the body contains forged owner fields", async () => {
    const body = { operation: "cancel", ownerId: "forged", actor: { ...actor, ownerId: "forged" } };
    const response = await POST(request("POST", body), context());
    expect(response.status).toBe(200); expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.actor).toHaveBeenCalledWith("test-rep", actor.ownerId);
    expect(mocks.execute).toHaveBeenCalledWith({ actor, summarize: mocks.summarize, generateOptions: mocks.options }, body);
    expect(mocks.query).not.toHaveBeenCalled(); expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it("rejects malformed POST JSON without invoking the operation service", async () => {
    const response = await POST(new Request("http://localhost/api", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" }), context());
    expect(response.status).toBe(400); expect(await response.json()).toEqual({ error: "invalid_json" });
    expectNoBusinessCalls();
  });
  it("returns service unavailable when the operation service throws a syntax error", async () => {
    mocks.execute.mockRejectedValueOnce(new SyntaxError("invalid stored data"));
    const response = await POST(request("POST", { operation: "cancel", id: "draft" }), context());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "request_workflow_unavailable" });
  });
  it("rejects a non-JSON media type and an oversized declared length before dispatch", async () => {
    const wrongType = await POST(new Request("http://localhost/api", { method: "POST", body: "{}" }), context());
    expect(wrongType.status).toBe(415);
    expect(await wrongType.json()).toEqual({ error: "unsupported_media_type" });
    const tooLarge = await POST(new Request("http://localhost/api", {
      method: "POST", headers: { "Content-Type": "application/json", "Content-Length": "131073" }, body: "{}",
    }), context());
    expect(tooLarge.status).toBe(413);
    expectNoBusinessCalls();
  });
  it("accepts exactly 128 KiB of JSON with a UTF-8 character split across chunks", async () => {
    const json = '{"content":"申请"}';
    const bytes = new TextEncoder().encode(json);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 13));
        controller.enqueue(bytes.subarray(13));
        controller.enqueue(new TextEncoder().encode(" ".repeat(128 * 1024 - bytes.byteLength)));
        controller.close();
      },
    });
    const init = { method: "POST", headers: { "Content-Type": "application/vnd.delegate+json; charset=utf-8" }, body, duplex: "half" };
    const response = await POST(new Request("http://localhost/api", init), context());
    expect(response.status).toBe(200);
    expect(mocks.execute).toHaveBeenCalledWith(expect.anything(), { content: "申请" });
  });
});
