import { originalChecksum } from "./workbench-original-pins";
import { knowledgeIngestionContext, KnowledgeProcessingPending, KNOWLEDGE_INGESTION_FOREGROUND_ATTEMPTS, lockKnowledgeAssetRows, type IngestionCheckpoint } from "./knowledge-ingestion-context";
import { KnowledgeResponseLimitError, readKnowledgeResponse } from "./knowledge-response";
import { KNOWLEDGE_FILE_BYTES, KNOWLEDGE_TEXT_CHARACTERS, knowledgeTextLimitMessage, requiresKnowledgeSourceChange } from "@delegate/domain/knowledge-limits";
import { knowledgeTitleSchema, knowledgeOriginalFileNameSchema } from "./knowledge-filenames";
import { createHash, randomUUID } from "node:crypto";
import { BlockList, isIP } from "node:net";
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { Agent } from "undici";

import JSZip from "jszip";
import { PDFParse } from "pdf-parse";
import {
  KnowledgeAssetKind,
  KnowledgeAssetReviewStatus,
  KnowledgeAssetStatus,
  KnowledgeAssetUsageMode,
  KnowledgeAssetVisibility,
  KnowledgeProcessingLogLevel,
  type Prisma,
} from "@prisma/client";
import { z } from "zod";

import { demoRepresentative } from "@delegate/domain";

import { prisma } from "./prisma";
import { nextObsidianFileName, obsidianImportSchema, type ObsidianImportMetadata } from "./knowledge-obsidian";
import { notionImportSchema, type NotionImportMetadata } from "./notion/types";
import { isKnowledgeVerificationPage, knowledgeBrowserCaptureSchema, knowledgeCaptureUrlSchema, type KnowledgeBrowserCapture } from "./knowledge-web-capture";
import {
  extractDocumentWithMinerU,
  MinerUError,
} from "./mineru";
import {
  buildKnowledgeOwnerObjectPrefix,
  deleteKnowledgeSource,
  readKnowledgeSource,
} from "./knowledge-storage";
import { buildRepresentativeKnowledgeUri, buildWorkspaceKnowledgeUri, indexKnowledgeText, removeKnowledgeTextIndex } from "./knowledge-vector";
import { queueKnowledgeIndexCleanup } from "./knowledge-index-cleanup";
import { knowledgeBindingKey } from "./knowledge-scoped-index";

const MAX_FILE_BYTES = KNOWLEDGE_FILE_BYTES;
const MAX_SOURCE_CHARACTERS = KNOWLEDGE_TEXT_CHARACTERS;
const URL_TIMEOUT_MS = 12_000;

const assetKindSchema = z.enum([
  "pdf",
  "docx",
  "pptx",
  "xlsx",
  "image",
  "txt",
  "markdown",
  "url",
  "text",
]);
const assetVisibilitySchema = z.enum([
  "owner_only",
  "organization_shared",
  "selected_representatives",
  "public_material",
]);
const usageModeSchema = z.enum(["qa_source", "public_material", "both"]);
const reviewStatusSchema = z.enum(["pending", "approved", "rejected"]);
const fileAssetKindSchema = z.enum(["pdf", "docx", "pptx", "xlsx", "image", "txt", "markdown"]);
const minerUFileExtensions = new Set(["pdf", "docx", "pptx", "xlsx", "png", "jpg", "jpeg"]);

const representativeLinkSchema = z.object({
  representativeId: z.string().trim().min(1),
  usageMode: usageModeSchema.default("qa_source"),
  reviewStatus: reviewStatusSchema.default("approved"),
  enabled: z.boolean().default(true),
  priority: z.number().int().min(0).max(100).default(50),
});

const representativeKnowledgeBindingSchema = z.object({
  assetIds: z.array(z.string().trim().min(1)).max(100),
});

