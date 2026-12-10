import type { Prisma } from "@prisma/client";
import { knowledgeSettingsSchema } from "@delegate/domain/representative-knowledge-settings";

/** Validate immutable publication pins inside the caller's transaction. */
export async function prepareWorkbenchPublication(
  tx: Prisma.TransactionClient,
  input: {
    ownerId: string;
    settings: unknown;
    faq: unknown;
  },
) {
  const settings = knowledgeSettingsSchema.parse(input.settings);
  const faq = Array.isArray(input.faq)
    ? (input.faq as Array<{ id?: string }>)
    : [];
  if (settings.featuredFaqIds.some((id) => !faq.some((item) => item.id === id)))
    throw new Error("常见问题展示项已不存在，请重新选择。");
  const rows = await tx.knowledgeAsset.findMany({
    where: {
      id: { in: settings.files.map((f) => f.id) },
      ownerId: input.ownerId,
      archivedAt: null,
      status: "READY",
      checksum: { not: null },
    },
    select: { id: true, checksum: true, processingVersion: true },
  });
  if (rows.length !== settings.files.length)
    throw new Error("部分知识文件未就绪或已不可用，请处理后再发布。");
  return {
    settings,
    links: settings.files.map((file) => ({
      assetId: file.id,
      asset: rows.find((row) => row.id === file.id)!,
    })),
  };
}

export async function syncWorkbenchPublishedLinks(
  tx: Prisma.TransactionClient,
  representativeId: string,
  assetIds: string[],
) {
  await tx.knowledgeAssetRepresentative.updateMany({
    where: { representativeId, assetId: { notIn: assetIds } },
    data: { enabled: false },
  });
  for (const assetId of assetIds)
    await tx.knowledgeAssetRepresentative.upsert({
      where: { assetId_representativeId: { assetId, representativeId } },
      create: {
        assetId,
        representativeId,
        enabled: true,
        reviewStatus: "APPROVED",
        usageMode: "QA_SOURCE",
      },
      update: {
        enabled: true,
        reviewStatus: "APPROVED",
        usageMode: "QA_SOURCE",
      },
    });
}

// Release remains gated until the live agent can execute all configured service boundaries.
export function workbenchPublicationRestriction(): string | null {
  return "新版服务边界执行尚未接通，暂不能发布或启用此版本。";
}

export class WorkbenchPublicationConflict extends Error {
  constructor(message: string) { super(message); }
}
