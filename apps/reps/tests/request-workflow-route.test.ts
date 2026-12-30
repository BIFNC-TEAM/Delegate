import { beforeEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ runtime: vi.fn(), principal: vi.fn(), read: vi.fn(), prepare: vi.fn(), list: vi.fn(), query: vi.fn(), execute: vi.fn(), network: vi.fn(), admission: vi.fn(), representative: vi.fn(), prior: vi.fn(), catalog: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
vi.mock("../app/reps/[slug]/public-principal", () => ({ resolvePublicAudienceRequestPrincipal: m.principal, publicAudiencePrincipalErrorStatus: () => null, setPublicAudienceSessionCookie: () => undefined }));
vi.mock("@delegate/model-runtime", () => ({ generateServiceRequestOptions: vi.fn(), summarizeServiceRequest: vi.fn(), ServiceRequestSummaryTimeoutError: class extends Error {} }));
vi.mock("@delegate/web-data", async () => ({
  getPublicRepresentativeRuntime: m.runtime,
  getPublicRepresentativeAccess: async () => ({ status: "available", setup: { id: "rep", contract: { freeReplyLimit: 100 } }, accessMode: "FREE" }),
  getPublicConversationHistory: async () => ({ messages: [], freeRepliesUsed: 0 }),
  getUserAgentWalletBalance: async () => null,
  resolvePublicAudienceWalletExternalUserId: async () => "test", readWebServiceRequestContext: m.read, prepareWebServiceRequestContext: m.prepare,
  listPreparations: m.list, queryWorkflowRequests: m.query, executeParsedConversationRequestOperation: m.execute,
  parseConversationRequestOperation: (await import("../../../packages/web-data/src/conversation-service-request-contract")).parseConversationRequestOperation,
  publishedRequestCatalog: m.catalog, prisma: { serviceRequest: { findFirst: m.prior }, representative: { findUniqueOrThrow: m.representative } },
  enforcePublicChatNetworkAdmission: m.network, enforcePublicChatPrincipalAdmission: m.admission,
  serviceRequestPublicResult: (v: unknown) => v,
  parseRequestWorkflowJson: (await import("../../../packages/web-data/src/request-workflow-body")).parseRequestWorkflowJson,
  ServiceRequestError: (await import("../../../packages/web-data/src/service-request-contract")).ServiceRequestError,
  PublicChatRateLimitError: (await import("../../../packages/web-data/src/public-chat-rate-limit")).PublicChatRateLimitError,
}));
import { summarizeServiceRequest, ServiceRequestSummaryTimeoutError } from "@delegate/model-runtime";
import { GET as history } from "../app/reps/[slug]/chat/route";
import { createVisitorRequestFetch } from "../app/reps/[slug]/visitor-request-fetch";
import { GET, POST } from "../app/reps/[slug]/request-workflow/route";
import { PublicChatRateLimitError } from "../../../packages/web-data/src/public-chat-rate-limit";
const context = { actor: { role: "visitor", representativeId: "rep", audienceIdentityId: "visitor", contactId: "contact" }, conversationId: "conversation", representativeVersionId: "v1" };
beforeEach(() => {
  vi.clearAllMocks(); vi.stubEnv("DATABASE_URL", "postgresql://invalid/test");
  m.runtime.mockResolvedValue({ status: "available", setup: { id: "rep" } });
  m.principal.mockResolvedValue({ sessionState: { audienceId: "web-id" }, principal: { mode: "authenticated", audienceId: "web-id", audienceIdentityId: "visitor" }, revalidate: async () => undefined });
  m.read.mockResolvedValue(context); m.prepare.mockResolvedValue(context); m.list.mockResolvedValue([]); m.query.mockResolvedValue({ items: [], nextCursor: null });
  m.representative.mockResolvedValue({ id: "rep", activeVersionId: "v1" }); m.execute.mockResolvedValue({ status: "accepted" });
  m.prior.mockResolvedValue(null);
  m.catalog.mockResolvedValue({ items: [] });
  m.network.mockResolvedValue(undefined); m.admission.mockResolvedValue(undefined);
});
it("uses only read context on polls and passes cursor filters without applying message admission", async () => {
  const result = await GET(new Request("http://local/reps/test/request-workflow?cursor=next&status=pending"), { params: Promise.resolve({ slug: "test" }) });
  expect(result.status).toBe(200); expect(m.prepare).not.toHaveBeenCalled(); expect(m.network).not.toHaveBeenCalled(); expect(m.admission).not.toHaveBeenCalled();
  expect(m.principal).toHaveBeenCalledWith(expect.objectContaining({ authenticatedRead: true }));
  expect(m.query.mock.calls[0]![1].get("cursor")).toBe("next");
});
it("loads submitted requests for the verified account on a new browser without restoring another thread's drafts", async () => {
  m.read.mockResolvedValue(null);
  m.prior.mockResolvedValue({ contactId: "prior-contact" });
  m.query.mockResolvedValue({ items: [{ id: "submitted" }], nextCursor: null });
  const result = await GET(new Request("http://local/reps/test/request-workflow?audienceIdentityId=other&representativeId=other"), { params: Promise.resolve({ slug: "test" }) });
  expect(m.prior).toHaveBeenCalledWith({
    where: { representativeId: "rep", audienceIdentityId: "visitor" },
    select: { contactId: true },
  });
  expect(m.query).toHaveBeenCalledWith({ ...context.actor, contactId: "prior-contact" }, expect.any(URLSearchParams));
  expect(await result.json()).toMatchObject({ conversationId: null, preparations: [], requests: { items: [{ id: "submitted" }] } });
  expect(m.list).not.toHaveBeenCalled();
  expect(m.prepare).not.toHaveBeenCalled();
});
it("returns an empty workflow for a visitor with no persisted context instead of creating it", async () => {
  m.read.mockResolvedValue(null);
  const result = await GET(new Request("http://local/reps/test/request-workflow"), { params: Promise.resolve({ slug: "test" }) });
  expect(await result.json()).toMatchObject({ conversationId: null, preparations: [], requests: { items: [] } });
  expect(m.prepare).not.toHaveBeenCalled();
});
it.each([
  { operation: "intake", key: "key", text: "申请优惠" },
  { operation: "clarify", id: "draft", revision: 1, key: "key", text: "1 件" },
  { operation: "retry_clarification", id: "draft", revision: 1 },
  { operation: "preview", parentId: "request", key: "key", text: "明天到店" },
  { operation: "confirm", id: "draft", revision: 1 },
])("enforces existing admission before $operation can prepare context or dispatch work", async body => {
  m.admission.mockRejectedValueOnce(new PublicChatRateLimitError("audience_minute", 17));
  const result = await POST(new Request("http://local/reps/test/request-workflow", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ slug: "test" }) });
  expect(result.status).toBe(429); expect(result.headers.get("Retry-After")).toBe("17"); expect(m.network).toHaveBeenCalledOnce();
  expect(m.prepare).not.toHaveBeenCalled(); expect(m.execute).not.toHaveBeenCalled();
});
it("rejects a valid hand-filled form over the account limit before preparing context", async () => {
  m.admission.mockRejectedValueOnce(new PublicChatRateLimitError("audience_minute", 17));
  const body = { operation: "form", key: "form-1", items: [{ content: "申请八折", ruleIds: ["discount"], options: [] }] };
  const result = await POST(new Request("http://local/reps/test/request-workflow", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ slug: "test" }) });
  expect(result.status).toBe(429);
  expect(result.headers.get("Retry-After")).toBe("17");
  expect(m.admission).toHaveBeenCalledWith({ representativeId: "rep", audienceIdentityId: "visitor" });
  expect(m.prepare).not.toHaveBeenCalled();
  expect(m.execute).not.toHaveBeenCalled();
});
it("reads current published catalog while keeping the old conversation context", async () => {
  m.representative.mockResolvedValue({ id: "rep", activeVersionId: "v2" });
  const result = await GET(new Request("http://local/reps/test/request-workflow"), { params: Promise.resolve({ slug: "test" }) });
  expect(result.status).toBe(200); expect(m.catalog).toHaveBeenCalledWith("rep", "v2");
  expect(m.prepare).not.toHaveBeenCalled();
});
it("rejects anonymous access before reading or writing request context", async () => {
  m.principal.mockResolvedValue({ principal: { mode: "anonymous" }, revalidate: async () => undefined });
  const result = await POST(new Request("http://local/reps/test/request-workflow", { method: "POST", body: "{}" }), { params: Promise.resolve({ slug: "test" }) });
  expect(result.status).toBe(401); expect(m.prepare).not.toHaveBeenCalled(); expect(m.read).not.toHaveBeenCalled();
});
it("continues to offer login when the GET has no verified auth session", async () => {
  m.principal.mockResolvedValue(null);
  const result = await GET(new Request("http://local/reps/test/request-workflow"), { params: Promise.resolve({ slug: "test" }) });
  expect(result.status).toBe(401);
  expect(await result.json()).toMatchObject({ error: "authentication_required", suggestedActions: [{ type: "login" }] });
  expect(m.read).not.toHaveBeenCalled();
});
it("rejects a chunked Chinese JSON body above 128 KiB before preparing context", async () => {
  const chunk = new TextEncoder().encode("申".repeat(30_000));
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"content":"'));
      controller.enqueue(chunk);
      controller.enqueue(chunk);
      controller.enqueue(new TextEncoder().encode('"}'));
      controller.close();
    },
  });
  const init = { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": "100" }, body, duplex: "half" };
  const result = await POST(new Request("http://local/reps/test/request-workflow", init), { params: Promise.resolve({ slug: "test" }) });
  expect(result.status).toBe(413);
  expect(await result.json()).toEqual({ error: "payload_too_large" });
  expect(m.prepare).not.toHaveBeenCalled();
});
it("distinguishes malformed request JSON from a server-side syntax error", async () => {
  const submit = (body: string) => POST(new Request("http://local/reps/test/request-workflow", {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
  }), { params: Promise.resolve({ slug: "test" }) });
  const invalid = await submit("{");
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({ error: "invalid_json" });
  expect(m.prepare).not.toHaveBeenCalled();

  m.execute.mockRejectedValueOnce(new SyntaxError("invalid stored data"));
  const unavailable = await submit('{"operation":"cancel","id":"draft","revision":1}');
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ error: "request_workflow_unavailable" });
});
it.each([
  { operation: "unknown" },
  { operation: "confirm", id: "draft", revision: "1" },
  { operation: "cancel", id: "draft", revision: 1, audienceIdentityId: "forged" },
])("rejects an invalid operation without preparing a visitor conversation (%j)", async body => {
  const result = await POST(new Request("http://local/reps/test/request-workflow", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), { params: Promise.resolve({ slug: "test" }) });
  expect(m.prepare).not.toHaveBeenCalled();
  expect(m.execute).not.toHaveBeenCalled();
  expect(result.status).toBe(400);
  expect(await result.json()).toEqual({ error: "invalid_operation" });
});
it("passes validated and normalized input to execution for a legitimate operation", async () => {
  const result = await POST(new Request("http://local/reps/test/request-workflow", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operation: "intake", key: "new", text: "  想与店主约时间  " }),
  }), { params: Promise.resolve({ slug: "test" }) });
  expect(result.status).toBe(200);
  expect(m.prepare).toHaveBeenCalledOnce();
  expect(m.execute).toHaveBeenCalledWith(expect.anything(), { operation: "intake", key: "new", text: "想与店主约时间" });
});
it("short-circuits network-limited POSTs before looking up the representative or identity", async () => {
  m.network.mockRejectedValueOnce(new PublicChatRateLimitError("network_minute", 30));
  const result = await POST(new Request("http://local/reps/test/request-workflow", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }), { params: Promise.resolve({ slug: "test" }) });
  expect(result.status).toBe(429);
  expect(result.headers.get("Retry-After")).toBe("30");
  expect(await result.json()).toEqual({ error: "public_chat_rate_limited", scope: "network_minute" });
  expect(m.runtime).not.toHaveBeenCalled();
  expect(m.principal).not.toHaveBeenCalled();
  expect(m.admission).not.toHaveBeenCalled();
  expect(m.prepare).not.toHaveBeenCalled();
});