export const knowledgeAssetCreateSchema = z.object({
  kind: assetKindSchema,
  title: knowledgeTitleSchema,
  visibility: assetVisibilitySchema.default("owner_only"),
  sourceUrl: z.string().trim().url().max(2_048).optional(),
  sourceText: z.string().max(MAX_SOURCE_CHARACTERS).optional(),
  originalFileName: knowledgeOriginalFileNameSchema.optional(),
  mimeType: z.string().trim().max(160).optional(),
  sizeBytes: z.number().int().min(0).max(MAX_FILE_BYTES).optional(),
  sourceObjectBucket: z.string().trim().min(1).max(180).optional(),
  sourceObjectKey: z.string().trim().min(1).max(1_024).optional(),
  sourceObjectEtag: z.string().trim().max(180).optional(),
  sourceObjectVersion: z.string().trim().max(300).optional(),
  sourceObjectChecksum: z.string().trim().length(64).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  representativeLinks: z.array(representativeLinkSchema).max(100).default([]),
  createdBy: z.string().trim().max(180).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const knowledgeAssetUpdateSchema = z.object({
  title: knowledgeTitleSchema.optional(),
  visibility: assetVisibilitySchema.optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  representativeLinks: z.array(representativeLinkSchema).max(100).optional(),
});

const knowledgeAssetSourceReplacementSchema = z.object({
  notionImport: notionImportSchema.optional(),
  kind: fileAssetKindSchema,
  originalFileName: knowledgeOriginalFileNameSchema.min(1),
  mimeType: z.string().trim().max(160),
  sizeBytes: z.number().int().min(1).max(MAX_FILE_BYTES),
  sourceObjectBucket: z.string().trim().min(1).max(180),
  sourceObjectKey: z.string().trim().min(1).max(1_024),
  sourceObjectEtag: z.string().trim().max(180).optional(),
  sourceObjectVersion: z.string().trim().max(300).optional(),
  sourceObjectChecksum: z.string().trim().length(64),
});

export type KnowledgeAssetCreateInput = z.input<typeof knowledgeAssetCreateSchema>;
export type KnowledgeAssetUpdateInput = z.input<typeof knowledgeAssetUpdateSchema>;
export type KnowledgeAssetSourceReplacementInput = z.input<typeof knowledgeAssetSourceReplacementSchema>;
export type KnowledgeFileConflictMatch = {
  id: string;
  title: string;
  originalFileName: string | null;
  sourceObjectChecksum: string | null;
  status: KnowledgeAssetRecord["status"];
  updatedAt: string;
};
export type KnowledgeFileConflicts = {
  exact: KnowledgeFileConflictMatch | null;
  sameName: KnowledgeFileConflictMatch | null;
};
export type KnowledgeAssetListFilters = {
  query?: string;
  status?: "processing" | "ready" | "failed" | "archived";
  kind?: z.infer<typeof assetKindSchema>;
  visibility?: z.infer<typeof assetVisibilitySchema>;
  tag?: string;
  representativeId?: string;
  includeArchived?: boolean;
};

export type KnowledgeRepresentativeOption = {
  id: string;
  slug: string;
  name: string;
};

export type RepresentativeKnowledgeBindingResult = {
  changedAssetIds: string[];
  selectedAssetIds: string[];
};

export type KnowledgeAssetRecord = {
  obsidianImport?: ObsidianImportMetadata;
  notionImport?: NotionImportMetadata;
  id: string;
  kind: z.infer<typeof assetKindSchema>;
  status: "processing" | "ready" | "failed" | "archived";
  visibility: z.infer<typeof assetVisibilitySchema>;
  title: string;
  originalFileName: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  sourceUrl: string | null;
  sourceText: string | null;
  sourceObjectBucket: string | null;
  sourceObjectKey: string | null;
  sourceObjectEtag: string | null;
  sourceObjectVersion: string | null;
  sourceObjectChecksum: string | null;
  extractedText: string | null;
  summary: string | null;
  tags: string[];
  autoTags: string[];
  checksum: string | null;
  processingError: string | null;
  processingVersion: number;
  vectorBackend: string | null;
  vectorUri: string | null;
  vectorChunkCount: number;
  embeddingModel: string | null;
  indexedAt: string | null;
  processedAt: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  representativeLinks: Array<{
    representativeId: string;
    representativeSlug: string;
    representativeName: string;
    usageMode: z.infer<typeof usageModeSchema>;
    reviewStatus: z.infer<typeof reviewStatusSchema>;
    enabled: boolean;
    priority: number;
  }>;
  processingLogs: Array<{
    id: string;
    stage: string;
    level: "info" | "warning" | "error";
    message: string;
    metadata: unknown;
    createdAt: string;
  }>;
};

type AssetWithRelations = Prisma.KnowledgeAssetGetPayload<{
  include: {
    representativeLinks: { include: { representative: true } };
    processingLogs: { orderBy: { createdAt: "asc" } };
  };
}>;

export class KnowledgeLibraryError extends Error {
  statusCode: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 503;

  constructor(message: string, statusCode: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 503 = 400) {
    super(message);
    this.name = "KnowledgeLibraryError";
    this.statusCode = statusCode;
  }
}

export async function listKnowledgeRepresentativeOptions(
  ownerId?: string | null,
): Promise<KnowledgeRepresentativeOption[]> {
  if (shouldUseDemoKnowledge(ownerId)) {
    return demoRepresentativeOptions();
  }
  const scopedOwnerId = requireOwnerId(ownerId);
  const rows = await prisma.representative.findMany({
    where: { ownerId: scopedOwnerId },
    select: { id: true, slug: true, displayName: true },
    orderBy: [{ updatedAt: "desc" }, { displayName: "asc" }],
  });
  return rows.map((row) => ({ id: row.id, slug: row.slug, name: row.displayName }));
}

export async function resolveKnowledgeLibraryOwnerId(
  ownerId: string | null | undefined,
  representativeSlug: string | null | undefined,
): Promise<string | null> {
  const authenticatedOwnerId = ownerId?.trim();
  if (authenticatedOwnerId) return authenticatedOwnerId;
  if (!process.env.DATABASE_URL?.trim()) return null;
  const slug = representativeSlug?.trim();
  if (!slug) throw new KnowledgeLibraryError("Authentication required.", 401);
  const representative = await prisma.representative.findUnique({
    where: { slug },
    select: { ownerId: true },
  });
  if (!representative) throw new KnowledgeLibraryError("Representative not found.", 404);
  return representative.ownerId;
}

// Setup needs the saved links, not the owner's document bodies or storage coordinates.
export async function listWorkbenchKnowledgeBindingIds(ownerId: string | null | undefined, slug: string) {
  if (shouldUseDemoKnowledge(ownerId)) {
    return (await listKnowledgeAssets(ownerId)).filter(asset =>
      asset.representativeLinks.some(link => link.enabled && link.representativeSlug === slug),
    ).map(asset => asset.id);
  }
  const owner = requireOwnerId(ownerId);
  const rows = await prisma.knowledgeAsset.findMany({
    where: {
      ownerId: owner, archivedAt: null, status: { not: KnowledgeAssetStatus.ARCHIVED },
      representativeLinks: { some: { enabled: true, representative: { slug, ownerId: owner } } },
    },
    select: { id: true },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
  });
  return rows.map(row => row.id);
}

type FileRecovery = { id: string; processingVersion: number; busy: boolean; indexOnly: boolean };

// Old extracted text can survive a later failed extraction. Only the current
// checkpoint or a matching failed index proves that extraction can be skipped.
async function failedFileRecovery(ownerId: string, db: Prisma.TransactionClient = prisma, assetId: string | null = null) {
  const evidence = await db.$queryRaw<FileRecovery[]>`
    SELECT a.id, a."processingVersion",
           coalesce(j.status IN ('pending', 'running', 'reconciling'), false) AS busy,
           (coalesce(a."extractedText" <> '', false) AND coalesce(a.checksum <> '', false)
             AND (coalesce(j.status = 'failed' AND j.checkpoint->>'extracted' = 'yes', false)
               OR EXISTS (SELECT 1 FROM "KnowledgeIndexScope" s
                          WHERE s."assetId" = a.id AND s.version = a."processingVersion"
                            AND s.checksum = a.checksum AND s.status = 'failed'))) AS "indexOnly"
      FROM "KnowledgeAsset" a
      LEFT JOIN "KnowledgeIngestionJob" j ON j."assetId" = a.id AND j."ownerId" = a."ownerId"
     WHERE a."ownerId" = ${ownerId} AND a.status = 'FAILED' AND a."archivedAt" IS NULL
       AND (${assetId}::text IS NULL OR a.id = ${assetId})
  `;
  return new Map(evidence.map(row => [row.id, row]));
}

function fileRetryAction(match: FileRecovery | undefined, message: string | null) {
  if (!match || match.busy || requiresKnowledgeSourceChange(message)) return undefined;
  return match.indexOnly ? "retry_index" as const : "reprocess" as const;
}

// Caller holds the ingestion and asset locks. Reuse the projection's evidence
// even if the client sends a different action or a previous panel stayed open.
export async function currentWorkbenchFileRetry(tx: Prisma.TransactionClient, asset: {
  id: string; ownerId: string; processingVersion: number; processingError: string | null;
}) {
  const current = (await failedFileRecovery(asset.ownerId, tx, asset.id)).get(asset.id);
  return fileRetryAction(current?.processingVersion === asset.processingVersion ? current : undefined, asset.processingError);
}

// Persisted diagnostics may contain paths, source keys or raw provider errors.
// Classify them before serialization. Never include the original text in a badge.
function workbenchProcessingError(message: string | null, indexing = false) {
  if (!message) return null;
  if (requiresKnowledgeSourceChange(message)) {
    return /文件不能超过\s*\d+\s*MB/i.test(message)
      ? "文件不能超过 150 MB，请拆分后重新上传。"
      : "正文超过字符上限，请拆分后重新导入。";
  }
  if (/OpenViking is disabled; knowledge cannot be marked ready|OpenViking embedding credentials are not configured/.test(message)) {
    return "知识检索服务尚未配置完成，请联系管理员，待服务可用后重试。";
  }
  if (message.includes("提取内容过短")) return "提取内容过短，请提供至少 20 个字符的有效正文。";
  if (/network|ECONNRESET|ETIMEDOUT|超时|fetch failed/i.test(message)) return "处理文件时网络中断或超时，请稍后重试。";
  return indexing ? "建立检索索引失败，请稍后重试索引。" : "文件处理失败，请检查源文件后重试。";
}

// Poll only the file badges and the last completed processing milestone.
// File contents, storage keys and the full processing history stay on the server.
export async function listWorkbenchKnowledgeFiles(ownerId?: string | null) {
  if (shouldUseDemoKnowledge(ownerId)) {
    return (await listKnowledgeAssets(ownerId)).map(({id, title, originalFileName, kind, status, processingError, processingLogs}) =>
      ({id, title, originalFileName, kind, status, processingError: workbenchProcessingError(processingError),
        originalAvailable: false, stage: processingLogs.at(-1)?.stage,
        retryAction: status === "failed" && !requiresKnowledgeSourceChange(processingError) ? "reprocess" as const : undefined }));
  }
  const owner = requireOwnerId(ownerId);
  const rows = await prisma.knowledgeAsset.findMany({
    where: { ownerId: owner, archivedAt: null, status: { not: KnowledgeAssetStatus.ARCHIVED } },
    orderBy: [{createdAt: "desc"}, {id: "asc"}],
    select: {
      id: true, title: true, originalFileName: true, kind: true, status: true, processingError: true,
      sourceObjectKey: true, sourceObjectBucket: true, sourceObjectChecksum: true, processingVersion: true,
      processingLogs: { orderBy: {createdAt: "desc"}, take: 1, select: {stage: true, createdAt: true} },
    },
  });
  const recovery = rows.some(row => row.status === KnowledgeAssetStatus.FAILED) ? await failedFileRecovery(owner) : undefined;
  return rows.map(({processingLogs, processingVersion, kind, status, sourceObjectKey, sourceObjectBucket, sourceObjectChecksum, ...file}) => {
    const current = status === KnowledgeAssetStatus.FAILED ? recovery?.get(file.id) : undefined;
    const match = current?.processingVersion === processingVersion ? current : undefined;
    const retryAction = fileRetryAction(match, file.processingError);
    return {
      ...file,
      originalAvailable: !!originalChecksum({ sourceObjectKey, sourceObjectBucket, sourceObjectChecksum }),
      kind: fromAssetKind(kind),
      status: match?.busy ? "processing" as const : fromAssetStatus(status),
      processingError: match?.busy ? null : workbenchProcessingError(file.processingError, match?.indexOnly),
      stage: match?.busy ? "vectorize" : processingLogs[0]?.stage,
      retryAction,
      ...(status === KnowledgeAssetStatus.PROCESSING && processingLogs[0] ? {
        stageMinutes: Math.max(0, Math.floor((Date.now() - processingLogs[0].createdAt.getTime()) / 60_000)),
      } : {}),
    };
  });
}

export async function listKnowledgeAssets(
  ownerId?: string | null,
  filters: KnowledgeAssetListFilters = {},
): Promise<KnowledgeAssetRecord[]> {
  if (shouldUseDemoKnowledge(ownerId)) {
    return filterDemoAssets(demoKnowledgeAssets, filters).map(cloneDemoAsset);
  }
  const scopedOwnerId = requireOwnerId(ownerId);
  const query = filters.query?.trim();
  const rows = await prisma.knowledgeAsset.findMany({
    where: {
      ownerId: scopedOwnerId,
      ...(!filters.includeArchived && !filters.status ? { status: { not: KnowledgeAssetStatus.ARCHIVED } } : {}),
      ...(filters.status ? { status: toAssetStatus(filters.status) } : {}),
      ...(filters.kind ? { kind: toAssetKind(filters.kind) } : {}),
      ...(filters.visibility ? { visibility: toVisibility(filters.visibility) } : {}),
      ...(filters.tag ? { tags: { has: filters.tag } } : {}),
      ...(filters.representativeId
        ? { representativeLinks: { some: { representativeId: filters.representativeId, enabled: true } } }
        : {}),
      ...(query
        ? {
            OR: [
              { title: { contains: query, mode: "insensitive" } },
              { originalFileName: { contains: query, mode: "insensitive" } },
              { sourceUrl: { contains: query, mode: "insensitive" } },
              { tags: { has: query } },
            ],
          }
        : {}),
    },
    include: knowledgeAssetInclude,
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
  });
  return rows.map(serializeAsset);
}

export async function setRepresentativeKnowledgeAssetBindings(
  ownerId: string | null | undefined,
  representativeSlug: string,
  assetIds: unknown,
): Promise<RepresentativeKnowledgeBindingResult> {
  const parsed = representativeKnowledgeBindingSchema.parse({ assetIds });
  const selectedAssetIds = [...new Set(parsed.assetIds)];

  if (shouldUseDemoKnowledge(ownerId)) {
    if (representativeSlug !== demoRepresentative.slug) {
      throw new KnowledgeLibraryError("Representative not found.", 404);
    }
    const selected = new Set(selectedAssetIds);
    const existingIds = new Set(
      demoKnowledgeAssets
        .filter((asset) =>
          asset.representativeLinks.some(
            (link) => link.representativeId === demoRepresentative.id && link.enabled,
          ),
        )
        .map((asset) => asset.id),
    );
    const additions = selectedAssetIds.filter((assetId) => !existingIds.has(assetId));
    const selectedAssets = demoKnowledgeAssets.filter((asset) => selected.has(asset.id));
    if (selectedAssets.length !== selectedAssetIds.length) {
      throw new KnowledgeLibraryError("Knowledge asset not found.", 404);
    }
    const unavailable = selectedAssets.find(
      (asset) => additions.includes(asset.id) && asset.status !== "ready",
    );
    if (unavailable) {
      throw new KnowledgeLibraryError(`知识“${unavailable.title}”尚未处理完成，暂时不能关联。`, 409);
    }

    const changedAssetIds: string[] = [];
    for (const asset of demoKnowledgeAssets) {
      const wasSelected = existingIds.has(asset.id);
      const isSelected = selected.has(asset.id);
      if (wasSelected === isSelected) continue;
      changedAssetIds.push(asset.id);
      asset.representativeLinks = asset.representativeLinks.filter(
        (link) => link.representativeId !== demoRepresentative.id,
      );
      if (isSelected) {
        asset.representativeLinks.push({
          representativeId: demoRepresentative.id,
          representativeSlug: demoRepresentative.slug,
          representativeName: demoRepresentative.name,
          usageMode: asset.visibility === "public_material" ? "both" : "qa_source",
          reviewStatus: "approved",
          enabled: true,
          priority: 50,
        });
        if (asset.visibility === "owner_only") asset.visibility = "selected_representatives";
      } else if (
        asset.visibility === "selected_representatives" &&
        !asset.representativeLinks.some((link) => link.enabled)
      ) {
        asset.visibility = "owner_only";
      }
      asset.updatedAt = new Date().toISOString();
      asset.processingLogs.push(
        demoLog(
          "representative_binding",
          "info",
          isSelected ? "知识已授权给对外代理，等待索引同步。" : "知识已从对外代理撤回，等待索引清理。",
        ),
      );
    }
    return { changedAssetIds, selectedAssetIds };
  }

  const scopedOwnerId = requireOwnerId(ownerId);
  const representative = await prisma.representative.findFirst({
    where: { slug: representativeSlug, ownerId: scopedOwnerId },
    select: { id: true, slug: true },
  });
  if (!representative) throw new KnowledgeLibraryError("Representative not found.", 404);

  const changedAssetIds = await prisma.$transaction(async (tx) => {
    const affected = await lockKnowledgeBindings(tx, scopedOwnerId, representative.id, selectedAssetIds);
    const changed = await syncKnowledgeBindings(tx, scopedOwnerId, representative, selectedAssetIds, affected);
    await refreshKnowledgeBindings(tx, scopedOwnerId, changed);
    return changed;
  });
  return { changedAssetIds, selectedAssetIds };
}

// Lock in the same order for direct edits and publication, before reading version pins.
export async function lockKnowledgeBindings(
  tx: Prisma.TransactionClient, scopedOwnerId: string, representativeId: string, selectedAssetIds: string[],
) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(72819413, hashtext(${representativeId}))`;
  const priorLinks = await tx.knowledgeAssetRepresentative.findMany({
    where: { representativeId }, select: { assetId: true },
  });
  const affected = [...new Set([...selectedAssetIds, ...priorLinks.map(({ assetId }) => assetId)])];
  await lockKnowledgeAssetRows(tx, scopedOwnerId, affected);
  return affected;
}

export async function syncKnowledgeBindings(
  tx: Prisma.TransactionClient, scopedOwnerId: string, representative: { id: string; slug: string },
  selectedAssetIds: string[], affected: string[], qaOnly = false,
) {
  const selectedAssets = await tx.knowledgeAsset.findMany({
    where: {
      id: { in: selectedAssetIds },
      ownerId: scopedOwnerId,
      status: { not: KnowledgeAssetStatus.ARCHIVED },
    },
    select: { id: true, title: true, status: true, visibility: true },
  });
  if (selectedAssets.length !== selectedAssetIds.length) {
    throw new KnowledgeLibraryError("Knowledge asset not found or archived.", 404);
  }
  const existingLinks = await tx.knowledgeAssetRepresentative.findMany({
    where: { representativeId: representative.id, assetId: { in: affected } },
    select: { assetId: true, enabled: true, reviewStatus: true, usageMode: true },
  });
  const approvedIds = new Set(existingLinks.filter((link) => link.enabled
    && (!qaOnly || link.usageMode === KnowledgeAssetUsageMode.QA_SOURCE)
    && link.reviewStatus === KnowledgeAssetReviewStatus.APPROVED).map((link) => link.assetId));
  const additions = selectedAssets.filter((asset) => !approvedIds.has(asset.id));
  const unavailable = additions.find((asset) => asset.status !== KnowledgeAssetStatus.READY);
  if (unavailable) {
    throw new KnowledgeLibraryError(`知识“${unavailable.title}”尚未处理完成，暂时不能关联。`, 409);
  }
  const selectedSet = new Set(selectedAssetIds);
  const removedLinks = existingLinks.filter((link) => !selectedSet.has(link.assetId));
  const removedAssetIds = removedLinks.filter((link) => link.enabled).map(({ assetId }) => assetId);
  const changed = [...additions.map((asset) => asset.id), ...removedAssetIds];
  if (removedLinks.length) await tx.knowledgeAssetRepresentative.deleteMany({
    where: {
      representativeId: representative.id,
      assetId: { in: removedLinks.map(({ assetId }) => assetId) },
    },
  });
  for (const asset of additions) {
    await tx.knowledgeAssetRepresentative.upsert({
      where: {
        assetId_representativeId: {
          assetId: asset.id,
          representativeId: representative.id,
        },
      },
      create: {
        assetId: asset.id,
        representativeId: representative.id,
        usageMode:
          !qaOnly && asset.visibility === KnowledgeAssetVisibility.PUBLIC_MATERIAL
            ? KnowledgeAssetUsageMode.BOTH
            : KnowledgeAssetUsageMode.QA_SOURCE,
        reviewStatus: KnowledgeAssetReviewStatus.APPROVED,
        enabled: true,
        priority: 50,
      },
      update: {
        ...(qaOnly ? { usageMode: KnowledgeAssetUsageMode.QA_SOURCE } : {}),
        reviewStatus: KnowledgeAssetReviewStatus.APPROVED,
        enabled: true,
      },
    });
    if (asset.visibility === KnowledgeAssetVisibility.OWNER_ONLY) {
      await tx.knowledgeAsset.update({
        where: { id: asset.id },
        data: { visibility: KnowledgeAssetVisibility.SELECTED_REPRESENTATIVES },
      });
    }
  }
  for (const assetId of removedAssetIds) {
    await queueKnowledgeIndexCleanup(tx, {
      ownerId: scopedOwnerId, assetId, scopeKeys: [`representative:${representative.id}`],
      legacyUris: [buildRepresentativeKnowledgeUri(representative.slug, assetId)],
    });
    const remainingLinks = await tx.knowledgeAssetRepresentative.count({
      where: { assetId, enabled: true },
    });
    if (!remainingLinks) {
      await tx.knowledgeAsset.updateMany({
        where: {
          id: assetId,
          visibility: KnowledgeAssetVisibility.SELECTED_REPRESENTATIVES,
        },
        data: { visibility: KnowledgeAssetVisibility.OWNER_ONLY },
      });
    }
  }
  if (changed.length) {
    await tx.knowledgeProcessingLog.createMany({
      data: changed.map((assetId) => ({
        assetId,
        stage: "representative_binding",
        message: selectedSet.has(assetId)
          ? "知识已授权给对外代理，等待索引同步。"
          : "知识已从对外代理撤回，等待索引清理。",
      })),
    });
  }
  return changed;
}

export async function refreshKnowledgeBindings(
  tx: Prisma.TransactionClient, ownerId: string, changed: string[],
) {
  for (const assetId of changed) await queueKnowledgeConfigurationRefresh(tx, ownerId, assetId, true);
}

export async function getKnowledgeAsset(
  ownerId: string | null | undefined,
  assetId: string,
): Promise<KnowledgeAssetRecord> {
  if (shouldUseDemoKnowledge(ownerId)) {
    const asset = demoKnowledgeAssets.find((item) => item.id === assetId);
    if (!asset) throw new KnowledgeLibraryError("Knowledge asset not found.", 404);
    return cloneDemoAsset(asset);
  }
  const scopedOwnerId = requireOwnerId(ownerId);
  const row = await prisma.knowledgeAsset.findFirst({
    where: { id: assetId, ownerId: scopedOwnerId },
    include: knowledgeAssetInclude,
  });
  if (!row) throw new KnowledgeLibraryError("Knowledge asset not found.", 404);
  return serializeAsset(row);
}

export async function queueKnowledgeAssetProcessing(
  ownerId: string | null | undefined,
  assetId: string,
): Promise<{ asset: KnowledgeAssetRecord; queued: boolean }> {
  if (shouldUseDemoKnowledge(ownerId)) {
    const asset = requireDemoAsset(assetId);
    if (requiresKnowledgeSourceChange(asset.processingError)) throw new KnowledgeLibraryError(asset.processingError!, 422);
    if (asset.status === "archived") {
      throw new KnowledgeLibraryError(
        "Archived knowledge must be restored before reprocessing.",
        409,
      );
    }
    if (asset.status === "processing") {
      return { asset: cloneDemoAsset(asset), queued: false };
    }
    asset.status = "processing";
    asset.processingError = null;
    asset.updatedAt = new Date().toISOString();
    asset.processingLogs.push(
      demoLog("queued", "info", "知识已加入后台重新处理队列。"),
    );
    return { asset: cloneDemoAsset(asset), queued: true };
  }

  const scopedOwnerId = requireOwnerId(ownerId);
  const existing = await requireDatabaseAsset(scopedOwnerId, assetId);
  if (requiresKnowledgeSourceChange(existing.processingError)) throw new KnowledgeLibraryError(existing.processingError!, 422);
  await assertKnowledgeIngestionIdle(assetId);
  if (existing.status === KnowledgeAssetStatus.ARCHIVED) {
    throw new KnowledgeLibraryError(
      "Archived knowledge must be restored before reprocessing.",
      409,
    );
  }
  const transition = await prisma.knowledgeAsset.updateMany({
    where: {
      id: assetId,
      ownerId: scopedOwnerId,
      status: {
        notIn: [KnowledgeAssetStatus.PROCESSING, KnowledgeAssetStatus.ARCHIVED],
      },
    },
    data: {
      status: KnowledgeAssetStatus.PROCESSING,
      processingError: null,
    },
  });
  if (transition.count > 0) {
    await prisma.knowledgeProcessingLog.create({
      data: {
        assetId,
        stage: "queued",
        message: "知识已加入后台重新处理队列。",
      },
    });
  }
  const asset = await getKnowledgeAsset(scopedOwnerId, assetId);
  if (asset.status === "archived") {
    throw new KnowledgeLibraryError(
      "Archived knowledge must be restored before reprocessing.",
      409,
    );
  }
  return { asset, queued: transition.count > 0 };
}

export async function findKnowledgeFileConflicts(
  ownerId: string | null | undefined,
  input: { fileName: string; checksum: string },
): Promise<KnowledgeFileConflicts> {
  const fileName = z.string().trim().min(1).max(260).parse(input.fileName);
  const checksum = z.string().trim().length(64).parse(input.checksum);
  if (shouldUseDemoKnowledge(ownerId)) {
    const candidates = demoKnowledgeAssets
      .filter((asset) => asset.status !== "archived")
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    return {
      exact: toConflictMatch(candidates.find((asset) => asset.sourceObjectChecksum === checksum) ?? null),
      sameName: toConflictMatch(candidates.find((asset) => sameFileName(asset.originalFileName, fileName)) ?? null),
    };
  }
  const scopedOwnerId = requireOwnerId(ownerId);
  const candidates = await prisma.knowledgeAsset.findMany({
    where: {
      ownerId: scopedOwnerId,
      status: { not: KnowledgeAssetStatus.ARCHIVED },
      OR: [
        { sourceObjectChecksum: checksum },
        { originalFileName: { equals: fileName, mode: "insensitive" } },
      ],
    },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
    select: {
      id: true,
      title: true,
      originalFileName: true,
      sourceObjectChecksum: true,
      status: true,
      updatedAt: true,
    },
  });
  return {
    exact: toConflictMatch(candidates.find((asset) => asset.sourceObjectChecksum === checksum) ?? null),
    sameName: toConflictMatch(candidates.find((asset) => sameFileName(asset.originalFileName, fileName)) ?? null),
  };
}

export async function resolveUniqueKnowledgeAssetTitle(
  ownerId: string | null | undefined,
  requestedTitle: string,
): Promise<string> {
  const baseTitle = z.string().trim().min(1).max(180).parse(requestedTitle);
  const titles = shouldUseDemoKnowledge(ownerId)
    ? demoKnowledgeAssets.map((asset) => asset.title)
    : (await prisma.knowledgeAsset.findMany({
        where: { ownerId: requireOwnerId(ownerId), title: { startsWith: baseTitle, mode: "insensitive" } },
        select: { title: true },
      })).map((asset) => asset.title);
  const occupied = new Set(titles.map((title) => title.trim().toLocaleLowerCase()));
  if (!occupied.has(baseTitle.toLocaleLowerCase())) return baseTitle;
  for (let copy = 2; copy < 10_000; copy += 1) {
    const suffix = ` (${copy})`;
    const candidate = `${baseTitle.slice(0, Math.max(1, 180 - suffix.length)).trimEnd()}${suffix}`;
    if (!occupied.has(candidate.toLocaleLowerCase())) return candidate;
  }
  throw new KnowledgeLibraryError("无法为同名知识生成唯一标题。", 409);
}

export async function listKnowledgeImportNames(ownerId: string | null | undefined) {
  return shouldUseDemoKnowledge(ownerId)
    ? demoKnowledgeAssets.map(({ title, originalFileName }) => ({ title, originalFileName }))
    : prisma.knowledgeAsset.findMany({
      where: { ownerId: requireOwnerId(ownerId) },
      select: { title: true, originalFileName: true },
    });
}

export async function replaceKnowledgeAssetSource(
  ownerId: string | null | undefined,
  assetId: string,
  input: KnowledgeAssetSourceReplacementInput,
  work?: { leaseToken: string; checkpoint: IngestionCheckpoint; extractedText: string },
): Promise<KnowledgeAssetRecord> {
  const parsed = knowledgeAssetSourceReplacementSchema.parse(input);
  if (shouldUseDemoKnowledge(ownerId)) {
    const asset = requireDemoAsset(assetId);
    if (asset.status === "archived") throw new KnowledgeLibraryError("不能覆盖已归档的知识。", 409);
    const previousObject = asset.sourceObjectBucket && asset.sourceObjectKey
      ? { bucket: asset.sourceObjectBucket, objectKey: asset.sourceObjectKey }
      : null;
    if (asset.vectorUri) {
      await removeKnowledgeTextIndex({
        ownerId: "demo",
        assetId,
        representativeSlugs: asset.representativeLinks.filter((link) => link.enabled).map((link) => link.representativeSlug),
      });
    }
    assignReplacementSource(asset, parsed);
    asset.processingLogs.push(demoLog("source_replace", "info", "源文件已安全替换，等待重新提取并构建向量索引。"));
    if (previousObject && previousObject.objectKey !== parsed.sourceObjectKey) {
      await deleteKnowledgeSource(previousObject).catch(() => undefined);
    }
    return cloneDemoAsset(asset);
  }

  const scopedOwnerId = requireOwnerId(ownerId);
  if (!parsed.sourceObjectKey.startsWith(buildKnowledgeOwnerObjectPrefix(scopedOwnerId))) {
    throw new KnowledgeLibraryError("不能引用其他工作区的知识对象。", 403);
  }
  const asset = await requireDatabaseAsset(scopedOwnerId, assetId);
  if (asset.status === KnowledgeAssetStatus.ARCHIVED) {
    throw new KnowledgeLibraryError("不能覆盖已归档的知识。", 409);
  }
  const previousObject = asset.sourceObjectBucket && asset.sourceObjectKey
    ? { bucket: asset.sourceObjectBucket, objectKey: asset.sourceObjectKey }
    : null;
  await prisma.$transaction(async (tx) => {
    await lockKnowledgeAssetRows(tx, scopedOwnerId, [assetId]);
    if (work) {
      const saved = await tx.knowledgeIngestionJob.updateMany({
        where: { assetId, ownerId: scopedOwnerId, status: "running", leaseToken: work.leaseToken },
        data: { checkpoint: { ...work.checkpoint, extracted: "yes", replacementApplied: "yes" } },
      });
      if (!saved.count) throw new KnowledgeProcessingPending("源文件替换任务已交接，等待继续。");
    }
    await tx.knowledgeAsset.update({
      where: { id: assetId, ownerId: scopedOwnerId, archivedAt: null, processingVersion: asset.processingVersion },
      data: {
        kind: toAssetKind(parsed.kind),
        status: KnowledgeAssetStatus.PROCESSING,
        originalFileName: parsed.originalFileName,
        mimeType: parsed.mimeType,
        sizeBytes: parsed.sizeBytes,
        sourceUrl: parsed.notionImport?.sourceUrl ?? null,
        metadata: { ...(asset.metadata as Record<string, unknown> ?? {}), obsidianImport: null, notionImport: parsed.notionImport ?? null } as Prisma.InputJsonValue,
        sourceText: null,
        sourceObjectBucket: parsed.sourceObjectBucket,
        sourceObjectKey: parsed.sourceObjectKey,
        sourceObjectEtag: parsed.sourceObjectEtag ?? null,
        sourceObjectVersion: parsed.sourceObjectVersion ?? null,
        sourceObjectChecksum: parsed.sourceObjectChecksum,
        extractedText: work?.extractedText ?? null,
        summary: null,
        autoTags: [],
        checksum: null,
        processingVersion: { increment: 1 },
        processingError: null,
        vectorBackend: null,
        vectorUri: null,
        vectorChunkCount: 0,
        embeddingModel: null,
        indexedAt: null,
        processedAt: null,
        processingLogs: {
          create: { stage: "source_replace", message: "源文件已安全替换，等待重新提取并构建向量索引。" },
        },
      },
    });
    await queueAssetIndexCleanup(tx, scopedOwnerId, assetId);
  });
  if (work) Object.assign(work.checkpoint, { extracted: "yes", replacementApplied: "yes" });
  if (previousObject && previousObject.objectKey !== parsed.sourceObjectKey) {
    await deleteKnowledgeSource(previousObject).catch(async () => {
      await prisma.knowledgeProcessingLog.create({
        data: {
          assetId,
          stage: "source_cleanup",
          level: KnowledgeProcessingLogLevel.WARNING,
          message: "新源文件已生效，但旧对象清理失败，等待后台回收。",
        },
      }).catch(() => undefined);
    });
  }
  return getKnowledgeAsset(scopedOwnerId, assetId);
}

export async function replaceFailedKnowledgeUrlWithBrowserCapture(
  ownerId: string | null | undefined,
  assetId: string,
  input: KnowledgeBrowserCapture,
): Promise<KnowledgeAssetRecord> {
  const capture = knowledgeBrowserCaptureSchema.parse(input);
  const asset = await getKnowledgeAsset(ownerId, assetId);
  if (asset.kind !== "url" || asset.status !== "failed") {
    throw new KnowledgeLibraryError("仅可补充处理失败的网址知识，请刷新状态后重试。", 409);
  }
  // Redirected pages are allowed, but the user must review their final URL and text.
  const message = "已确认浏览器采集正文，等待重新构建摘要和索引。";
  if (shouldUseDemoKnowledge(ownerId)) {
    const stored = requireDemoAsset(assetId);
    if (stored.status !== "failed") throw new KnowledgeLibraryError("知识正在处理中，请稍后重试。", 409);
    Object.assign(stored, {
      sourceUrl: capture.sourceUrl, sourceText: capture.text, status: "processing",
      processingError: null, updatedAt: new Date().toISOString(),
    });
    stored.processingLogs.push(demoLog("browser_capture", "info", message));
    return cloneDemoAsset(stored);
  }
  const scopedOwnerId = requireOwnerId(ownerId);
  await prisma.$transaction(async (tx) => {
    const updated = await tx.knowledgeAsset.updateMany({
      where: { id: assetId, ownerId: scopedOwnerId, kind: KnowledgeAssetKind.URL, status: KnowledgeAssetStatus.FAILED },
      data: { sourceUrl: capture.sourceUrl, sourceText: capture.text, status: KnowledgeAssetStatus.PROCESSING, processingError: null },
    });
    if (updated.count !== 1) throw new KnowledgeLibraryError("知识状态已变化，请刷新后重试。", 409);
    await tx.knowledgeProcessingLog.create({
      data: { assetId, stage: "browser_capture", message, metadata: { capturedAt: capture.capturedAt, captureTitle: capture.title } },
    });
  });
  return getKnowledgeAsset(scopedOwnerId, assetId);
}

export async function createKnowledgeAsset(
  ownerId: string | null | undefined,
  input: KnowledgeAssetCreateInput,
  options: { processingMode?: "inline" | "deferred"; numberFileName?: boolean } = {},
): Promise<KnowledgeAssetRecord> {
  const parsed = knowledgeAssetCreateSchema.parse(input);
  validateCreateSource(parsed);
  const obsidian = parsed.metadata?.obsidianImport === undefined ? undefined : obsidianImportSchema.parse(parsed.metadata.obsidianImport);
  const notion = parsed.metadata?.notionImport === undefined ? undefined : notionImportSchema.parse(parsed.metadata.notionImport);
  if (shouldUseDemoKnowledge(ownerId)) {
    validateDemoLinks(parsed.representativeLinks);
    if (options.numberFileName && parsed.originalFileName) {
      parsed.originalFileName = nextObsidianFileName(parsed.originalFileName, demoKnowledgeAssets);
      parsed.title = parsed.originalFileName.replace(/\.[^.]+$/, "");
    }
    const now = new Date().toISOString();
    const asset: KnowledgeAssetRecord = {
      id: `knowledge_${randomUUID()}`,
      kind: parsed.kind,
      status: "processing",
      visibility: parsed.visibility,
      title: parsed.title,
      ...(obsidian ? { obsidianImport: obsidian } : {}),
      ...(notion ? { notionImport: notion } : {}),
      originalFileName: parsed.originalFileName ?? null,
      mimeType: parsed.mimeType ?? null,
      sizeBytes: parsed.sizeBytes ?? null,
      sourceUrl: parsed.sourceUrl ?? null,
      sourceText: parsed.sourceText ?? null,
      sourceObjectBucket: parsed.sourceObjectBucket ?? null,
      sourceObjectKey: parsed.sourceObjectKey ?? null,
      sourceObjectEtag: parsed.sourceObjectEtag ?? null,
      sourceObjectVersion: parsed.sourceObjectVersion ?? null,
      sourceObjectChecksum: parsed.sourceObjectChecksum ?? null,
      extractedText: null,
      summary: null,
      tags: normalizeTags(parsed.tags),
      autoTags: [],
      checksum: null,
      processingError: null,
      processingVersion: 0,
      vectorBackend: null,
      vectorUri: null,
      vectorChunkCount: 0,
      embeddingModel: null,
      indexedAt: null,
      processedAt: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
      representativeLinks: parsed.representativeLinks.map(toDemoLink),
      processingLogs: [demoLog("queued", "info", "知识资产已创建，等待内容处理。")],
    };
    demoKnowledgeAssets.unshift(asset);
    return options.processingMode === "deferred" ? cloneDemoAsset(asset) : processDemoKnowledgeAsset(asset);
  }

  const scopedOwnerId = requireOwnerId(ownerId);
  if (parsed.sourceObjectKey && !parsed.sourceObjectKey.startsWith(buildKnowledgeOwnerObjectPrefix(scopedOwnerId))) {
    throw new KnowledgeLibraryError("不能引用其他工作区的知识对象。", 403);
  }
  await assertRepresentativeLinksBelongToOwner(scopedOwnerId, parsed.representativeLinks);
  const data: Prisma.KnowledgeAssetUncheckedCreateInput = {
    ownerId: scopedOwnerId,
    kind: toAssetKind(parsed.kind),
    status: KnowledgeAssetStatus.PROCESSING,
    visibility: toVisibility(parsed.visibility),
    title: parsed.title,
    ...(parsed.originalFileName ? { originalFileName: parsed.originalFileName } : {}),
    ...(parsed.mimeType ? { mimeType: parsed.mimeType } : {}),
    ...(parsed.sizeBytes !== undefined ? { sizeBytes: parsed.sizeBytes } : {}),
    ...(parsed.sourceUrl ? { sourceUrl: parsed.sourceUrl } : {}),
    ...(parsed.sourceText ? { sourceText: parsed.sourceText } : {}),
    ...(parsed.sourceObjectBucket ? { sourceObjectBucket: parsed.sourceObjectBucket } : {}),
    ...(parsed.sourceObjectKey ? { sourceObjectKey: parsed.sourceObjectKey } : {}),
    ...(parsed.sourceObjectEtag ? { sourceObjectEtag: parsed.sourceObjectEtag } : {}),
    ...(parsed.sourceObjectVersion ? { sourceObjectVersion: parsed.sourceObjectVersion } : {}),
    ...(parsed.sourceObjectChecksum ? { sourceObjectChecksum: parsed.sourceObjectChecksum } : {}),
    tags: normalizeTags(parsed.tags),
    processingVersion: 0,
    ...(parsed.createdBy ? { createdBy: parsed.createdBy } : {}),
    ...(parsed.metadata ? { metadata: parsed.metadata as Prisma.InputJsonValue } : {}),
    representativeLinks: {
      create: parsed.representativeLinks.map((link) => ({
        representativeId: link.representativeId,
        usageMode: toUsageMode(link.usageMode),
        reviewStatus: toReviewStatus(link.reviewStatus),
        enabled: link.enabled,
        priority: link.priority,
      })),
    },
    processingLogs: {
      create: { stage: "queued", message: "知识资产已创建，等待内容处理。" },
    },
  };
  const created = options.numberFileName && parsed.originalFileName
    ? await prisma.$transaction(async (tx) => {
      // Serialize naming and insertion across server processes, scoped to this owner.
      const key = `delegate:knowledge-import-name:${scopedOwnerId}`;
      await tx.$queryRaw`WITH acquired AS MATERIALIZED (SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))) SELECT 1::int FROM acquired`;
      const names = await tx.knowledgeAsset.findMany({ where: { ownerId: scopedOwnerId }, select: { title: true, originalFileName: true } });
      const fileName = nextObsidianFileName(parsed.originalFileName!, names);
      return tx.knowledgeAsset.create({ data: { ...data, originalFileName: fileName, title: fileName.replace(/\.[^.]+$/, "") }, select: { id: true } });
    })
    : await prisma.knowledgeAsset.create({ data, select: { id: true } });
  return options.processingMode === "deferred"
    ? getKnowledgeAsset(scopedOwnerId, created.id)
    : processKnowledgeAsset(scopedOwnerId, created.id);
}

export async function updateKnowledgeAsset(
  ownerId: string | null | undefined,
  assetId: string,
  input: KnowledgeAssetUpdateInput,
): Promise<KnowledgeAssetRecord> {
  const parsed = knowledgeAssetUpdateSchema.parse(input);
  if (shouldUseDemoKnowledge(ownerId)) {
    const asset = requireDemoAsset(assetId);
    const previousRepresentativeSlugs = asset.representativeLinks
      .filter((link) => link.enabled)
      .map((link) => link.representativeSlug);
    const nextVisibility = parsed.visibility ?? asset.visibility;
    const nextLinks = parsed.representativeLinks ?? asset.representativeLinks;
    if (nextVisibility === "selected_representatives" && !nextLinks.some((link) => link.enabled)) {
      throw new KnowledgeLibraryError("选择“指定代表”权限时，至少要关联一个已启用的代表。", 422);
    }
    if (parsed.representativeLinks) {
      validateDemoLinks(parsed.representativeLinks);
      asset.representativeLinks = parsed.representativeLinks.map(toDemoLink);
    }
    if (parsed.title) asset.title = parsed.title;
    if (parsed.visibility) asset.visibility = parsed.visibility;
    if (parsed.tags) asset.tags = normalizeTags(parsed.tags);
    asset.updatedAt = new Date().toISOString();
    asset.processingLogs.push(demoLog("configuration", "info", "知识标题、标签或权限配置已更新。"));
    return parsed.title || parsed.representativeLinks
      ? processDemoKnowledgeAsset(asset, { staleRepresentativeSlugs: previousRepresentativeSlugs })
      : cloneDemoAsset(asset);
  }
  const scopedOwnerId = requireOwnerId(ownerId);
  const existingAsset = await requireDatabaseAsset(scopedOwnerId, assetId);
  const previousLinks = parsed.representativeLinks
    ? await prisma.knowledgeAssetRepresentative.findMany({
        where: { assetId, enabled: true },
        include: { representative: { select: { slug: true } } },
      })
    : [];
  const nextVisibility = parsed.visibility ? toVisibility(parsed.visibility) : existingAsset.visibility;
  if (nextVisibility === KnowledgeAssetVisibility.SELECTED_REPRESENTATIVES) {
    const enabledLinkCount = parsed.representativeLinks
      ? parsed.representativeLinks.filter((link) => link.enabled).length
      : await prisma.knowledgeAssetRepresentative.count({ where: { assetId, enabled: true } });
    if (!enabledLinkCount) {
      throw new KnowledgeLibraryError("选择“指定代表”权限时，至少要关联一个已启用的代表。", 422);
    }
  }
  if (parsed.representativeLinks) {
    await assertRepresentativeLinksBelongToOwner(scopedOwnerId, parsed.representativeLinks);
  }
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${assetId}))`;
    await lockKnowledgeAssetRows(tx, scopedOwnerId, [assetId]);
    await assertKnowledgeIngestionIdle(assetId, tx);
    await tx.knowledgeAsset.update({
      where: { id: assetId },
      data: {
        ...(parsed.title ? { title: parsed.title } : {}),
        ...(parsed.visibility ? { visibility: toVisibility(parsed.visibility) } : {}),
        ...(parsed.tags ? { tags: normalizeTags(parsed.tags) } : {}),
      },
    });
    if (parsed.representativeLinks) {
      await tx.knowledgeAssetRepresentative.deleteMany({ where: { assetId } });
      if (parsed.representativeLinks.length) {
        await tx.knowledgeAssetRepresentative.createMany({
          data: parsed.representativeLinks.map((link) => ({
            assetId,
            representativeId: link.representativeId,
            usageMode: toUsageMode(link.usageMode),
            reviewStatus: toReviewStatus(link.reviewStatus),
            enabled: link.enabled,
            priority: link.priority,
          })),
        });
      }
      await queueKnowledgeIndexCleanup(tx, {
        ownerId: scopedOwnerId, assetId,
        scopeKeys: previousLinks.map((link) => `representative:${link.representativeId}`),
        legacyUris: previousLinks.map((link) => buildRepresentativeKnowledgeUri(link.representative.slug, assetId)),
      });
    }
    await tx.knowledgeProcessingLog.create({
      data: { assetId, stage: "configuration", message: "知识标题、标签或权限配置已更新。" },
    });
    if (parsed.title || parsed.representativeLinks) {
      await queueKnowledgeConfigurationRefresh(tx, scopedOwnerId, assetId, !parsed.title);
    }
  });
  return getKnowledgeAsset(scopedOwnerId, assetId);
}

