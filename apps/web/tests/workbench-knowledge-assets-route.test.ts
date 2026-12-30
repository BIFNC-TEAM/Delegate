import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "../app/api/dashboard/representatives/[slug]/knowledge-assets/route";
import { POST as upload } from "../app/api/dashboard/knowledge-assets/route";
import { POST as action } from "../app/api/dashboard/knowledge-assets/[assetId]/actions/route";

const db = vi.hoisted(() => ({
  access: vi.fn(), bindings: vi.fn(), assets: vi.fn(), files: vi.fn(), conflicts: vi.fn(),
  retry: vi.fn(), recover: vi.fn(), reprocess: vi.fn(), enqueue: vi.fn(), create: vi.fn(), read: vi.fn(),
}));
vi.mock("../app/api/dashboard/auth", () => ({
  dashboardAuthErrorResponse: () => null,
  requireDashboardRepresentativeAccess: db.access, requireDashboardApiOwnerSession: db.access,
}));
vi.mock("@delegate/web-data", () => ({
  resolveKnowledgeLibraryOwnerId: (id: string) => id, KnowledgeLibraryError: class extends Error {
    constructor(message: string, public statusCode: number) { super(message); }
  },
  retryWorkbenchKnowledgeFile: db.retry,
  listWorkbenchKnowledgeBindingIds: db.bindings, listKnowledgeAssets: db.assets, listWorkbenchKnowledgeFiles: db.files,
  enqueueKnowledgeIndexRecovery: db.recover, queueKnowledgeAssetProcessing: db.reprocess, enqueueKnowledgeIngestion: db.enqueue,
  findKnowledgeFileConflicts: db.conflicts, getKnowledgeAsset: db.read, createKnowledgeAsset: db.create,
  checksumKnowledgeSource: () => "checksum", detectKnowledgeFileKind: () => "txt",
  resolveUniqueKnowledgeAssetTitle: () => "FAQ", storeKnowledgeSource: async () => ({ objectKey: "internal", bucket: "bucket" }),
}));

const id = "asset";
const visible = { id, title: "FAQ", kind: "txt", originalFileName: "FAQ.txt", status: "processing" };
const privateAsset = { ...visible, sourceObjectKey: "internal", sourceObjectBucket: "bucket", extractedText: "private" };
const origin = "https://dashboard.test/api/dashboard/";
const get = (search: string) => GET(new Request(origin + "representatives/1234567/knowledge-assets" + search),
  { params: Promise.resolve({ slug: "1234567" }) });

describe("workbench knowledge projections", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.access.mockResolvedValue({ ownerId: "owner" });
    db.assets.mockResolvedValue([privateAsset]);
    db.files.mockResolvedValue([visible]);
    db.bindings.mockResolvedValue([id]);
    db.read.mockResolvedValue(privateAsset);
    db.create.mockResolvedValue(privateAsset);
    db.recover.mockResolvedValue(privateAsset);
    db.retry.mockResolvedValue(privateAsset);
    db.reprocess.mockResolvedValue({ asset: privateAsset, queued: true });
  });

  it("returns only enabled binding ids to the setup page and keeps the existing files and legacy views", async () => {
    const response = await get("?view=bindings");
    expect(await response.json()).toEqual({ selectedAssetIds: [id] });
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(db.access).toHaveBeenCalledWith("1234567");
    expect(db.bindings).toHaveBeenCalledWith("owner", "1234567");
    expect(await (await get("?view=files")).json()).toEqual({ assets: [visible] });
    expect(db.assets).not.toHaveBeenCalled();
    expect(await (await get("")).json()).toEqual({ assets: [privateAsset] });
  });

  it.each(["created", "skipped_duplicate"])("keeps storage and body fields out of the %s acknowledgement", async outcome => {
    db.conflicts.mockResolvedValue({ exact: outcome === "created" ? null : { id } });
    const body = new FormData();
    body.set("file", new Blob(["synthetic"]), "FAQ.txt");
    const response = await upload(new Request(origin + "knowledge-assets?view=files", { method: "POST", body }));
    expect(response.status).toBe(outcome === "created" ? 201 : 200);
    const data = await response.json();
    expect(data.upload.outcome).toBe(outcome);
    expect(data.asset).toEqual(visible);
    expect(response.headers.get("cache-control")).toContain("no-store");
  });

  it.each(["retry_index", "reprocess"])("limits the %s receipt without changing the library response", async kind => {
    const run = (suffix: string) => action(new Request(origin + "knowledge-assets/asset/actions" + suffix, {
      method: "POST", body: JSON.stringify({ action: kind }),
    }), { params: Promise.resolve({ assetId: id }) });
    const response = await run("?view=files");
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ asset: { id, status: "processing" } });
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(db.retry).toHaveBeenCalledWith("owner", id, kind);
    expect(db.recover).not.toHaveBeenCalled();
    expect(db.reprocess).not.toHaveBeenCalled();
    expect(await (await run("")).json()).toEqual({ asset: privateAsset });
    expect(kind === "retry_index" ? db.recover : db.reprocess).toHaveBeenCalledWith("owner", id);
  });

  it("does not include unexpected storage or query details in workbench errors", async () => {
    const hidden = new Error("private-bucket/source-object-key");
    db.bindings.mockRejectedValueOnce(hidden);
    db.files.mockRejectedValueOnce(hidden);
    db.conflicts.mockRejectedValueOnce(hidden);
    db.retry.mockRejectedValueOnce(hidden);
    const body = new FormData();
    body.set("file", new Blob(["fixture"]), "FAQ.txt");
    for (const result of [
      await get("?view=bindings"), await get("?view=files"),
      await upload(new Request(origin + "knowledge-assets?view=files", { method: "POST", body })),
      await action(new Request(origin + "knowledge-assets/asset/actions?view=files", {
        method: "POST", body: JSON.stringify({ action: "reprocess" }),
      }), { params: Promise.resolve({ assetId: id }) }),
    ]) {
      expect(result.status).toBe(500);
      expect(result.headers.get("cache-control")).toContain("no-store");
      expect.soft(await result.text()).not.toContain(hidden.message);
    }
  });

  it("reports stale workbench retries without falling back to the legacy mutation", async () => {
    const { KnowledgeLibraryError } = await import("@delegate/web-data");
    db.retry.mockRejectedValueOnce(new KnowledgeLibraryError("请刷新", 409));
    const response = await action(new Request(origin + "knowledge-assets/asset/actions?view=files", {
      method: "POST", body: JSON.stringify({ action: "retry_index" }),
    }), { params: Promise.resolve({ assetId: id }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "请刷新" });
    expect(db.recover).not.toHaveBeenCalled();
  });
});
