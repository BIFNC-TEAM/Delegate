import { describe, it, expect, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { defaultKnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import {
  prepareWorkbenchPublication, WorkbenchPublicationConflict,
} from "../src/workbench-publication";
function fixture(rows: unknown[]) {
  const tx = {
    $executeRaw: vi.fn(), $queryRaw: vi.fn(),
    knowledgeAsset: { findMany: vi.fn().mockResolvedValue(rows) },
    knowledgeAssetRepresentative: { findMany: vi.fn().mockResolvedValue([]), upsert: vi.fn() },
  };
  return { tx, client: tx as unknown as Prisma.TransactionClient };
}
describe("knowledge publication preparation", () => {
  it("pins selected ready files in draft order without changing live links", async () => {
    const { tx, client } = fixture([
      { id: "a", checksum: "h", processingVersion: 3 },
    ]);
    const value = await prepareWorkbenchPublication(client, { representativeId: "rep",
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
      prepareWorkbenchPublication(client, { representativeId: "rep",
        ownerId: "o",
        settings: defaultKnowledgeSettings(["a"]),
        faq: [],
      }),
    ).rejects.toThrow(WorkbenchPublicationConflict);
  });
  it("rejects stale featured FAQ references", async () => {
    const { client } = fixture([]);
    await expect(
      prepareWorkbenchPublication(client, { representativeId: "rep",
        ownerId: "o",
        settings: {
          ...defaultKnowledgeSettings(),
          featuredFaqIds: ["missing"],
        },
        faq: [],
      }),
    ).rejects.toThrow(WorkbenchPublicationConflict);
  });
});
