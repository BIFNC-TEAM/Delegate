import { beforeEach, describe, it, expect, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  runtime: vi.fn(),
  rep: vi.fn(),
  asset: vi.fn(),
  list: vi.fn(),
  read: vi.fn(),
}));
vi.mock("../src/representative-setup", () => ({
  getPublicRepresentativeRuntime: mocks.runtime,
}));
vi.mock("../src/prisma", () => ({
  prisma: {
    representative: { findUnique: mocks.rep },
    knowledgeAsset: { findFirst: mocks.asset, findMany: mocks.list },
  },
}));
vi.mock("../src/knowledge-storage", () => ({
  readKnowledgeSource: mocks.read,
  checksumKnowledgeSource: () => "verified-source",
}));
import { listWorkbenchDownloads, readWorkbenchDownload } from "../src/workbench-download";
beforeEach(() => {
  vi.resetAllMocks();
  mocks.runtime.mockResolvedValue({
    status: "available",
    setup: { knowledgeSettings: { files: [{ id: "a", allowDownload: true }] } },
  });
  mocks.rep.mockResolvedValue({
    id: "rep-id",
    ownerId: "owner",
    activeVersion: {
      snapshot: {
        knowledgeSettings: { files: [{ id: "a", allowDownload: true }] },
        knowledgeAssets: [
          { assetId: "a", checksum: "hash", processingVersion: 2 },
        ],
      },
    },
  });
  mocks.asset.mockResolvedValue({
    sourceObjectBucket: "bucket",
    sourceObjectKey: "key",
    sourceObjectChecksum: "verified-source",
    originalFileName: "test.md",
  });
  mocks.read.mockResolvedValue({
    bytes: new Uint8Array([1]),
    contentType: "text/plain",
  });
});
describe("published per-representative downloads", () => {
  it("lists only the exact published asset revision", async () => {
    mocks.list.mockResolvedValue([{ id: "a", title: "File" }]);
    expect(await listWorkbenchDownloads("rep")).toEqual([
      { id: "a", title: "File", url: "/reps/rep/knowledge/a/download" },
    ]);
    expect(mocks.list.mock.calls[0]![0].where).toMatchObject({
      ownerId: "owner", status: "READY", archivedAt: null,
      representativeLinks: { some: { representativeId: "rep-id", enabled: true, reviewStatus: "APPROVED" } },
      OR: [{ id: "a", checksum: "hash", processingVersion: 2 }],
    });
    mocks.rep.mockResolvedValue({ activeVersion: { snapshot: { knowledgeAssets: [] } } });
    expect(await listWorkbenchDownloads("rep")).toEqual([]);
    expect(mocks.list).toHaveBeenCalledTimes(1);
  });
  it("does not return bytes after revocation during storage I/O", async () => {
    mocks.read.mockImplementationOnce(async () => {
      mocks.runtime.mockResolvedValue({ status: "paused" });
      return { bytes: new Uint8Array([1]) };
    });
    await expect(readWorkbenchDownload("rep", "a")).rejects.toThrow("未开放下载");
    expect(mocks.read).toHaveBeenCalledTimes(1);
  });
  it("rejects a replaced source even when the extracted text is unchanged", async () => {
    mocks.asset.mockResolvedValue({ sourceObjectBucket: "bucket", sourceObjectKey: "key", sourceObjectChecksum: "other" });
    await expect(readWorkbenchDownload("rep", "a")).rejects.toThrow("已变更");
  });
  it("reads the pinned owner file without globally publicizing it", async () => {
    expect((await readWorkbenchDownload("rep", "a")).fileName).toBe("test.md");
    expect(mocks.asset).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          ownerId: "owner",
          checksum: "hash",
          processingVersion: 2,
          status: "READY",
          archivedAt: null,
        }),
      }),
    );
  });
  it.each(["paused", "not_found", "unpublished"])(
    "denies unavailable representative %s",
    async (status) => {
      mocks.runtime.mockResolvedValue({ status });
      await expect(readWorkbenchDownload("rep", "a")).rejects.toThrow();
      expect(mocks.read).not.toHaveBeenCalled();
    },
  );
  it("denies another file or a disabled download", async () => {
    await expect(readWorkbenchDownload("rep", "other")).rejects.toThrow();
    expect(mocks.asset).not.toHaveBeenCalled();
  });
  it("denies permission revoked by a newly published version", async () => {
    mocks.rep.mockResolvedValue({
      activeVersion: { snapshot: { knowledgeSettings: { files: [] } } },
    });
    await expect(readWorkbenchDownload("rep", "a")).rejects.toThrow();
    expect(mocks.read).not.toHaveBeenCalled();
  });
  it("denies stale, archived or missing original files", async () => {
    mocks.asset.mockResolvedValue(null);
    await expect(readWorkbenchDownload("rep", "a")).rejects.toThrow();
    expect(mocks.read).not.toHaveBeenCalled();
  });
});
