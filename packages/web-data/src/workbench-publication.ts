import { lockKnowledgeBindings, syncKnowledgeBindings } from "./knowledge-library";
import type { Prisma } from "@prisma/client";
import { knowledgeSettingsSchema } from "@delegate/domain/representative-knowledge-settings";

import { assertOwnerCanManageSkills, hasOwnerOrganizationPermission } from "./owner-access";
import { getOwnerRepresentativeBillingCatalog, type OwnerBillingCatalog } from "./owner-billing-products";
import { pricingIssue, restrictedPriceConflict } from "./workbench-price-check";

type OwnerGrants = Parameters<typeof hasOwnerOrganizationPermission>[0];

// Keep details on the billing endpoint. The operations snapshot carries only
// the outcome of our own check for members who cannot query that endpoint.
export async function readPublicationPricing(
  scope: { ownerId: string; representativeSlug: string },
  owner: OwnerGrants,
  loadCatalog = getOwnerRepresentativeBillingCatalog,
): Promise<"catalog" | "passed" | "blocked"> {
  await assertOwnerCanManageSkills(scope.ownerId, async () => owner);
  if (hasOwnerOrganizationPermission(owner, "canManageBilling")) return "catalog";
  const catalog = await loadCatalog(scope);
  return pricingIssue(catalog) ? "blocked" : "passed";
}

// Publish and restore both recheck the full catalog under their existing locks.
// A detailed conflict can include names, prices and handoff terms.
export function publicationPricingIssue(catalog: OwnerBillingCatalog, owner: OwnerGrants) {
  const issue = pricingIssue(catalog);
  return issue && !hasOwnerOrganizationPermission(owner, "canManageBilling") ? restrictedPriceConflict : issue;
}

export const workbenchGroupActivation = {
  mention_only: "MENTION_ONLY",
  reply_or_mention: "REPLY_OR_MENTION",
  always: "ALWAYS",
} as const;

/** Validate immutable publication pins inside the caller's transaction. */
export async function prepareWorkbenchPublication(
  tx: Prisma.TransactionClient,
  input: {
    ownerId: string;
    representativeId: string;
    settings: unknown;
    faq: unknown;
  },
) {
  const settings = knowledgeSettingsSchema.parse(input.settings);
  const faq = Array.isArray(input.faq)
    ? (input.faq as Array<{ id?: string }>)
    : [];
  if ([...settings.featuredFaqIds, ...Object.keys(settings.faqSources ?? {})].some((id) => !faq.some((item) => item.id === id)))
    throw new WorkbenchPublicationConflict("常见问题展示项已不存在，请重新选择。");
  const affected = await lockKnowledgeBindings(tx, input.ownerId, input.representativeId, settings.files.map(f => f.id));
  const rows = await tx.knowledgeAsset.findMany({
    where: {
      id: { in: settings.files.map((f) => f.id) },
      ownerId: input.ownerId,
      archivedAt: null,
      visibility: { in: ["OWNER_ONLY", "SELECTED_REPRESENTATIVES", "PUBLIC_MATERIAL"] },
      status: "READY",
      checksum: { not: null },
    },
    select: { id: true, checksum: true, processingVersion: true, title: true,
      sourceObjectKey: true, sourceObjectBucket: true, sourceObjectChecksum: true },
  });
  if (rows.length !== settings.files.length)
    throw new WorkbenchPublicationConflict("部分知识文件未就绪或已不可用，请等待处理完成，或检查文件后重试。");
  return {
    settings, affected,
    links: settings.files.map((file) => ({
      assetId: file.id,
      asset: rows.find((row) => row.id === file.id)!,
    })),
  };
}

export async function syncWorkbenchPublishedLinks(
  tx: Prisma.TransactionClient,
  representative: { id: string; slug: string; ownerId: string },
  prepared: Awaited<ReturnType<typeof prepareWorkbenchPublication>>,
) {
  return syncKnowledgeBindings(tx, representative.ownerId, representative,
    prepared.settings.files.map(file => file.id), prepared.affected, true);
}

export function workbenchPublicationRestriction(): string | null {
  return process.env.DELEGATE_WORKBENCH_PUBLICATION === "true"
    ? null : "当前环境尚未启用新版对外代理发布。";
}

export class WorkbenchPublicationConflict extends Error {
  constructor(message: string, readonly code?: "publication_price_conflict") { super(message); }
}