it("only distinguishes a timeout from the visitor summary step, not an uncertain write", async () => {
  const preview = () => POST(new Request("http://local/reps/test/request-workflow", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operation: "preview", parentId: "follow-up", text: "周六晚上", key: "stable-key" }),
  }), { params: Promise.resolve({ slug: "test" }) });
  vi.mocked(summarizeServiceRequest).mockRejectedValueOnce(new ServiceRequestSummaryTimeoutError());
  m.execute.mockImplementationOnce(({ summarize }) => summarize({ chain: [], question: "时间？", reply: "周六晚上" }));
  const timeout = await preview();
  expect(timeout.status).toBe(503);
  expect(await timeout.json()).toEqual({ error: "request_summary_timeout" });
  expect(m.execute).toHaveBeenCalledTimes(1);
  m.execute.mockRejectedValueOnce(new DOMException("unknown outcome", "TimeoutError"));
  const unavailable = await preview();
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ error: "request_workflow_unavailable" });
});

it("C018 binds polls and writes to both the account and the browser that loaded the application", async () => {
  const url = "http://local/reps/test/request-workflow";
  const ctx = { params: Promise.resolve({ slug: "test" }) };
  const snapshot = await GET(new Request(url), ctx);
  const account = snapshot.headers.get("X-Delegate-Checkout-Scope");
  const draft = snapshot.headers.get("X-Delegate-Draft-Scope");
  expect(account).toMatch(/^[a-f0-9]{64}$/);
  expect(draft).toMatch(/^[a-f0-9]{64}$/);
  const headers = { "X-Delegate-Checkout-Scope": account!, "X-Delegate-Draft-Scope": draft! };
  const submit = () => POST(new Request(url, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ operation: "intake", text: "visitor A", key: "intake-a" }),
  }), ctx);
  expect((await GET(new Request(url, { headers }), ctx)).status).toBe(200);
  expect((await GET(new Request(url, { headers: { "X-Delegate-Draft-Scope": draft! } }), ctx)).status).toBe(403);
  m.read.mockClear();
  for (const [audienceId, audienceIdentityId] of [["web-id", "visitor-b"], ["browser-b", "visitor"]]) {
    m.principal.mockResolvedValue({ sessionState: { audienceId }, principal: { mode: "authenticated", audienceId, audienceIdentityId }, revalidate: async () => undefined });
    expect((await GET(new Request(url + "?id=selected", { headers }), ctx)).status).toBe(403);
    expect((await submit()).status).toBe(403);
  }
  expect(m.read).not.toHaveBeenCalled();
  expect(m.prepare).not.toHaveBeenCalled();
  expect(m.execute).not.toHaveBeenCalled();
});