async function queueKnowledgeConfigurationRefresh(
  tx: Prisma.TransactionClient, ownerId: string, assetId: string, reuseWorkspace: boolean,
) {
  // The caller already holds the asset row so a binding change is visible to
  // the in-flight worker's final check even when an index refresh is in progress.
  const asset = await tx.knowledgeAsset.findUniqueOrThrow({ where: { id: assetId, ownerId } });
  if (asset.archivedAt || (asset.status === KnowledgeAssetStatus.PROCESSING && reuseWorkspace)) return;
  const existing = asset.status === KnowledgeAssetStatus.PROCESSING
    ? await tx.knowledgeIngestionJob.findUnique({ where: { assetId }, select: { checkpoint: true } })
    : null;
  const checkpoint = existing?.checkpoint as IngestionCheckpoint | undefined;
  // Binding-only changes never create a new content version, including older
  // assets with no workspace scope yet. The index step builds any missing scopes.
  const reuseText = reuseWorkspace && asset.extractedText && asset.checksum;
  const next = {
    status: "pending",
    checkpoint: {
      indexProtocol: "scoped",
      ...(checkpoint?.replacement && !checkpoint.replacementApplied ? { replacement: checkpoint.replacement }
        : reuseText ? { extracted: "yes" } : {}),
    },
    attempts: 0,
    availableAt: new Date(), leaseToken: null, leaseExpiresAt: null, error: null,
  };
  await tx.knowledgeIngestionJob.upsert({ where: { assetId }, create: { assetId, ownerId, ...next }, update: next });
  await tx.knowledgeAsset.updateMany({
    where: { id: assetId, ownerId, archivedAt: null, processingVersion: asset.processingVersion },
    data: { status: KnowledgeAssetStatus.PROCESSING, processingError: null },
  });
}

