import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  find: vi.fn(), query: vi.fn(), published: vi.fn(),
}));
vi.mock("../src/prisma", () => ({
  prisma: {
    $transaction: (read: (tx: unknown) => unknown) =>
      read({ representative: { findFirst: mocks.find }, $queryRaw: mocks.query }),
  },
}));
vi.mock("../src/conversation-platform", () => ({ publishedPreview: mocks.published }));
import { readPreviewContext } from "../src/representative-preview";

const rep = {
  id: "rep", owner: { displayName: "林" },
  activeVersion: { id: "version-id", versionNumber: 4, snapshot: {} },
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.find.mockResolvedValue(rep);
  mocks.query.mockResolvedValue([]);
});

it("refuses missing representatives and old versions before querying materials", async () => {
  mocks.find.mockResolvedValueOnce(null);
  expect(await readPreviewContext("creator", "slug", { type: "draft", fileIds: ["asset"] }, "Q")).toBeNull();
  expect(mocks.find).toHaveBeenCalledWith(expect.objectContaining({ where: { ownerId: "creator", slug: "slug" } }));
  expect(await readPreviewContext("creator", "slug", { type: "published", version: 3 }, "Q")).toBeNull();
  expect(mocks.query).not.toHaveBeenCalled();
});
it("never falls back to published documents when the draft selection is empty", async () => {
  expect(await readPreviewContext("creator", "slug", { type: "draft", fileIds: [] }, "Q"))
    .toEqual({ profile: undefined, documents: [] });
  expect(mocks.query).not.toHaveBeenCalled();
  expect(mocks.published).not.toHaveBeenCalled();
});
it("uses current owner assets for draft only and pinned text for the published version", async () => {
  await readPreviewContext("creator", "slug", { type: "draft", fileIds: ["new"] }, "QL827");
  const draft = mocks.query.mock.calls[0]![0];
  expect(draft.values).toEqual(expect.arrayContaining(["new", "creator", "ql827"]));
  expect(draft.sql).toContain("status = 'READY'");
  mocks.published.mockReturnValue({
    name: "旧版", tagline: "介绍", tone: "", knowledgePack: { faq: [], identitySummary: "" }, fileIds: ["old"],
  });
  const context = await readPreviewContext("creator", "slug", { type: "published", version: 4 }, "QL827");
  expect(context?.profile?.name).toBe("旧版");
  const published = mocks.query.mock.calls[1]![0];
  expect(published.values).toEqual(expect.arrayContaining(["old", "creator", "version-id", "rep"]));
  expect(published.values).not.toContain("new");
  expect(published.sql).toContain('r."safeText"');
  expect(published.sql).toContain("link.enabled");
});