it.each(["aud_DbYj_Pq2", "aud_dbyj_pq2"])("keeps workflow and chat bound to the same signed session (%s)", async audienceId => {
  const session = (raw: string) => ({
    sessionState: { audienceId: raw },
    principal: { mode: "authenticated", audienceId: raw.toLowerCase(), audienceIdentityId: "visitor" },
    revalidate: async () => undefined,
  });
  m.principal.mockResolvedValue(session(audienceId));
  const onChange = vi.fn();
  const request = createVisitorRequestFetch({ onChange });
  const url = "/reps/test/request-workflow";
  vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
    const handler = path.endsWith("/chat") ? history : init.method === "GET" ? GET : POST;
    return handler(new Request("http://local" + path, init), { params: Promise.resolve({ slug: "test" }) });
  });
  try {
    for (let round = 0; round < 3; round++) {
      expect((await request(url, { method: "GET" })).status).toBe(200);
      expect((await request("/reps/test/chat", { method: "GET" })).status).toBe(200);
    }
    expect(onChange).not.toHaveBeenCalled();
    m.principal.mockResolvedValue(session(audienceId.toUpperCase()));
    await expect(request(url, { method: "POST", body: "{}" })).rejects.toMatchObject({ status: 403 });
    expect(m.prepare).not.toHaveBeenCalled();
    expect(m.execute).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});