export async function processKnowledgeAsset(
  ownerId: string | null | undefined,
  assetId: string,
  options: { staleRepresentativeSlugs?: string[] } = {},
): Promise<KnowledgeAssetRecord> {
  if (shouldUseDemoKnowledge(ownerId)) {
    return processDemoKnowledgeAsset(requireDemoAsset(assetId), options);
  }
  const scopedOwnerId = requireOwnerId(ownerId);
  const asset = await requireDatabaseAsset(scopedOwnerId, assetId);
  if (asset.status === KnowledgeAssetStatus.ARCHIVED) {
    throw new KnowledgeLibraryError("Archived knowledge must be restored before reprocessing.", 409);
  }
  const checkpoint = knowledgeIngestionContext.getStore()?.checkpoint;
  if (checkpoint?.indexRecovery === "yes" && (!asset.extractedText || !asset.checksum)) {
    throw new KnowledgeProcessingPending("历史资料缺少可核对的索引版本证据。");
  }
  const resumed = knowledgeIngestionContext.getStore()?.checkpoint.extracted === "yes" && Boolean(asset.extractedText);
  const version = resumed ? asset.processingVersion : (await prisma.knowledgeAsset.update({
    where: { id: assetId, ownerId: scopedOwnerId, archivedAt: null, processingVersion: asset.processingVersion },
    data: {
      status: KnowledgeAssetStatus.PROCESSING,
      processingError: null,
      processingVersion: { increment: 1 },
      processingLogs: { create: { stage: "extract", message: "开始提取并规范化知识内容。" } },
    },
    select: { processingVersion: true },
  })).processingVersion;
  try {
    const extraction = knowledgeIngestionContext.getStore()?.checkpoint.extracted === "yes" && asset.extractedText
      ? { text: asset.extractedText, backend: "plain_text" as const }
      : await resolveAssetText({
      kind: fromAssetKind(asset.kind),
      sourceText: asset.sourceText,
      sourceUrl: asset.sourceUrl,
      sourceObjectBucket: asset.sourceObjectBucket,
      sourceObjectKey: asset.sourceObjectKey,
      originalFileName: asset.originalFileName,
      mimeType: asset.mimeType,
    });
    const normalized = normalizeExtractedText(extraction.text);
    if (normalized.length < 20) {
      throw new KnowledgeLibraryError("提取内容过短，请提供至少 20 个字符的有效正文。", 422);
    }
    const summary = buildKnowledgeSummary(normalized);
    const autoTags = inferKnowledgeTags(normalized, asset.title);
    const checksum = createHash("sha256").update(normalized).digest("hex");
    const links = await prisma.knowledgeAssetRepresentative.findMany({
      where: { assetId, enabled: true, reviewStatus: KnowledgeAssetReviewStatus.APPROVED },
      include: { representative: { select: { slug: true } } },
    });
    if (!resumed || asset.checksum !== checksum) await prisma.knowledgeAsset.update({
      where: { id: assetId, processingVersion: version, archivedAt: null },
      data: {
        extractedText: normalized,
        summary,
        autoTags,
        checksum,
        processingLogs: {
          create: {
            stage: "vectorize",
            message: `正文已通过 ${extractionBackendLabel(extraction.backend)} 提取并保存，正在写入 OpenViking 向量索引。`,
            metadata: { extractionBackend: extraction.backend },
          },
        },
      },
    });
    const ingestion = knowledgeIngestionContext.getStore();
    await ingestion?.save("extracted", "yes");
    if (ingestion && checkpoint?.indexRecovery !== "yes" && checkpoint?.indexProtocol !== "scoped") {
      await ingestion.save("indexProtocol", "scoped");
    }
    const vector = await indexKnowledgeText({
      ownerId: scopedOwnerId,
      assetId,
      title: asset.title,
      text: normalized,
      checksum,
      representativeSlugs: links.map((link) => link.representative.slug),
      scoped: {
        version,
        bindings: links.map((link) => ({
          id: link.id, representativeId: link.representativeId, slug: link.representative.slug,
          updatedAt: link.updatedAt,
        })),
      },
      ...(options.staleRepresentativeSlugs
        ? { staleRepresentativeSlugs: options.staleRepresentativeSlugs }
        : {}),
    });
    await knowledgeIngestionContext.getStore()?.save("finalizing", "yes");
    await prisma.$transaction(async (tx) => {
      await lockKnowledgeAssetRows(tx, scopedOwnerId, [assetId]);
      const current = await tx.knowledgeAssetRepresentative.findMany({
        where: { assetId, enabled: true, reviewStatus: KnowledgeAssetReviewStatus.APPROVED },
        select: { id: true, updatedAt: true },
      });
      const expected = new Set(links.map((link) => knowledgeBindingKey(link.id, link.updatedAt)));
      if (current.length !== expected.size || current.some((link) =>
        !expected.has(knowledgeBindingKey(link.id, link.updatedAt))
      )) throw new KnowledgeProcessingPending("代表授权范围已变化，等待重新核对。");
      const completed = await tx.knowledgeAsset.updateMany({
        where: { id: assetId, processingVersion: version, title: asset.title, checksum, archivedAt: null },
        data: {
          status: KnowledgeAssetStatus.READY,
          extractedText: normalized,
          summary,
          autoTags,
          checksum,
          vectorBackend: vector.backend,
          vectorUri: vector.uri,
          vectorChunkCount: vector.chunkCount,
          embeddingModel: vector.embeddingModel,
          indexedAt: vector.indexedAt,
          processingError: null,
          processedAt: new Date(),
        },
      });
      if (!completed.count) throw new KnowledgeProcessingPending("资料已变化，等待重新核对。");
      await tx.knowledgeProcessingLog.createMany({
        data: [
          { assetId, stage: "index", message: `已规范化 ${normalized.length.toLocaleString()} 个字符，并生成 ${vector.chunkCount} 个检索分块。` },
          { assetId, stage: "complete", message: "原始内容、解析正文和向量索引均已就绪，可供已授权代表使用。" },
        ],
      });
    });
  } catch (error) {
    if (error instanceof KnowledgeProcessingPending) throw error;
    const message = error instanceof Error ? error.message : "知识内容处理失败。";
    await prisma.$transaction(async (tx) => {
      const failed = await tx.knowledgeAsset.updateMany({
        where: { id: assetId, processingVersion: version, title: asset.title, archivedAt: null },
        data: {
          status: KnowledgeAssetStatus.FAILED,
          processingError: message,
          vectorBackend: null,
          vectorUri: null,
          vectorChunkCount: 0,
          embeddingModel: null,
          indexedAt: null,
        },
      });
      if (failed.count) await tx.knowledgeProcessingLog.create({
        data: { assetId, stage: "failed", level: KnowledgeProcessingLogLevel.ERROR, message },
      });
    });
  }
  return getKnowledgeAsset(scopedOwnerId, assetId);
}

