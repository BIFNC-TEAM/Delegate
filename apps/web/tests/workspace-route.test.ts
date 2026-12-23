import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../app/api/dashboard/representatives/[slug]/workspace/route";

const mock = vi.hoisted(() => ({ auth: vi.fn(), read: vi.fn(), history: vi.fn(), save: vi.fn() }));
vi.mock("../app/api/dashboard/auth", () => ({
  requireDashboardRepresentativeAccess: mock.auth, dashboardAuthErrorResponse: () => null,
}));
vi.mock("@delegate/web-data/workspace-editor", () => ({
  readWorkspaceDraft: mock.read, readDraftHistory: mock.history, saveWorkspaceDraft: mock.save,
  WorkspaceEditorError: class extends Error { constructor(readonly code: string) { super(code); } },
}));
import { WorkspaceEditorError } from "@delegate/web-data/workspace-editor";

const url = "http://localhost/api/dashboard/representatives/test/workspace";
const args = { params: Promise.resolve({ slug: "test" }) };
const post = (body = "{}") => POST(new Request(url, { method: "POST", body }), args);
describe("workspace dashboard boundary", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mock.auth.mockResolvedValue({ ownerId: "session" });
  });

  it("requires an authenticated principal even in demo mode", async () => {
    mock.auth.mockResolvedValue(null);
    for (const response of [await GET(new Request(url), args), await post()]) {
      expect(response.status).toBe(401);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
    }
    expect(mock.save).not.toHaveBeenCalled();
    expect(mock.read).not.toHaveBeenCalled();
  });

  it("uses server-side identity and marks private drafts uncacheable", async () => {
    mock.read.mockResolvedValue({ text: "private" });
    mock.save.mockResolvedValue({ revisionId: "r" });
    const read = await GET(new Request(url), args);
    const write = await post('{"text":"draft"}');
    expect(mock.read).toHaveBeenCalledWith({ ownerId: "session", slug: "test" });
    expect(mock.save).toHaveBeenCalledWith({ ownerId: "session", slug: "test" }, { text: "draft" });
    expect(await write.json()).toEqual({ revisionId: "r" });
    for (const response of [read, write]) expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("loads an explicit scope for history and rejects duplicate parameters", async () => {
    mock.history.mockResolvedValue({ items: [] });
    const page = await GET(new Request(url + "?history=owner&before=5"), args);
    expect(page.status).toBe(200);
    expect(mock.history).toHaveBeenCalledWith({ ownerId: "session", slug: "test" }, { history: "owner", before: "5" });
    const invalid = await GET(new Request(url + "?history=owner&history=representative"), args);
    expect(invalid.status).toBe(400);
    expect(mock.history).toHaveBeenCalledTimes(1);
    expect(mock.read).not.toHaveBeenCalled();
  });

  it("maps stale saves without reflecting input or server errors", async () => {
    expect((await post("broken")).status).toBe(400);
    expect(mock.save).not.toHaveBeenCalled();
    mock.save.mockRejectedValueOnce(new WorkspaceEditorError("WORKSPACE_CONFLICT"));
    const stale = await post();
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ code: "WORKSPACE_CONFLICT" });
    mock.save.mockRejectedValueOnce(new Error("private content"));
    const failed = await post();
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain("private content");
  });
});
