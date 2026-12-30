import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ access: vi.fn(), read: vi.fn(), trial: vi.fn(), run: vi.fn() }));
vi.mock("../app/api/dashboard/auth", () => ({
  requireDashboardRepresentativeAccess: mocks.access,
  dashboardAuthErrorResponse: () => null,
}));
vi.mock("@delegate/web-data", () => ({ readDraftPreviewContext: mocks.read, runPublishedPreview: mocks.trial }));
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
  expect(mocks.trial).not.toHaveBeenCalled();
});
it("rejects client file overrides on a published version and refuses a stale version", async () => {
  expect((await ask({ ...published, fileIds: ["draft"] })).status).toBe(400);
  expect(mocks.read).not.toHaveBeenCalled();
  mocks.trial.mockResolvedValue(null);
  expect((await ask()).status).toBe(409);
  expect(mocks.run).not.toHaveBeenCalled();
});
it("requires a server-selected snapshot for the published version, never the draft/dialog path", async () => {
  const receipt = { text: "七天", version: 2, snapshotId: "S2", basis: "b", historyProof: "h" };
  mocks.trial.mockResolvedValue(receipt);
  const res = await ask();
  expect(mocks.trial).toHaveBeenCalledWith({ ownerId: "owner", slug: "1234567", source: published,
    question: "期限？", history: [] }, expect.anything());
  expect(mocks.read).not.toHaveBeenCalled();
  expect(mocks.run).not.toHaveBeenCalled();
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(await res.json()).toEqual(receipt);
  expect((await ask({ ...published, snapshotId: "S1" })).status).toBe(400);
  expect(mocks.trial).toHaveBeenCalledTimes(1);
});
it("does not reuse a previous snapshot or return stale results when the current one is missing", async () => {
  mocks.trial.mockResolvedValue(null);
  const res = await ask({ ...published, basis: "a".repeat(64), historyProof: "b".repeat(64) });
  expect(res.status).toBe(409);
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(mocks.trial).toHaveBeenCalledTimes(1);
  expect(mocks.run).not.toHaveBeenCalled();
});
it("takes unsaved draft settings and never returns a model edit as an answer", async () => {
  mocks.read.mockResolvedValue({ documents: [] });
  mocks.run.mockResolvedValue({ type: "suggest" });
  expect((await ask({ type: "draft", profile, fileIds: [] })).status).toBe(502);
  expect(mocks.run).toHaveBeenCalledWith(expect.objectContaining({ draft: profile }),
    expect.anything(), { documents: [] });
});