export async function archiveKnowledgeAsset(
  ownerId: string | null | undefined,
  assetId: string,
  archived: boolean,
): Promise<KnowledgeAssetRecord> {
  if (shouldUseDemoKnowledge(ownerId)) {
    const asset = requireDemoAsset(assetId);
    if (archived) {
      await removeKnowledgeTextIndex({
        ownerId: "demo",
        assetId,
        representativeSlugs: asset.representativeLinks.filter((link) => link.enabled).map((link) => link.representativeSlug),
      });
      asset.vectorBackend = null;
      asset.vectorUri = null;
      asset.vectorChunkCount = 0;
      asset.embeddingModel = null;
      asset.indexedAt = null;
    }
    asset.status = archived ? "archived" : "failed";
    asset.archivedAt = archived ? new Date().toISOString() : null;
    asset.updatedAt = new Date().toISOString();
    asset.processingLogs.push(demoLog("archive", "info", archived ? "知识资产已归档。" : "知识资产已恢复。"));
    return archived ? cloneDemoAsset(asset) : processDemoKnowledgeAsset(asset);
  }
  const scopedOwnerId = requireOwnerId(ownerId);
  const asset = await requireDatabaseAsset(scopedOwnerId, assetId);
  if (archived === (asset.status === KnowledgeAssetStatus.ARCHIVED)) return getKnowledgeAsset(scopedOwnerId, assetId);
  const nextStatus = archived ? KnowledgeAssetStatus.ARCHIVED : KnowledgeAssetStatus.FAILED;
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${assetId}))`;
    await assertKnowledgeIngestionIdle(assetId, tx);
    await tx.knowledgeAsset.update({
      where: { id: asset.id, ownerId: scopedOwnerId, processingVersion: asset.processingVersion },
      data: {
        status: nextStatus,
        archivedAt: archived ? new Date() : null,
        ...(!archived ? { processingError: null } : {}),
        ...(archived
          ? {
              vectorBackend: null,
              vectorUri: null,
              vectorChunkCount: 0,
              embeddingModel: null,
              indexedAt: null,
              processingVersion: { increment: 1 },
            }
          : {}),
        processingLogs: {
          create: { stage: "archive", message: archived ? "知识资产已归档。" : "知识资产已恢复。" },
        },
      },
    });
    if (archived) {
      await queueAssetIndexCleanup(tx, scopedOwnerId, assetId);
      await tx.knowledgeIngestionJob.updateMany({
        where: { assetId, status: { in: ["running", "pending", "reconciling"] } },
        data: { status: "cancelled", leaseToken: null, leaseExpiresAt: null },
      });
    } else await queueKnowledgeConfigurationRefresh(tx, scopedOwnerId, assetId, false);
  });
  return getKnowledgeAsset(scopedOwnerId, assetId);
}

export async function deleteKnowledgeAsset(
  ownerId: string | null | undefined,
  assetId: string,
): Promise<void> {
  if (shouldUseDemoKnowledge(ownerId)) {
    const index = demoKnowledgeAssets.findIndex((asset) => asset.id === assetId);
    if (index < 0) throw new KnowledgeLibraryError("Knowledge asset not found.", 404);
    if (demoKnowledgeAssets[index]?.status !== "archived") {
      throw new KnowledgeLibraryError("Archive the knowledge asset before deleting it permanently.", 409);
    }
    const asset = demoKnowledgeAssets[index]!;
    await removeKnowledgeTextIndex({
      ownerId: "demo",
      assetId,
      representativeSlugs: asset.representativeLinks.filter((link) => link.enabled).map((link) => link.representativeSlug),
    });
    if (asset.sourceObjectBucket && asset.sourceObjectKey) {
      await deleteKnowledgeSource({ bucket: asset.sourceObjectBucket, objectKey: asset.sourceObjectKey });
    }
    demoKnowledgeAssets.splice(index, 1);
    return;
  }
  const scopedOwnerId = requireOwnerId(ownerId);
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${assetId}))`;
    await lockKnowledgeAssetRows(tx, scopedOwnerId, [assetId]);
    const asset = await tx.knowledgeAsset.findUnique({ where: { id: assetId, ownerId: scopedOwnerId } });
    if (!asset) throw new KnowledgeLibraryError("Knowledge asset not found.", 404);
    await assertKnowledgeIngestionIdle(assetId, tx);
    if (asset.status !== KnowledgeAssetStatus.ARCHIVED) {
      throw new KnowledgeLibraryError("Archive the knowledge asset before deleting it permanently.", 409);
    }
    await queueAssetIndexCleanup(tx, scopedOwnerId, assetId);
    await tx.knowledgeIngestionJob.deleteMany({ where: { assetId } });
    await tx.knowledgeAsset.delete({ where: { id: assetId, status: KnowledgeAssetStatus.ARCHIVED } });
    if (asset.sourceObjectBucket && asset.sourceObjectKey) {
      await tx.knowledgeSourceCleanup.createMany({
        data: [{ ownerId: scopedOwnerId, bucket: asset.sourceObjectBucket, objectKey: asset.sourceObjectKey }],
        skipDuplicates: true,
      });
    }
  });
}

async function queueAssetIndexCleanup(tx: Prisma.TransactionClient, ownerId: string, assetId: string) {
  const links = await tx.knowledgeAssetRepresentative.findMany({
    where: { assetId, enabled: true },
    select: { representative: { select: { slug: true } } },
  });
  await queueKnowledgeIndexCleanup(tx, {
    ownerId, assetId, legacyUris: [
      buildWorkspaceKnowledgeUri(ownerId, assetId),
      ...links.map(({ representative }) => buildRepresentativeKnowledgeUri(representative.slug, assetId)),
    ],
  });
}

