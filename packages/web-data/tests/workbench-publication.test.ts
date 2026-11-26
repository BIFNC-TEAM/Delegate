import { describe, it, expect, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { defaultKnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import {
  prepareWorkbenchPublication,
  syncWorkbenchPublishedLinks,
} from "../src/workbench-publication";
function fixture(rows: unknown[]) {
  const tx = {
    knowledgeAsset: { findMany: vi.fn().mockResolvedValue(rows) },
    knowledgeAssetRepresentative: { updateMany: vi.fn(), upsert: vi.fn() },
  };
  return { tx, client: tx as unknown as Prisma.TransactionClient };
}
describe("knowledge publication preparation", () => {
  it("pins selected ready files in draft order without changing live links", async () => {
    const { tx, client } = fixture([
      { id: "a", checksum: "h", processingVersion: 3 },
    ]);
    const value = await prepareWorkbenchPublication(client, {
      ownerId: "owner",
      settings: defaultKnowledgeSettings(["a"]),
      faq: [],
    });
    expect(value.links[0]?.asset.processingVersion).toBe(3);
    expect(tx.knowledgeAsset.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          ownerId: "owner",
          status: "READY",
          archivedAt: null,
        }),
      }),
    );
    expect(tx.knowledgeAssetRepresentative.upsert).not.toHaveBeenCalled();
  });
  it("rejects missing, foreign or unready references", async () => {
    const { client } = fixture([]);
    await expect(
      prepareWorkbenchPublication(client, {
        ownerId: "o",
        settings: defaultKnowledgeSettings(["a"]),
        faq: [],
      }),
    ).rejects.toThrow("未就绪");
  });
  it("rejects stale featured FAQ references", async () => {
    const { client } = fixture([]);
    await expect(
      prepareWorkbenchPublication(client, {
        ownerId: "o",
        settings: {
          ...defaultKnowledgeSettings(),
          featuredFaqIds: ["missing"],
        },
        faq: [],
      }),
    ).rejects.toThrow("不存在");
  });
  it("syncs QA links without granting global download permissions", async () => {
    const { tx, client } = fixture([]);
    await syncWorkbenchPublishedLinks(client, "rep", ["a"]);
    expect(tx.knowledgeAssetRepresentative.updateMany).toHaveBeenCalledWith({
      where: { representativeId: "rep", assetId: { notIn: ["a"] } },
      data: { enabled: false },
    });
    expect(tx.knowledgeAssetRepresentative.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          representativeId: "rep",
          usageMode: "QA_SOURCE",
        }),
      }),
    );
  });
});
