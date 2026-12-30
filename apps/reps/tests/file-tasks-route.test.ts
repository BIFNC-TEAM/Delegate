import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  availability: vi.fn(), principal: vi.fn(), revalidate: vi.fn(), runtime: vi.fn(), network: vi.fn(), admission: vi.fn(),
  contact: vi.fn(), conversation: vi.fn(), list: vi.fn(), change: vi.fn(), submit: vi.fn(),
  store: vi.fn(), cookie: vi.fn(), chat: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: mocks.cookie }) }));
vi.mock("../app/reps/[slug]/public-principal", async original => ({
  ...(await original<typeof import("../app/reps/[slug]/public-principal")>()),
  resolvePublicAudienceRequestPrincipal: mocks.principal,
}));
vi.mock("@delegate/web-data", async original => ({
  ...(await original<typeof import("@delegate/web-data")>()),
  getFileUploadAvailability: mocks.availability, getPublicRepresentativeAccess: mocks.runtime, enforcePublicChatNetworkAdmission: mocks.network,
  enforcePublicChatPrincipalAdmission: mocks.admission, resolveWebAudienceContact: mocks.contact,
  resolveWebAudienceConversation: mocks.conversation, listFileTasks: mocks.list,
  changeFileTask: mocks.change, submitFileTask: mocks.submit, writeArtifactObject: mocks.store,
  acceptInboundConversationMessage: mocks.chat,
}));

import { GET, POST } from "../app/reps/[slug]/chat/file-tasks/route";
import { FileTaskError, PublicAudiencePrincipalError, PublicChatRateLimitError } from "@delegate/web-data";

const url = "http://localhost/reps/demo/chat/file-tasks";
const params = { params: Promise.resolve({ slug: "demo" }) };
const actor = { revalidate: mocks.revalidate, representativeId: "rep", identityId: "server-id", thread: "web:browser-01", linkId: "server-link" };
const principal = { mode: "authenticated", audienceIdentityId: actor.identityId, audienceId: "browser-01", sourceIdentityLinkId: actor.linkId };
const task = { id: "task-1", fileName: "private.csv" };
const csv = "日期,体重,身高\n2026-06-01,60,165\n";
const requestId = randomUUID();
const read = (query = "") => GET(new Request(url + query), params);
const session = async (): Promise<string> => (await (await read()).json()).session;
function post(data: FormData | Record<string, unknown>, headers: Record<string, string> = {}) {
  const multipart = data instanceof FormData;
  return POST(new Request(url, {
    method: "POST", body: multipart ? data : JSON.stringify(data),
    headers: { origin: "http://localhost", ...(!multipart ? { "content-type": "application/json" } : {}), ...headers },
  }), params);
}
async function upload(body = csv) {
  const form = new FormData();
  form.set("session", await session());
  form.set("action", "upload");
  form.set("requestId", requestId);
  form.set("file", new File([body], task.fileName, { type: "text/csv" }));
  return form;
}