export async function extractKnowledgeFile(input: {
  bytes: Uint8Array;
  fileName: string;
  mimeType?: string;
}): Promise<{
  kind: z.infer<typeof assetKindSchema>;
  text: string;
  extractionBackend?: "mineru" | "pdfjs" | "pdfjs_fallback" | "docx" | "docx_fallback";
}> {
  if (input.bytes.byteLength > MAX_FILE_BYTES) {
    throw new KnowledgeLibraryError("文件不能超过 150 MB。", 413);
  }
  const kind = detectKnowledgeFileKind(input.fileName);
  const extension = input.fileName.toLowerCase().split(".").pop() ?? "";
  if (minerUFileExtensions.has(extension)) {
    const minerUConfigured = Boolean(process.env.MINERU_API_BASE_URL?.trim());
    let minerUError: MinerUError | null = null;
    try {
      const minerU = await extractDocumentWithMinerU(input);
      if (minerU) {
        const text = normalizeExtractedText(minerU.text);
        if (text.length < 20) {
          throw new MinerUError(
            "mineru_empty_output",
            "MinerU 未从该文件提取到足够正文。",
            false,
          );
        }
        if (minerU.text.length > MAX_SOURCE_CHARACTERS) {
          throw new MinerUError(
            "mineru_invalid_response",
            "MinerU 提取正文超过 2,000,000 字符，请拆分后导入。",
            false,
          );
        }
        return { kind, text, extractionBackend: "mineru" };
      }
    } catch (error) {
      if (error instanceof KnowledgeProcessingPending || (error instanceof KnowledgeLibraryError && error.statusCode === 413)) throw error;
      minerUError = error instanceof MinerUError
        ? error
        : new MinerUError(
            "mineru_unavailable",
            "MinerU 解析服务发生未知错误。",
            true,
            { cause: error },
          );
    }

    let localError: unknown = null;
    if (extension === "pdf" || extension === "docx") {
      try {
        const text = extension === "pdf"
          ? await extractPdfTextLocally(input.bytes)
          : await extractDocxTextLocally(input.bytes);
        if ((extension === "pdf" && text.length >= 20) || (extension === "docx" && text.length > 0)) {
          return {
            kind,
            text,
            extractionBackend: extension === "pdf"
              ? (minerUConfigured ? "pdfjs_fallback" : "pdfjs")
              : (minerUConfigured ? "docx_fallback" : "docx"),
          };
        }
      } catch (error) {
        if (error instanceof KnowledgeLibraryError && error.statusCode === 413) throw error;
        localError = error;
      }
    }
    if (minerUError) {
      throw new KnowledgeLibraryError(
        `${minerUError.message}${extension === "pdf" || extension === "docx" ? " 本地解析也未提取到可用正文。" : ""}`,
        minerUError.retryable ? 503 : 422,
      );
    }
    if (localError instanceof KnowledgeLibraryError) throw localError;
    throw new KnowledgeLibraryError(
      `当前未配置 MinerU（MINERU_API_BASE_URL）；${knowledgeFileKindLabel(kind)} 无法完成解析。`,
      422,
    );
  }
  if (["txt", "md", "markdown"].includes(extension)) {
    return {
      kind: extension === "txt" ? "txt" : "markdown",
      text: normalizeExtractedText(new TextDecoder("utf-8", { fatal: false }).decode(input.bytes)),
    };
  }
  throw new KnowledgeLibraryError(`不支持 ${kind} 类型的知识文件。`, 422);
}

export async function extractDocxTextLocally(bytes: Uint8Array): Promise<string> {
  try {
    const zip = await JSZip.loadAsync(bytes);
    const documentXml = await zip.file("word/document.xml")?.async("string");
    if (!documentXml) throw new KnowledgeLibraryError("DOCX 文件缺少正文内容。", 422);
    return normalizeExtractedText(decodeXmlText(documentXml));
  } catch (error) {
    if (error instanceof KnowledgeLibraryError) throw error;
    throw new KnowledgeLibraryError("DOCX 文件无法读取或内容已损坏。", 422);
  }
}

export async function extractPdfTextLocally(bytes: Uint8Array, first?: number): Promise<string> {
  // pdfjs-dist publishes this runtime worker without a declaration file.
  // @ts-expect-error The worker initializes globalThis.pdfjsWorker for Node.
  await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
  const parser = new PDFParse({ data: bytes });
  try {
    const result = await parser.getText({ pageJoiner: "", ...(first ? { first } : {}) });
    return normalizeExtractedText(
      result.pages.map((page) => page.text).join("\n\n"),
    );
  } catch (error) {
    if (error instanceof KnowledgeLibraryError) throw error;
    throw new KnowledgeLibraryError(
      error instanceof Error ? `PDF 解析失败：${error.message}` : "PDF 解析失败。",
      422,
    );
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}

export function detectKnowledgeFileKind(
  fileName: string,
): "pdf" | "docx" | "pptx" | "xlsx" | "image" | "txt" | "markdown" {
  const extension = fileName.toLowerCase().split(".").pop() ?? "";
  if (["pdf", "docx", "pptx", "xlsx", "txt"].includes(extension)) {
    return extension as "pdf" | "docx" | "pptx" | "xlsx" | "txt";
  }
  if (["png", "jpg", "jpeg"].includes(extension)) return "image";
  if (extension === "md" || extension === "markdown") return "markdown";
  throw new KnowledgeLibraryError(
    "仅支持 PDF、DOCX、PPTX、XLSX、PNG、JPG、TXT 和 Markdown 文件。",
    422,
  );
}

function knowledgeFileKindLabel(kind: z.infer<typeof fileAssetKindSchema>) {
  return kind === "image" ? "图片" : kind.toUpperCase();
}

export function buildKnowledgeSummary(text: string): string {
  const normalized = normalizeExtractedText(text);
  if (normalized.length <= 280) return normalized;
  const sentences = normalized.split(/(?<=[。！？.!?])\s+/).filter(Boolean);
  let summary = "";
  for (const sentence of sentences) {
    if (summary.length + sentence.length > 320) break;
    summary += `${summary ? " " : ""}${sentence}`;
  }
  return summary.length >= 80 ? summary : `${normalized.slice(0, 280).trim()}…`;
}

export function inferKnowledgeTags(text: string, title = ""): string[] {
  const content = `${title} ${text}`.toLowerCase();
  const dictionary: Array<[string, RegExp]> = [
    ["产品", /产品|product|feature|功能/],
    ["价格", /价格|报价|费用|pricing|price|plan/],
    ["服务", /服务|咨询|交付|service|consult/],
    ["FAQ", /faq|常见问题|问答/],
    ["政策", /政策|规则|退款|隐私|policy|refund|privacy/],
    ["品牌", /品牌|语气|使命|愿景|brand|mission|vision/],
    ["案例", /案例|客户|成果|case study|customer/],
    ["团队", /团队|创始人|成员|team|founder/],
    ["技术", /技术|api|架构|部署|technology|architecture/],
  ];
  return dictionary.filter(([, pattern]) => pattern.test(content)).map(([tag]) => tag).slice(0, 6);
}

function validateCreateSource(input: z.output<typeof knowledgeAssetCreateSchema>) {
  if (input.kind === "url" && input.sourceText !== undefined) {
    knowledgeCaptureUrlSchema.parse(input.sourceUrl);
    z.string().trim().min(20).max(MAX_SOURCE_CHARACTERS).parse(input.sourceText);
  }
  if (input.kind === "url" && !input.sourceUrl) {
    throw new KnowledgeLibraryError("URL 知识必须提供有效网址。", 422);
  }
  const hasStoredFile = Boolean(input.sourceObjectBucket && input.sourceObjectKey);
  if (input.kind !== "url" && !input.sourceText?.trim() && !hasStoredFile) {
    throw new KnowledgeLibraryError("知识正文不能为空。", 422);
  }
  if (Boolean(input.sourceObjectBucket) !== Boolean(input.sourceObjectKey)) {
    throw new KnowledgeLibraryError("对象存储 bucket 和 object key 必须同时提供。", 422);
  }
  if (input.visibility === "selected_representatives" && !input.representativeLinks.length) {
    throw new KnowledgeLibraryError("选择“指定代表”权限时，至少要关联一个代表。", 422);
  }
}

type KnowledgeExtractionBackend =
  | "mineru"
  | "pdfjs"
  | "pdfjs_fallback"
  | "docx"
  | "docx_fallback"
  | "plain_text"
  | "authored_text"
  | "public_url"
  | "browser_capture";

async function resolveAssetText(input: {
  kind: z.infer<typeof assetKindSchema>;
  sourceText: string | null;
  sourceUrl: string | null;
  sourceObjectBucket?: string | null;
  sourceObjectKey?: string | null;
  originalFileName?: string | null;
  mimeType?: string | null;
}): Promise<{ text: string; backend: KnowledgeExtractionBackend }> {
  if (input.sourceObjectBucket && input.sourceObjectKey) {
    if (!input.originalFileName) throw new KnowledgeLibraryError("知识文件缺少原始文件名。", 422);
    const object = await readKnowledgeSource({
      bucket: input.sourceObjectBucket,
      objectKey: input.sourceObjectKey,
    });
    const extraction = await extractKnowledgeFile({
      bytes: object.bytes,
      fileName: input.originalFileName,
      ...(input.mimeType ?? object.contentType
        ? { mimeType: (input.mimeType ?? object.contentType)! }
        : {}),
    });
    return {
      text: extraction.text,
      backend: extraction.extractionBackend
        ?? (extraction.kind === "docx" ? "docx" : "plain_text"),
    };
  }
  if (input.kind !== "url") {
    return { text: input.sourceText ?? "", backend: "authored_text" };
  }
  if (!input.sourceUrl) throw new KnowledgeLibraryError("URL 知识缺少来源网址。", 422);
  if (input.sourceText?.trim()) {
    knowledgeCaptureUrlSchema.parse(input.sourceUrl);
    return { text: input.sourceText, backend: "browser_capture" };
  }
  return { text: await fetchKnowledgeUrl(input.sourceUrl), backend: "public_url" };
}

function extractionBackendLabel(backend: KnowledgeExtractionBackend) {
  const labels: Record<KnowledgeExtractionBackend, string> = {
    mineru: "MinerU",
    pdfjs: "PDF.js",
    pdfjs_fallback: "PDF.js（MinerU 回退）",
    docx: "DOCX",
    docx_fallback: "DOCX（MinerU 回退）",
    plain_text: "纯文本",
    authored_text: "手工文本",
    public_url: "公开网页",
    browser_capture: "浏览器采集快照",
  };
  return labels[backend];
}

const knowledgeRedirectStatuses = new Set([301, 302, 303, 307, 308]);
const maxKnowledgeRedirects = 3;
const nonPublicIPv4 = new BlockList();
for (const [prefix, length] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) nonPublicIPv4.addSubnet(prefix, length, "ipv4");
const globalUnicastIPv6 = new BlockList();
globalUnicastIPv6.addSubnet("2000::", 3, "ipv6");
const nonPublicIPv6 = new BlockList();
for (const [prefix, length] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) nonPublicIPv6.addSubnet(prefix, length, "ipv6");

async function fetchKnowledgeUrl(rawUrl: string): Promise<string> {
  let url = parseKnowledgeUrl(rawUrl);
  const visited = new Set<string>();
  for (let hop = 0; ; hop++) {
    if (visited.has(url.href)) throw new KnowledgeLibraryError("网址存在循环跳转。", 422);
    visited.add(url.href);
    const result = await readKnowledgeUrlHop(url, hop);
    if (typeof result === "string") return result;
    url = result;
  }
}

const knowledgeUrlRetryDelays = [2_000, 4_000, 8_000] as const;

class KnowledgeUrlConnectionReset extends KnowledgeLibraryError {
  constructor() {
    super("无法读取网址：服务器中断了连接。请稍后重试。", 422);
  }
}

async function readKnowledgeUrlHop(url: URL, hop: number): Promise<string | URL> {
  for (let retry = 0; ; retry++) {
    try {
      return await readKnowledgeUrlAttempt(url, hop);
    } catch (error) {
      const delayMs = knowledgeUrlRetryDelays[retry];
      if (!(error instanceof KnowledgeUrlConnectionReset) || delayMs === undefined) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, delayMs));
    }
  }
}

