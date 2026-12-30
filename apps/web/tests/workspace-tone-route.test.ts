import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceEditorError } from "@delegate/web-data/workspace-editor";
import { GET, PUT } from "../app/api/dashboard/representatives/[slug]/workspace/tone/route";

const mocks = vi.hoisted(() => ({ auth: vi.fn(), read: vi.fn(), save: vi.fn() }));
vi.mock("../app/api/dashboard/auth", () => ({
  requireDashboardRepresentativeAccess: mocks.auth, dashboardAuthErrorResponse: () => null,
}));
vi.mock("@delegate/web-data/workspace-editor", () => ({
  readWorkspaceTone: mocks.read, saveWorkspaceTone: mocks.save,
  WorkspaceEditorError: class extends Error { constructor(readonly code: string) { super(code); } },
}));

const url = "http://localhost/api/dashboard/representatives/shop/workspace/tone";
const context = { params: Promise.resolve({ slug: "shop" }) };
const target = { ownerId: "session", slug: "shop" };
const fields = { value: "正式", expectedRevision: "r1", operationId: randomUUID() };
const request = (body = JSON.stringify(fields), headers: Record<string, string> = {}) =>
  new Request(url, { method: "PUT", body, headers });

describe("C018 workspace tone route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.auth.mockResolvedValue({ ownerId: target.ownerId });
    mocks.read.mockResolvedValue({ value: "自然", source: "owner", editable: true, revision: "r1", live: true });
    mocks.save.mockResolvedValue({ revisionId: "local" });
  });

  it("rejects declared oversized bodies before reading any bytes", async () => {
    const req = request(undefined, { "content-length": "131073" });
    const result = await PUT(req, context);
    expect(result.status).toBe(413);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(req.bodyUsed).toBe(false);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("rejects oversized streamed UTF-8 input even without a Content-Length header", async () => {
    const body = JSON.stringify({ ...fields, value: "长".repeat(45000) });
    expect(body.length).toBeLessThan(128 * 1024);
    expect((await PUT(request(body), context)).status).toBe(413);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("requires the dashboard principal before reading a payload, rejects malformed JSON or queries", async () => {
    mocks.auth.mockResolvedValueOnce(null);
    const req = request();
    expect((await PUT(req, context)).status).toBe(401);
    expect(req.bodyUsed).toBe(false);
    expect((await PUT(request("{"), context)).status).toBe(400);
    expect((await GET(new Request(url + "?scope=owner"), context)).status).toBe(400);
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("forwards the session target and exposes only private success and conflict responses", async () => {
    const read = await GET(new Request(url), context);
    expect(await read.json()).toMatchObject({ value: "自然", source: "owner" });
    expect(read.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.read).toHaveBeenCalledExactlyOnceWith(target);
    const saved = await PUT(request(), context);
    expect(await saved.json()).toEqual({ revisionId: "local" });
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(target, fields);
    mocks.save.mockRejectedValueOnce(new WorkspaceEditorError("WORKSPACE_CONFLICT"));
    const conflict = await PUT(request(), context);
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get("cache-control")).toBe("private, no-store");
  });
});
