import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  access: vi.fn(),
  release: vi.fn(),
  findMany: vi.fn(),
  findFirst: vi.fn(),
  readKnowledgeSource: vi.fn(),
}));

vi.mock("../src/prisma", () => ({
  prisma: {
    representative: { findUnique: mocks.release },
    knowledgeAsset: {
      findMany: mocks.findMany,
      findFirst: mocks.findFirst,
    },
  },
}));

vi.mock("../src/representative-setup", () => ({ getPublicRepresentativeAccess: mocks.access }));
vi.mock("../src/knowledge-storage", async original => ({
  ...await original<typeof import("../src/knowledge-storage")>(),
  readKnowledgeSource: mocks.readKnowledgeSource,
}));

import {
  resolveGovernedPublicMaterialDeliveries,
  resolveGovernedPublicMaterialDownload,
} from "../src/public-material-delivery";

import { checksumKnowledgeSource } from "../src/knowledge-storage";

const bytes = Buffer.from("pinned PDF");
const original = { sourceObjectBucket: "bucket", sourceObjectKey: "key", sourceObjectChecksum: checksumKnowledgeSource(bytes) };
const link = "https://cdn.example.test/guide.pdf";
const issuance = { representativeId: "rep-1", representativeSlug: "demo", queryText: "指南" };
const pin = { assetId: "asset-1", checksum: "sha256-v1", processingVersion: 4 };
function release(versionId = "v1", snapshot: unknown = { knowledgeAssets: [pin] }) {
  return { id: "rep-1", ownerId: "owner", activeVersion: { id: versionId, snapshot, representativeId: "rep-1", status: "PUBLISHED" } };
}
const issuedAt = new Date("2026-08-14T08:00:00.000Z");

