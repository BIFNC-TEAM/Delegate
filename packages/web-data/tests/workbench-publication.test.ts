import { describe, it, expect, vi } from "vitest";
import type { OwnerBillingCatalog } from "../src/owner-billing-products";
import type { Prisma } from "@prisma/client";
import { defaultKnowledgeSettings } from "@delegate/domain/representative-knowledge-settings";
import {
  prepareWorkbenchPublication, WorkbenchPublicationConflict, readPublicationPricing, publicationPricingIssue,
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

describe("publication pricing without billing access", () => {
  const scope = { ownerId: "owner", representativeSlug: "rep" };
  const member = { organizationId: "org", canManagePolicies: true, canManageBilling: false, canApproveCompute: false };
  const owner = { organizationId: member.organizationId, organizationMember: member };
  const catalog = {
    representative: {
      id: "onboarding-rep", slug: "rep", name: "Agent", humanInLoop: true, tipsEnabled: false,
      accessMode: "CREDITS_ONLY", handoffAccessMode: "PACKAGE_REQUIRED", freeReplyLimit: 0,
    },
    hasPurchasableHandoff: false, revenueSharePolicy: null,
    products: [{
      id: "product-secret", status: "ACTIVE", kind: "SERVICE_PACKAGE", name: "内部套餐",
      activePriceVersion: { id: "price-secret", amountMinor: 73300, entitlementUnits: 100, handoffAllowance: "NONE" },
    }],
  } as OwnerBillingCatalog;

  it("exposes only the check result and sanitizes live handoff conflicts", async () => {
    const load = vi.fn().mockResolvedValue(catalog);
    expect(await readPublicationPricing(scope, owner, load)).toBe("blocked");
    expect(load).toHaveBeenCalledWith(scope);
    expect(publicationPricingIssue(catalog, owner)).toBe("价格或人工权益校验未通过，请联系账务管理员。");
    const valid = { ...catalog, representative: { ...catalog.representative, handoffAccessMode: "FREE" as const } };
    load.mockResolvedValue(valid);
    expect(await readPublicationPricing(scope, owner, load)).toBe("passed");
    expect(publicationPricingIssue(valid, owner)).toBe("");
  });

  it("requires a current policy grant and fails closed on lookup failures", async () => {
    const load = vi.fn().mockRejectedValue(new Error("unavailable"));
    for (const grants of [null, { ...member, canManagePolicies: false, canManageBilling: true },
      { ...member, organizationId: "other" }]) {
      await expect(readPublicationPricing(scope, { ...owner, organizationMember: grants }, load))
        .rejects.toMatchObject({ statusCode: 403 });
    }
    expect(load).not.toHaveBeenCalled();
    await expect(readPublicationPricing(scope, owner, load)).rejects.toThrow("unavailable");
  });

  it("leaves catalog access on the protected endpoint for billing managers", async () => {
    const load = vi.fn();
    for (const manager of [{ ...owner, organizationMember: { ...member, canManageBilling: true } },
      { organizationId: null, organizationMember: null }]) {
      expect(await readPublicationPricing(scope, manager, load)).toBe("catalog");
      expect(publicationPricingIssue(catalog, manager)).toContain("内部套餐");
    }
    expect(load).not.toHaveBeenCalled();
  });
});