async function readKnowledgeUrlAttempt(url: URL, hop: number): Promise<string | URL> {
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), URL_TIMEOUT_MS);
  let dispatcher: Agent | undefined;
  try {
    const addresses = await resolveKnowledgeAddresses(url, signal);
    signal.throwIfAborted();
    // A fresh dispatcher keeps the socket on this hop's validated address set.
    // Preserving the URL hostname also preserves Host, SNI, and certificate checks.
    dispatcher = new Agent({
      connect: {
        rejectUnauthorized: true,
        lookup: (_hostname, options, callback) => {
          const candidates = options.family ? addresses.filter(item => item.family === options.family) : addresses;
          const first = candidates[0];
          if (signal.aborted || !first) {
            callback(new Error("已验证地址不可用。"), "", 0);
          } else if (options.all) {
            callback(null, candidates);
          } else {
            callback(null, first.address, first.family);
          }
        },
      },
    });
    const init = {
      redirect: "manual" as const,
      signal,
      dispatcher,
      headers: { "User-Agent": "Delegate-Knowledge-Ingest/1.0", Accept: "text/html,text/plain" },
    };
    const response = await untilKnowledgeAbort(fetch(url, init), signal).catch((error: unknown) => {
      if (!signal.aborted && knowledgeNetworkErrorCode(error) === "ECONNRESET") {
        throw new KnowledgeUrlConnectionReset();
      }
      throw error;
    });
    if (knowledgeRedirectStatuses.has(response.status)) {
      const location = response.headers.get("location");
      if (response.body) await untilKnowledgeAbort(response.body.cancel(), signal);
      if (!location?.trim()) throw new KnowledgeLibraryError("网址跳转缺少有效目标。", 422);
      if (hop >= maxKnowledgeRedirects) throw new KnowledgeLibraryError("网址跳转超过 3 次，请核对最终地址后重新导入。", 422);
      const next = parseKnowledgeUrl(location, url);
      if (next.hostname !== url.hostname) {
        throw new KnowledgeLibraryError("网址跳转到了其他主机，请核对最终地址后重新导入。", 422);
      }
      const sameProtocolAndPort = next.protocol === url.protocol && next.port === url.port;
      // URL canonicalizes explicitly specified default ports to an empty string.
      const standardUpgrade = url.protocol === "http:" && next.protocol === "https:" && !url.port && !next.port;
      if (!sameProtocolAndPort && !standardUpgrade) {
        throw new KnowledgeLibraryError("网址跳转更改了协议或端口，请核对最终地址后重新导入。", 422);
      }
      return next;
    }
    if (!response.ok) throw new KnowledgeLibraryError(
      `无法读取网址（HTTP ${response.status}）。${[401, 403, 429].includes(response.status) ? " 请使用浏览器采集，完成登录或验证后导入正文。" : ""}`,
      422,
    );
    const body = await untilKnowledgeAbort(readKnowledgeResponse(response, MAX_FILE_BYTES), signal);
    if (body.length > MAX_SOURCE_CHARACTERS * 2) {
      throw new KnowledgeLibraryError("网址正文过长，请拆分后导入。", 413);
    }
    const pageTitle = body.match(/<title\b[^>]*>([\s\S]*?)<\/title>/iu)?.[1] ?? "";
    if (isKnowledgeVerificationPage(htmlToText(pageTitle))) {
      throw new KnowledgeLibraryError("网页要求登录或安全验证，请使用浏览器采集并确认正文。", 422);
    }
    return htmlToText(body);
  } catch (error) {
    if (signal.aborted) throw new KnowledgeLibraryError("读取网址超时，请稍后重试。", 422);
    if (error instanceof KnowledgeLibraryError) throw error;
    if (error instanceof KnowledgeResponseLimitError) {
      throw new KnowledgeLibraryError("网址内容超过 150 MB 限制。", 413);
    }
    throw new KnowledgeLibraryError(describeKnowledgeNetworkError(error), 422);
  } finally {
    clearTimeout(timer);
    // Tear down the request-scoped sockets without delaying failure or the next hop.
    void dispatcher?.destroy().catch(() => undefined);
  }
}

const knowledgeNetworkErrors = new Map([
  ["ECONNREFUSED", "无法读取网址：服务器拒绝连接。"],
  ["ECONNRESET", "无法读取网址：服务器中断了连接。"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "无法读取网址：HTTPS 证书校验失败。"],
  ["CERT_HAS_EXPIRED", "无法读取网址：HTTPS 证书已过期。"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "无法读取网址：HTTPS 证书校验失败。"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "无法读取网址：HTTPS 证书校验失败。"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "无法读取网址：HTTPS 证书校验失败。"],
]);

function knowledgeNetworkErrorCode(error: unknown): string | undefined {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
}

function describeKnowledgeNetworkError(error: unknown): string {
  const code = knowledgeNetworkErrorCode(error);
  const message = code === undefined ? undefined : knowledgeNetworkErrors.get(code);
  return message ?? "无法读取网址，请检查地址或稍后重试。";
}

function parseKnowledgeUrl(input: string, base?: URL): URL {
  let url: URL;
  try {
    url = new URL(input, base);
  } catch {
    throw new KnowledgeLibraryError(base ? "网址跳转缺少有效目标。" : "网址格式无效。", 422);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new KnowledgeLibraryError("仅支持不包含账号信息的 HTTP/HTTPS 公网网址。", 422);
  }
  // Fragments are never sent to the server and must not hide a redirect loop.
  url.hash = "";
  return url;
}

async function resolveKnowledgeAddresses(url: URL, signal: AbortSignal): Promise<LookupAddress[]> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(hostname);
  if (hostname === "localhost" || hostname.endsWith(".local") || (family !== 0 && !isPublicKnowledgeAddress({ address: hostname, family }))) {
    throw new KnowledgeLibraryError("不能导入本机或私有网络地址。", 422);
  }
  if (family) return [{ address: hostname, family }];

  let addresses: LookupAddress[];
  try {
    addresses = await untilKnowledgeAbort(lookup(hostname, { all: true }), signal);
  } catch {
    signal.throwIfAborted();
    throw new KnowledgeLibraryError("网址域名无法解析。", 422);
  }
  if (!addresses.length || addresses.some(address => !isPublicKnowledgeAddress(address))) {
    throw new KnowledgeLibraryError("不能导入解析到私有网络的地址。", 422);
  }
  return addresses;
}

function isPublicKnowledgeAddress({ address, family }: LookupAddress): boolean {
  if (isIP(address) !== family) return false;
  if (family === 4) return !nonPublicIPv4.check(address);
  return family === 6 && globalUnicastIPv6.check(address, "ipv6") && !nonPublicIPv6.check(address, "ipv6");
}