describe("governed public material delivery", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.access.mockResolvedValue({ status: "available", setup: { id: "rep-1" } });
    mocks.release.mockResolvedValue(release());
    vi.stubEnv("DATABASE_URL", "postgresql://test");
    vi.stubEnv("PUBLIC_MATERIAL_LINK_SECRET", "public-material-test-secret");
    vi.stubEnv("NEXT_PUBLIC_REPRESENTATIVE_URL", "https://reps.example.test");
    mocks.findMany.mockResolvedValue([{
      id: "asset-1", sourceUrl: link, sourceObjectBucket: null, sourceObjectKey: null,
      title: "公开指南",
      summary: "服务与交付说明",
      checksum: "sha256-v1",
      sourceObjectChecksum: null,
      processingVersion: 4,
      tags: ["服务"],
      autoTags: ["指南"],
      updatedAt: issuedAt,
    }]);
    mocks.findFirst.mockResolvedValue({
      id: "asset-1",
      title: "公开指南",
      originalFileName: "guide.pdf",
      mimeType: "application/pdf",
      sourceUrl: "https://cdn.example.test/guide.pdf",
      sourceObjectBucket: null,
      sourceObjectKey: null,
      sourceObjectChecksum: null,
      checksum: "sha256-v1",
      processingVersion: 4,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("issues a short-lived version-bound link and rechecks publication on download", async () => {
    const [delivery] = await resolveGovernedPublicMaterialDeliveries({
      representativeId: "rep-1",
      representativeSlug: "demo",
      queryText: "请发服务指南",
      now: issuedAt,
    });

    expect(delivery?.url).toMatch(
      /^https:\/\/reps\.example\.test\/reps\/demo\/materials\/asset-1\/download\?token=/,
    );
    const token = new URL(delivery!.url, "https://delegate.test")
      .searchParams.get("token")!;
    await expect(resolveGovernedPublicMaterialDownload({
      representativeSlug: "demo",
      assetId: "asset-1",
      token,
      now: new Date("2026-08-14T08:05:00.000Z"),
    })).resolves.toEqual({
      kind: "redirect",
      url: "https://cdn.example.test/guide.pdf",
      fileName: "guide.pdf",
      processingVersion: 4,
    });
    expect(mocks.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "asset-1",
        processingVersion: 4,
        representativeLinks: expect.any(Object),
      }),
    }));
  });

  it("rejects expired links before querying the asset", async () => {
    const [delivery] = await resolveGovernedPublicMaterialDeliveries({
      representativeId: "rep-1",
      representativeSlug: "demo",
      queryText: "指南",
      now: issuedAt,
    });
    const token = new URL(delivery!.url, "https://delegate.test")
      .searchParams.get("token")!;

    await expect(resolveGovernedPublicMaterialDownload({
      representativeSlug: "demo",
      assetId: "asset-1",
      token,
      now: new Date("2026-08-14T08:11:00.000Z"),
    })).rejects.toMatchObject({ statusCode: 410 });
    expect(mocks.findFirst).not.toHaveBeenCalled();
  });

  it("invalidates an issued link when the published content checksum changes", async () => {
    const [delivery] = await resolveGovernedPublicMaterialDeliveries({
      representativeId: "rep-1",
      representativeSlug: "demo",
      queryText: "指南",
      now: issuedAt,
    });
    const token = new URL(delivery!.url, "https://delegate.test")
      .searchParams.get("token")!;
    mocks.findFirst.mockResolvedValueOnce({
      title: "公开指南",
      originalFileName: "guide.pdf",
      mimeType: "application/pdf",
      sourceUrl: "https://cdn.example.test/guide.pdf",
      sourceObjectBucket: null,
      sourceObjectKey: null,
      sourceObjectChecksum: null,
      checksum: "sha256-v2",
      processingVersion: 4,
    });

    await expect(resolveGovernedPublicMaterialDownload({
      representativeSlug: "demo",
      assetId: "asset-1",
      token,
      now: new Date("2026-08-14T08:05:00.000Z"),
    })).rejects.toMatchObject({ statusCode: 410 });
  });

  async function issueOriginal() {
    const row = { id: "asset-1", title: "Guide", summary: "", tags: [], autoTags: [], updatedAt: issuedAt,
      ...original, checksum: pin.checksum, processingVersion: pin.processingVersion, sourceUrl: null };
    mocks.release.mockResolvedValue(release("v1", { knowledgeAssets: [{ ...pin, sourceObjectChecksum: original.sourceObjectChecksum }] }));
    mocks.findMany.mockResolvedValue([row]);
    mocks.findFirst.mockResolvedValue(row);
    mocks.readKnowledgeSource.mockResolvedValue({ bytes, contentType: "application/pdf" });
    const [delivery] = await resolveGovernedPublicMaterialDeliveries({ ...issuance, now: issuedAt });
    const token = new URL(delivery!.url).searchParams.get("token")!;
    return () => resolveGovernedPublicMaterialDownload({ representativeSlug: "demo", assetId: "asset-1", token, now: issuedAt });
  }
  it("serves an exact approved original after checking the release and byte checksum", async () => {
    const download = await issueOriginal();
    await expect(download()).resolves.toMatchObject({ kind: "bytes", bytes });
    expect(mocks.findFirst).toHaveBeenCalledTimes(2);
  });
  it("never issues links for an unpublished asset or for the workbench protocol", async () => {
    for (const snapshot of [{ knowledgeAssets: [] }, { knowledgeAssets: [pin], knowledgeSettings: { files: [] } }]) {
      mocks.release.mockResolvedValue(release("v1", snapshot));
      expect(await resolveGovernedPublicMaterialDeliveries({ ...issuance, now: issuedAt })).toEqual([]);
    }
  });
  it("does not authorize a file without the original checksum frozen at publication", async () => {
    const download = await issueOriginal();
    mocks.release.mockResolvedValue(release());
    await expect(download()).rejects.toMatchObject({ statusCode: expect.toBeOneOf([403, 404, 410]) });
    expect(mocks.readKnowledgeSource).not.toHaveBeenCalled();
  });
  it("refuses a link after switching versions even when the asset is unchanged", async () => {
    const download = await issueOriginal();
    mocks.release.mockResolvedValue(release("v2", { knowledgeAssets: [{ ...pin, sourceObjectChecksum: original.sourceObjectChecksum }] }));
    await expect(download()).rejects.toMatchObject({ statusCode: 410 });
    expect(mocks.readKnowledgeSource).not.toHaveBeenCalled();
  });
  it("refuses a moved external link even when extracted text is unchanged", async () => {
    const [delivery] = await resolveGovernedPublicMaterialDeliveries({ ...issuance, now: issuedAt });
    const token = new URL(delivery!.url).searchParams.get("token")!;
    mocks.findFirst.mockResolvedValueOnce({
      ...pin, id: pin.assetId, title: "Guide", sourceUrl: "https://cdn.example.test/other.pdf",
      sourceObjectBucket: null, sourceObjectKey: null, sourceObjectChecksum: null,
    });
    await expect(resolveGovernedPublicMaterialDownload({
      representativeSlug: "demo", assetId: pin.assetId, token, now: issuedAt,
    })).rejects.toMatchObject({ statusCode: 410 });
  });

  it("rejects a stale link after owner transfer", async () => {
    const download = await issueOriginal();
    mocks.release.mockResolvedValue({ ...release("v1", {
      knowledgeAssets: [{ ...pin, sourceObjectChecksum: original.sourceObjectChecksum }],
    }), ownerId: "new-owner" });
    await expect(download()).rejects.toMatchObject({ statusCode: 410 });
    expect(mocks.readKnowledgeSource).not.toHaveBeenCalled();
  });

  it("rejects replaced bytes for an unchanged file row", async () => {
    const download = await issueOriginal();
    mocks.readKnowledgeSource.mockResolvedValue({ bytes: Buffer.from("other PDF") });
    await expect(download()).rejects.toMatchObject({ statusCode: 410 });
  });
  it.each(["binding", "channel"] as const)("refuses delivery when the %s is revoked during the read", async kind => {
    const download = await issueOriginal();
    mocks.readKnowledgeSource.mockImplementationOnce(async () => {
      if (kind === "binding") mocks.findFirst.mockResolvedValue(null);
      else mocks.access.mockResolvedValue({ status: "paused" });
      return { bytes, contentType: "application/pdf" };
    });
    await expect(download()).rejects.toMatchObject({ statusCode: expect.toBeOneOf([403, 404, 410]) });
  });
});
