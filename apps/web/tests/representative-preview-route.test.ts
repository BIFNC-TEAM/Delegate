import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ access: vi.fn(), read: vi.fn(), run: vi.fn() }));
vi.mock("../app/api/dashboard/auth", () => ({
  requireDashboardRepresentativeAccess: mocks.access,
  dashboardAuthErrorResponse: () => null,
}));
vi.mock("@delegate/web-data", () => ({ readPreviewContext: mocks.read }));
vi.mock("@delegate/model-runtime", async () => ({
  ownerDialogInput: (await import("../../../packages/model-runtime/src/owner-dialog")).ownerDialogInput,
  runOwnerDialog: mocks.run,
}));
import { POST } from "../app/api/dashboard/representatives/[slug]/preview/route";

const published = { type: "published", version: 2 };
const profile = { name: "测试", ownerName: "林", intro: "", tone: "", identity: "", faq: [], boundaries: [] };
function ask(source: unknown = published) {
  return POST(new Request("http://localhost/preview", {
    method: "POST", body: JSON.stringify({ question: "期限？", history: [], source }),
  }), { params: Promise.resolve({ slug: "1234567" }) });
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.access.mockResolvedValue({ ownerId: "owner" });
});
it("requires owner access before reading any files", async () => {
  mocks.access.mockResolvedValue(null);
  expect((await ask()).status).toBe(401);
  expect(mocks.read).not.toHaveBeenCalled();
});
it("rejects client file overrides on a published version and refuses a stale version", async () => {
  expect((await ask({ ...published, fileIds: ["draft"] })).status).toBe(400);
  expect(mocks.read).not.toHaveBeenCalled();
  mocks.read.mockResolvedValue(null);
  expect((await ask()).status).toBe(409);
  expect(mocks.run).not.toHaveBeenCalled();
});
it("uses the server profile and passes only the selected version's excerpts to the trial", async () => {
  const documents = [{ title: "说明", text: "七天" }];
  mocks.read.mockResolvedValue({ profile, documents });
  mocks.run.mockResolvedValue({ type: "reply", text: "七天" });
  const res = await ask();
  expect(mocks.read).toHaveBeenCalledWith("owner", "1234567", published, "期限？");
  expect(mocks.run).toHaveBeenCalledWith({ question: "期限？", history: [], draft: profile },
    expect.anything(), { documents });
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(await res.json()).toEqual({ text: "七天" });
});
it("takes unsaved draft settings and never returns a model edit as an answer", async () => {
  mocks.read.mockResolvedValue({ documents: [] });
  mocks.run.mockResolvedValue({ type: "suggest" });
  expect((await ask({ type: "draft", profile, fileIds: [] })).status).toBe(502);
  expect(mocks.run).toHaveBeenCalledWith(expect.objectContaining({ draft: profile }),
    expect.anything(), { documents: [] });
});