async function untilKnowledgeAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort!: () => void;
  const timeout = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function htmlToText(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function decodeXmlText(xml: string): string {
  return xml
    .replace(/<w:tab\/?\s*>/g, "\t")
    .replace(/<w:br\/?\s*>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function normalizeExtractedText(text: string): string {
  if (text.length > MAX_SOURCE_CHARACTERS) {
    throw new KnowledgeLibraryError(knowledgeTextLimitMessage(text.length), 413);
  }
  return text.replace(/\r\n/g, "\n").replace(/[\t ]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function normalizeTags(tags: string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))].slice(0, 20);
}

function sameFileName(left: string | null, right: string): boolean {
  return left?.trim().toLocaleLowerCase() === right.trim().toLocaleLowerCase();
}

function toConflictMatch(asset: {
  id: string;
  title: string;
  originalFileName: string | null;
  sourceObjectChecksum: string | null;
  status: KnowledgeAssetStatus | KnowledgeAssetRecord["status"];
  updatedAt: Date | string;
} | null): KnowledgeFileConflictMatch | null {
  if (!asset) return null;
  return {
    id: asset.id,
    title: asset.title,
    originalFileName: asset.originalFileName,
    sourceObjectChecksum: asset.sourceObjectChecksum,
    status: String(asset.status).toLowerCase() as KnowledgeAssetRecord["status"],
    updatedAt: asset.updatedAt instanceof Date ? asset.updatedAt.toISOString() : asset.updatedAt,
  };
}

function assignReplacementSource(
  asset: KnowledgeAssetRecord,
  input: z.output<typeof knowledgeAssetSourceReplacementSchema>,
) {
  asset.kind = input.kind;
  asset.status = "processing";
  asset.originalFileName = input.originalFileName;
  asset.mimeType = input.mimeType;
  asset.sizeBytes = input.sizeBytes;
  asset.sourceUrl = input.notionImport?.sourceUrl ?? null;
  delete asset.obsidianImport;
  delete asset.notionImport;
  if (input.notionImport) asset.notionImport = input.notionImport;
  asset.sourceText = null;
  asset.sourceObjectBucket = input.sourceObjectBucket;
  asset.sourceObjectKey = input.sourceObjectKey;
  asset.sourceObjectEtag = input.sourceObjectEtag ?? null;
  asset.sourceObjectVersion = input.sourceObjectVersion ?? null;
  asset.sourceObjectChecksum = input.sourceObjectChecksum;
  asset.extractedText = null;
  asset.summary = null;
  asset.autoTags = [];
  asset.checksum = null;
  asset.processingError = null;
  asset.vectorBackend = null;
  asset.vectorUri = null;
  asset.vectorChunkCount = 0;
  asset.embeddingModel = null;
  asset.indexedAt = null;
  asset.processedAt = null;
  asset.archivedAt = null;
  asset.updatedAt = new Date().toISOString();
}

async function assertRepresentativeLinksBelongToOwner(
  ownerId: string,
  links: Array<z.output<typeof representativeLinkSchema>>,
) {
  const ids = [...new Set(links.map((link) => link.representativeId))];
  if (ids.length !== links.length) throw new KnowledgeLibraryError("同一个代表不能重复关联。", 422);
  if (!ids.length) return;
  const count = await prisma.representative.count({ where: { id: { in: ids }, ownerId } });
  if (count !== ids.length) throw new KnowledgeLibraryError("包含无权访问的代表。", 403);
}

async function requireDatabaseAsset(ownerId: string, assetId: string) {
  const asset = await prisma.knowledgeAsset.findFirst({ where: { id: assetId, ownerId } });
  if (!asset) throw new KnowledgeLibraryError("Knowledge asset not found.", 404);
  return asset;
}

function requireOwnerId(ownerId?: string | null): string {
  const normalized = ownerId?.trim();
  if (!normalized) throw new KnowledgeLibraryError("Authentication required.", 401);
  return normalized;
}

const knowledgeAssetInclude = {
  representativeLinks: { include: { representative: true } },
  processingLogs: { orderBy: { createdAt: "asc" as const } },
} as const;

function serializeAsset(asset: AssetWithRelations): KnowledgeAssetRecord {
  const notion = notionImportSchema.safeParse((asset.metadata as Record<string, unknown> | null)?.notionImport);
  const source = obsidianImportSchema.safeParse((asset.metadata as Record<string, unknown> | null)?.obsidianImport);
  return {
    ...(source.success ? { obsidianImport: source.data } : {}),
    ...(notion.success ? { notionImport: notion.data } : {}),
    id: asset.id,
    kind: fromAssetKind(asset.kind),
    status: fromAssetStatus(asset.status),
    visibility: fromVisibility(asset.visibility),
    title: asset.title,
    originalFileName: asset.originalFileName,
    mimeType: asset.mimeType,
    sizeBytes: asset.sizeBytes,
    sourceUrl: asset.sourceUrl,
    sourceText: asset.sourceText,
    sourceObjectBucket: asset.sourceObjectBucket,
    sourceObjectKey: asset.sourceObjectKey,
    sourceObjectEtag: asset.sourceObjectEtag,
    sourceObjectVersion: asset.sourceObjectVersion,
    sourceObjectChecksum: asset.sourceObjectChecksum,
    extractedText: asset.extractedText,
    summary: asset.summary,
    tags: asset.tags,
    autoTags: asset.autoTags,
    checksum: asset.checksum,
    processingError: asset.processingError,
    processingVersion: asset.processingVersion,
    vectorBackend: asset.vectorBackend,
    vectorUri: asset.vectorUri,
    vectorChunkCount: asset.vectorChunkCount,
    embeddingModel: asset.embeddingModel,
    indexedAt: asset.indexedAt?.toISOString() ?? null,
    processedAt: asset.processedAt?.toISOString() ?? null,
    archivedAt: asset.archivedAt?.toISOString() ?? null,
    createdAt: asset.createdAt.toISOString(),
    updatedAt: asset.updatedAt.toISOString(),
    representativeLinks: asset.representativeLinks.map((link) => ({
      representativeId: link.representativeId,
      representativeSlug: link.representative.slug,
      representativeName: link.representative.displayName,
      usageMode: fromUsageMode(link.usageMode),
      reviewStatus: fromReviewStatus(link.reviewStatus),
      enabled: link.enabled,
      priority: link.priority,
    })),
    processingLogs: asset.processingLogs.map((log) => ({
      id: log.id,
      stage: log.stage,
      level: log.level.toLowerCase() as "info" | "warning" | "error",
      message: log.message,
      metadata: log.metadata,
      createdAt: log.createdAt.toISOString(),
    })),
  };
}

function toAssetKind(value: z.infer<typeof assetKindSchema>): KnowledgeAssetKind { return value.toUpperCase() as KnowledgeAssetKind; }
function fromAssetKind(value: KnowledgeAssetKind): z.infer<typeof assetKindSchema> { return value.toLowerCase() as z.infer<typeof assetKindSchema>; }
function toAssetStatus(value: NonNullable<KnowledgeAssetListFilters["status"]>): KnowledgeAssetStatus { return value.toUpperCase() as KnowledgeAssetStatus; }
function fromAssetStatus(value: KnowledgeAssetStatus): KnowledgeAssetRecord["status"] { return value.toLowerCase() as KnowledgeAssetRecord["status"]; }
function toVisibility(value: z.infer<typeof assetVisibilitySchema>): KnowledgeAssetVisibility { return value.toUpperCase() as KnowledgeAssetVisibility; }
function fromVisibility(value: KnowledgeAssetVisibility): z.infer<typeof assetVisibilitySchema> { return value.toLowerCase() as z.infer<typeof assetVisibilitySchema>; }
function toUsageMode(value: z.infer<typeof usageModeSchema>): KnowledgeAssetUsageMode { return value.toUpperCase() as KnowledgeAssetUsageMode; }
function fromUsageMode(value: KnowledgeAssetUsageMode): z.infer<typeof usageModeSchema> { return value.toLowerCase() as z.infer<typeof usageModeSchema>; }
function toReviewStatus(value: z.infer<typeof reviewStatusSchema>): KnowledgeAssetReviewStatus { return value.toUpperCase() as KnowledgeAssetReviewStatus; }
function fromReviewStatus(value: KnowledgeAssetReviewStatus): z.infer<typeof reviewStatusSchema> { return value.toLowerCase() as z.infer<typeof reviewStatusSchema>; }

function shouldUseDemoKnowledge(ownerId?: string | null) {
  void ownerId;
  return !process.env.DATABASE_URL?.trim();
}

function demoRepresentativeOptions(): KnowledgeRepresentativeOption[] {
  return [{ id: demoRepresentative.id, slug: demoRepresentative.slug, name: demoRepresentative.name }];
}

function demoLog(stage: string, level: "info" | "warning" | "error", message: string): KnowledgeAssetRecord["processingLogs"][number] {
  return { id: `log_${randomUUID()}`, stage, level, message, metadata: null, createdAt: new Date().toISOString() };
}

function toDemoLink(link: z.output<typeof representativeLinkSchema>): KnowledgeAssetRecord["representativeLinks"][number] {
  const representative = demoRepresentativeOptions().find((option) => option.id === link.representativeId)!;
  return {
    representativeId: link.representativeId,
    representativeSlug: representative.slug,
    representativeName: representative.name,
    usageMode: link.usageMode,
    reviewStatus: link.reviewStatus,
    enabled: link.enabled,
    priority: link.priority,
  };
}

function validateDemoLinks(links: Array<z.output<typeof representativeLinkSchema>>) {
  const allowed = new Set(demoRepresentativeOptions().map((option) => option.id));
  if (new Set(links.map((link) => link.representativeId)).size !== links.length) {
    throw new KnowledgeLibraryError("同一个代表不能重复关联。", 422);
  }
  if (links.some((link) => !allowed.has(link.representativeId))) {
    throw new KnowledgeLibraryError("包含无权访问的代表。", 403);
  }
}

function requireDemoAsset(assetId: string) {
  const asset = demoKnowledgeAssets.find((item) => item.id === assetId);
  if (!asset) throw new KnowledgeLibraryError("Knowledge asset not found.", 404);
  return asset;
}

async function processDemoKnowledgeAsset(
  asset: KnowledgeAssetRecord,
  options: { staleRepresentativeSlugs?: string[] } = {},
): Promise<KnowledgeAssetRecord> {
  if (asset.status === "archived") throw new KnowledgeLibraryError("Archived knowledge must be restored before reprocessing.", 409);
  asset.status = "processing";
  asset.processingError = null;
  asset.processingVersion += 1;
  asset.processingLogs.push(demoLog("extract", "info", "开始提取并规范化知识内容。"));
  try {
    const extraction = await resolveAssetText({
      kind: asset.kind,
      sourceText: asset.sourceText,
      sourceUrl: asset.sourceUrl,
      sourceObjectBucket: asset.sourceObjectBucket,
      sourceObjectKey: asset.sourceObjectKey,
      originalFileName: asset.originalFileName,
      mimeType: asset.mimeType,
    });
    const text = normalizeExtractedText(extraction.text);
    if (text.length < 20) throw new KnowledgeLibraryError("提取内容过短，请提供至少 20 个字符的有效正文。", 422);
    asset.extractedText = text;
    asset.summary = buildKnowledgeSummary(text);
    asset.autoTags = inferKnowledgeTags(text, asset.title);
    asset.checksum = createHash("sha256").update(text).digest("hex");
    asset.processingLogs.push(demoLog(
      "vectorize",
      "info",
      `正文已通过 ${extractionBackendLabel(extraction.backend)} 提取并分块，正在写入向量索引。`,
    ));
    const vector = await indexKnowledgeText({
      ownerId: "demo",
      assetId: asset.id,
      title: asset.title,
      text,
      checksum: asset.checksum,
      representativeSlugs: asset.representativeLinks
        .filter((link) => link.enabled && link.reviewStatus === "approved")
        .map((link) => link.representativeSlug),
      ...(options.staleRepresentativeSlugs
        ? { staleRepresentativeSlugs: options.staleRepresentativeSlugs }
        : {}),
    });
    asset.vectorBackend = vector.backend;
    asset.vectorUri = vector.uri;
    asset.vectorChunkCount = vector.chunkCount;
    asset.embeddingModel = vector.embeddingModel;
    asset.indexedAt = vector.indexedAt.toISOString();
    asset.status = "ready";
    asset.processedAt = new Date().toISOString();
    asset.updatedAt = new Date().toISOString();
    asset.processingLogs.push(demoLog("complete", "info", `知识资产处理完成，已生成 ${vector.chunkCount} 个检索分块。`));
  } catch (error) {
    asset.status = "failed";
    asset.processingError = error instanceof Error ? error.message : "知识内容处理失败。";
    asset.indexedAt = null;
    asset.processingLogs.push(demoLog("failed", "error", asset.processingError));
  }
  return cloneDemoAsset(asset);
}

function filterDemoAssets(assets: KnowledgeAssetRecord[], filters: KnowledgeAssetListFilters) {
  const query = filters.query?.trim().toLowerCase();
  return assets.filter((asset) => {
    if (!filters.includeArchived && !filters.status && asset.status === "archived") return false;
    if (filters.status && asset.status !== filters.status) return false;
    if (filters.kind && asset.kind !== filters.kind) return false;
    if (filters.visibility && asset.visibility !== filters.visibility) return false;
    if (filters.tag && !asset.tags.includes(filters.tag)) return false;
    if (filters.representativeId && !asset.representativeLinks.some((link) => link.representativeId === filters.representativeId && link.enabled)) return false;
    return !query || [asset.title, asset.originalFileName ?? "", asset.sourceUrl ?? "", ...asset.tags, ...asset.autoTags].join(" ").toLowerCase().includes(query);
  });
}

function cloneDemoAsset(asset: KnowledgeAssetRecord): KnowledgeAssetRecord {
  return structuredClone(asset);
}

const demoKnowledgeAssets: KnowledgeAssetRecord[] = [
  makeSeedAsset({
    id: "knowledge_founder_profile",
    kind: "pdf",
    title: "Founder profile 2026",
    fileName: "Founder-profile-2026.pdf",
    tags: ["创始人", "品牌"],
    autoTags: ["团队", "品牌", "服务"],
    visibility: "selected_representatives",
    summary: "Lin 专注于 AI automation、代表型 agent 体验和业务流程设计，帮助有稳定 inbound 的小团队建立可信、可控的对外代理。",
    text: "Lin 是 Delegate 的创始人，专注于 AI automation、对外代理体验和服务流程设计。Delegate 帮助小团队将重复的 inbound 接待、资格筛选、资料交付和人工转接流程结构化。对外沟通应清晰、直接、礼貌，并优先给出可执行的下一步。",
    linked: true,
  }),
  makeSeedAsset({
    id: "knowledge_service_policy",
    kind: "docx",
    title: "服务范围与交付政策",
    fileName: "service-policy.docx",
    tags: ["服务", "政策"],
    autoTags: ["服务", "政策", "价格"],
    visibility: "organization_shared",
    summary: "说明咨询服务的适用客户、标准交付范围、报价边界、退款原则和必须转人工处理的情况。",
    text: "本政策说明 Delegate 咨询服务的适用范围。对外代理可以介绍服务、收集预算与时间要求，但不得直接承诺最终报价、折扣或退款。涉及敏感资料、合同条款和高价值交易时必须转人工审批。",
    linked: true,
  }),
  makeSeedAsset({
    id: "knowledge_product_faq",
    kind: "markdown",
    title: "Delegate 产品 FAQ",
    fileName: "product-faq.md",
    tags: ["产品", "FAQ"],
    autoTags: ["产品", "FAQ", "技术"],
    visibility: "public_material",
    summary: "覆盖对外代理是什么、能完成哪些公开任务、知识权限如何生效，以及何时需要主人审批。",
    text: "Delegate 是对外代理操作系统。对外代理使用已授权的公开知识回答常见问题、筛选线索、收集需求并交付公开资料。私有文件、账号操作、退款、折扣和敏感材料默认不能自动访问或执行，需要主人明确审批。",
    linked: false,
  }),
];

function makeSeedAsset(input: {
  id: string;
  kind: KnowledgeAssetRecord["kind"];
  title: string;
  fileName: string;
  tags: string[];
  autoTags: string[];
  visibility: KnowledgeAssetRecord["visibility"];
  summary: string;
  text: string;
  linked: boolean;
}): KnowledgeAssetRecord {
  const createdAt = "2026-07-12T03:20:00.000Z";
  return {
    id: input.id,
    kind: input.kind,
    status: "ready",
    visibility: input.visibility,
    title: input.title,
    originalFileName: input.fileName,
    mimeType: null,
    sizeBytes: 128_400,
    sourceUrl: null,
    sourceText: input.text,
    sourceObjectBucket: null,
    sourceObjectKey: null,
    sourceObjectEtag: null,
    sourceObjectVersion: null,
    sourceObjectChecksum: null,
    extractedText: input.text,
    summary: input.summary,
    tags: input.tags,
    autoTags: input.autoTags,
    checksum: createHash("sha256").update(input.text).digest("hex"),
    processingError: null,
    processingVersion: 1,
    vectorBackend: "memory",
    vectorUri: `viking://resources/delegate/workspaces/demo/knowledge/${input.id}.md`,
    vectorChunkCount: 1,
    embeddingModel: "deterministic-demo-embedding",
    indexedAt: createdAt,
    processedAt: createdAt,
    archivedAt: null,
    createdAt,
    updatedAt: createdAt,
    representativeLinks: input.linked ? [{ representativeId: demoRepresentative.id, representativeSlug: demoRepresentative.slug, representativeName: demoRepresentative.name, usageMode: "both", reviewStatus: "approved", enabled: true, priority: 80 }] : [],
    processingLogs: [
      { id: `${input.id}_queued`, stage: "queued", level: "info", message: "知识资产已创建。", metadata: null, createdAt },
      { id: `${input.id}_complete`, stage: "complete", level: "info", message: "知识资产处理完成，可供已授权代表使用。", metadata: null, createdAt },
    ],
  };
}

async function assertKnowledgeIngestionIdle(assetId: string, tx: Prisma.TransactionClient = prisma): Promise<void> {
  const job = await tx.knowledgeIngestionJob.findUnique({ where: { assetId }, select: { status: true, attempts: true } });
  if (job && ["pending", "running"].includes(job.status) && job.attempts < KNOWLEDGE_INGESTION_FOREGROUND_ATTEMPTS) {
    throw new KnowledgeLibraryError("该文件仍在后台处理中，请处理完成后再修改或归档。", 409);
  }
}

/** Validate the complete selection before reading only the requested leading bodies. */
export async function getFaqKnowledgeAssets(ownerId: string, assetIds: string[], bodyLimit: number) {
  if (!ownerId.trim()) throw new KnowledgeLibraryError("Authentication required.", 401);
  if (!Number.isSafeInteger(bodyLimit) || bodyLimit <= 0 || new Set(assetIds).size !== assetIds.length || assetIds.some(id => !id.trim())) throw new KnowledgeLibraryError("Invalid asset selection.", 400);
  if (!assetIds.length) return [];
  return prisma.$transaction(async (tx) => {
    const metadata = await tx.knowledgeAsset.findMany({
      where: { ownerId, id: { in: assetIds } },
      select: { id: true, status: true },
    });
    if (metadata.length !== assetIds.length || metadata.some((row) => row.status !== KnowledgeAssetStatus.READY)) {
      throw new KnowledgeLibraryError("One or more knowledge assets are unavailable.", 400);
    }
    const selectedIds = assetIds.slice(0, bodyLimit);
    if (!selectedIds.length) return [];
    const rows = await tx.knowledgeAsset.findMany({
      where: { ownerId, id: { in: selectedIds }, status: KnowledgeAssetStatus.READY },
      select: { id: true, title: true, extractedText: true, updatedAt: true, processingVersion: true },
    });
    if (rows.length !== selectedIds.length) throw new KnowledgeLibraryError("One or more knowledge assets are unavailable.", 400);
    const byId = new Map(rows.map((row) => [row.id, row]));
    return selectedIds.map((id) => byId.get(id)!);
  }, { isolationLevel: "RepeatableRead" });
}