describe("private file task requests", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("DATABASE_URL", "postgresql://localhost:1/unreachable");
    vi.stubEnv("NEXT_PUBLIC_REPRESENTATIVE_URL", "http://localhost");
    mocks.cookie.mockReturnValue({ value: randomUUID() });
    mocks.runtime.mockResolvedValue({ status: "available", setup: { id: "rep" } });
    mocks.principal.mockResolvedValue({ principal, revalidate: mocks.revalidate });
    mocks.contact.mockResolvedValue({ id: "contact", audienceIdentityId: actor.identityId });
    mocks.conversation.mockResolvedValue({ id: "conversation", audienceIdentityId: actor.identityId });
    mocks.list.mockResolvedValue([task]);
    mocks.availability.mockResolvedValue('preparation_only');
    mocks.change.mockResolvedValue(task);
    mocks.submit.mockImplementation(async (_actor, _data, persist) => { await persist(); return task; });
  });
  afterEach(() => vi.unstubAllEnvs());

  it("reads only the signed browser scope unless recovery was requested", async () => {
    const result = await read();
    expect(result.headers.get("cache-control")).toContain("no-store");
    const body = await result.json();
    expect(body).toEqual({ tasks: [task], session: expect.any(String) });
    expect(body.session).not.toContain(actor.identityId);
    expect(mocks.list).toHaveBeenCalledWith(actor, false);
    await read("?recover=1");
    expect(mocks.list).toHaveBeenLastCalledWith(actor, true);
    expect(mocks.contact).not.toHaveBeenCalled();
  });

  it("reports upload availability on demand without creating a conversation or blocking recovery", async () => {
    const ordinary = await read();
    expect(await ordinary.json()).not.toHaveProperty("upload");
    expect(mocks.availability).not.toHaveBeenCalled();
    mocks.availability.mockResolvedValueOnce("disabled");
    const result = await read("?recover=1&upload=1");
    expect(await result.json()).toEqual({ session: expect.any(String), tasks: [task], upload: "disabled" });
    expect(mocks.list).toHaveBeenLastCalledWith(actor, true);
    expect(mocks.contact).not.toHaveBeenCalled();
    expect(mocks.conversation).not.toHaveBeenCalled();
  });

  it("keeps history and cancellation usable when the capability check is down", async () => {
    mocks.availability.mockRejectedValue(new Error("private internal error"));
    const snapshot = await (await read("?upload=1")).json();
    expect(snapshot).toEqual({ session: expect.any(String), tasks: [task], upload: "unavailable" });
    const result = await post({ action: "cancel", taskId: task.id, session: snapshot.session });
    expect(result.status).toBe(200);
    expect(mocks.availability).toHaveBeenCalledTimes(1);
    expect(mocks.change).toHaveBeenCalledWith(actor, { action: "cancel", taskId: task.id });
  });

  it.each(["请统计该 CSV 的记录数，不含表头。", "请统计报名总人数、到场总人数和整体到场率。", "按场次编号去重，排除取消场次，按主题和场地分组，计算加权到场率和净收入。"])(
    "rechecks disabled uploads before any contact, conversation or object creation for %s", async text => {
      const snapshot = await (await read("?upload=1")).json();
      expect(snapshot.upload).toBe("preparation_only");
      const form = await upload();
      form.set("text", text);
      mocks.availability.mockResolvedValueOnce("disabled");
      const response = await post(form);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ code: "compute_disabled" });
      expect(mocks.network).toHaveBeenCalledTimes(1);
      expect(mocks.admission).toHaveBeenCalledTimes(1);
      expect(mocks.contact).not.toHaveBeenCalled();
      expect(mocks.conversation).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(mocks.store).not.toHaveBeenCalled();
      expect(mocks.chat).not.toHaveBeenCalled();
    },
  );

  it("rejects unknown upload availability before any write", async () => {
    mocks.availability.mockResolvedValueOnce("unavailable");
    expect((await post(await upload())).status).toBe(503);
    expect(mocks.contact).not.toHaveBeenCalled();
    expect(mocks.conversation).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("preserves the final transaction check after a positive preflight", async () => {
    mocks.submit.mockRejectedValueOnce(new FileTaskError("blocked"));
    const response = await post(await upload());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "blocked" });
    expect(mocks.store).not.toHaveBeenCalled();
  });

  it("denies anonymous reads and uploads before processing input", async () => {
    const form = await upload();
    mocks.list.mockClear();
    mocks.principal.mockResolvedValue(null);
    expect((await read()).status).toBe(401);
    expect((await post(form)).status).toBe(401);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.store).not.toHaveBeenCalled();
  });

  it("drops sensitive output when the session was revoked while reading", async () => {
    mocks.list.mockImplementation(async () => {
      mocks.revalidate.mockRejectedValue(new PublicAudiencePrincipalError("AUTHENTICATED_PRINCIPAL_INVALID", "revoked"));
      return [task];
    });
    const response = await read();
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(task.fileName);
  });

  it("accepts pure CSV without manufacturing a chat message; writes only on first acceptance", async () => {
    const form = await upload();
    const result = await post(form);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ session: form.get("session"), task });
    expect(mocks.submit).toHaveBeenCalledWith(actor, expect.objectContaining({
      conversationId: "conversation", requestId, text: "", fileName: task.fileName,
      sizeBytes: Buffer.byteLength(csv), checksum: createHash("sha256").update(csv).digest("hex"),
      columns: expect.objectContaining({ dates: ["日期"], numbers: ["体重", "身高"] }),
    }), expect.any(Function));
    expect(mocks.store).toHaveBeenCalledWith(expect.objectContaining({ body: Buffer.from(csv), contentType: "text/csv" }));
    expect(mocks.store.mock.calls[0]![0].objectKey).not.toContain(task.fileName);
    mocks.submit.mockResolvedValueOnce(task);
    expect((await post(form)).status).toBe(200);
    expect(mocks.store).toHaveBeenCalledTimes(1);
    expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.network).toHaveBeenCalledTimes(2);
    expect(mocks.admission).toHaveBeenCalledTimes(2);
  });

  it("C018 routes a MIME-only CSV through the authorized file task endpoint", async () => {
    const form = await upload();
    form.set("file", new File([csv], "measurements.txt", { type: "Text/CSV; charset=UTF-8" }));
    expect((await post(form)).status).toBe(200);
    expect(mocks.submit).toHaveBeenCalledWith(actor, expect.objectContaining({
      requestId, fileName: "measurements.txt",
    }), expect.any(Function));
    expect(mocks.chat).not.toHaveBeenCalled();
  });

  it("rejects cross-origin submissions and stale browser bindings", async () => {
    const command = { action: "cancel", taskId: task.id, session: await session() };
    expect((await post(command, { origin: "https://other.example" })).status).toBe(403);
    mocks.cookie.mockReturnValue({ value: randomUUID() });
    expect((await post(command)).status).toBe(401);
    expect(mocks.change).not.toHaveBeenCalled();
  });

  it("validates the command and never accepts forged scope or file references", async () => {
    const command = { action: "cancel", taskId: task.id };
    const binding = await session();
    expect((await post({ ...command, session: binding, identityId: "other" })).status).toBe(400);
    expect((await post({ ...command, session: binding })).status).toBe(200);
    expect(mocks.change).toHaveBeenCalledTimes(1);
    expect(mocks.change).toHaveBeenCalledWith(actor, command);
    expect(mocks.conversation).not.toHaveBeenCalled();
  });

  it("refuses malformed CSV, duplicate fields and cross-account conversations", async () => {
    expect((await post(await upload("a,a\n1,2\n"))).status).toBe(422);
    const duplicate = await upload();
    duplicate.append("requestId", randomUUID());
    expect((await post(duplicate)).status).toBe(400);
    mocks.conversation.mockResolvedValue({ id: "other", audienceIdentityId: "other" });
    expect((await post(await upload())).status).toBe(401);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("bounds both declared and streamed lengths before storage", async () => {
    expect((await post(await upload(), { "content-length": "99999999" })).status).toBe(413);
    expect((await post(await upload("x".repeat(1024 * 1024 + 1)))).status).toBe(413);
    expect((await post(await upload("x".repeat(2 * 1024 * 1024)), { "content-length": "1" })).status).toBe(413);
    expect(mocks.contact).not.toHaveBeenCalled();
  });

  it("does not resolve an actor from an unavailable representative or unverified link", async () => {
    mocks.runtime.mockResolvedValueOnce({ status: "paused" });
    expect((await read()).status).toBe(404);
    mocks.principal.mockResolvedValueOnce({ principal: { ...principal, sourceIdentityLinkId: null } });
    expect((await read()).status).toBe(401);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("rejects an old form under another identity or representative", async () => {
    const form = await upload();
    mocks.principal.mockResolvedValueOnce({
      principal: { ...principal, audienceIdentityId: "replacement" }, revalidate: mocks.revalidate,
    });
    expect((await post(form)).status).toBe(401);
    const request = new Request(url.replace("/demo/", "/other/"), { method: "POST", body: form });
    expect((await POST(request, { params: Promise.resolve({ slug: "other" }) })).status).toBe(401);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it.each([
    ["conflict", 409], ["blocked", 403], ["credit_required", 402], ["not_found", 404], ["invalid_answer", 422],
  ] as const)("returns only a safe code for %s", async (code, status) => {
    const command = { action: "answer", taskId: task.id, version: 1, text: "体重", choices: {} };
    mocks.change.mockRejectedValueOnce(new FileTaskError(code));
    const result = await post({ ...command, session: await session() });
    expect(result.status).toBe(status);
    expect(await result.json()).toEqual({ code });
    expect(mocks.change).toHaveBeenCalledWith(actor, command);
  });

  it("checks the current login before inspecting even a malformed CSV", async () => {
    const form = await upload("a,a\n1,2\n");
    mocks.revalidate.mockRejectedValueOnce(new PublicAudiencePrincipalError("AUTHENTICATED_PRINCIPAL_INVALID", "revoked"));
    expect((await post(form)).status).toBe(401);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("rejects malformed request bytes before resolving or creating any contact or conversation", async () => {
    const form = await upload("a,a\n1,2\n");
    mocks.conversation.mockResolvedValueOnce({ id: "other", audienceIdentityId: "other" });
    const result = await post(form);
    expect(result.status).toBe(422);
    expect(await result.json()).toEqual({ code: "invalid_csv" });
    expect(mocks.contact).not.toHaveBeenCalled();
    expect(mocks.conversation).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("does not advertise an unsupported column as a temporary failure", async () => {
    mocks.submit.mockRejectedValueOnce(new Error("unsupported_csv_operation"));
    const result = await post(await upload());
    expect(result.status).toBe(422);
    expect(await result.json()).toEqual({ code: "unsupported_csv_operation" });
  });

  it("sanitizes backend failures and propagates rate limit timing", async () => {
    const form = await upload();
    mocks.network.mockRejectedValueOnce(new PublicChatRateLimitError("network_minute", 15));
    const limited = await post(form);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("15");
    mocks.submit.mockRejectedValueOnce(new Error(task.fileName));
    const failure = await post(form);
    expect(failure.status).toBe(503);
    expect(await failure.text()).not.toContain(task.fileName);
  });
});
