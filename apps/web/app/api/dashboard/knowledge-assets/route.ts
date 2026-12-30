import { readKnowledgeUpload, acquireKnowledgeUpload } from "./upload-body";
import { KNOWLEDGE_FILE_BYTES, KNOWLEDGE_TEXT_CHARACTERS } from "@delegate/domain/knowledge-limits";
import { NextResponse } from "next/server";
import { ZodError } from "zod";

import {
  KnowledgeLibraryError,
  knowledgeBrowserCaptureSchema,
  checksumKnowledgeSource,
  createKnowledgeAsset,
  deleteKnowledgeSource,
  detectKnowledgeFileKind,
  findKnowledgeFileConflicts,
  getKnowledgeAsset,
  listKnowledgeAssets,
  listKnowledgeImportNames,
  listKnowledgeRepresentativeOptions,
  resolveUniqueKnowledgeAssetTitle,
  resolveKnowledgeLibraryOwnerId,
  enqueueKnowledgeIngestion,
  storeKnowledgeSource,
  type KnowledgeAssetCreateInput,
  type KnowledgeAssetListFilters,
  type KnowledgeAssetRecord,
} from "@delegate/web-data";

import { dashboardAuthErrorResponse, requireDashboardApiOwnerSession } from "../auth";
import { withPrivateNoStore } from "../../private-response";
import { obsidianImportSchema } from "@delegate/web-data/knowledge-obsidian";
import { notionImportSchema } from "@delegate/web-data/notion-types";

export async function GET(request: Request) {
  try {
    const session = await requireDashboardApiOwnerSession();
    const ownerId = await resolveKnowledgeLibraryOwnerId(session?.ownerId, request.headers.get("x-delegate-representative"));
    const params = new URL(request.url).searchParams;
    if (params.get("namesOnly") === "true") return NextResponse.json({ names: await listKnowledgeImportNames(ownerId) });
    const filters: KnowledgeAssetListFilters = {
      ...(params.get("query") ? { query: params.get("query")! } : {}),
      ...(readEnum(params, "status", ["processing", "ready", "failed", "archived"] as const) ? { status: readEnum(params, "status", ["processing", "ready", "failed", "archived"] as const)! } : {}),
      ...(readEnum(params, "kind", ["pdf", "docx", "pptx", "xlsx", "image", "txt", "markdown", "url", "text"] as const) ? { kind: readEnum(params, "kind", ["pdf", "docx", "pptx", "xlsx", "image", "txt", "markdown", "url", "text"] as const)! } : {}),
      ...(readEnum(params, "visibility", ["owner_only", "organization_shared", "selected_representatives", "public_material"] as const) ? { visibility: readEnum(params, "visibility", ["owner_only", "organization_shared", "selected_representatives", "public_material"] as const)! } : {}),
      ...(params.get("tag") ? { tag: params.get("tag")! } : {}),
      ...(params.get("representativeId") ? { representativeId: params.get("representativeId")! } : {}),
      includeArchived: params.get("includeArchived") === "true",
    };
    const [assets, representatives] = await Promise.all([
      listKnowledgeAssets(ownerId, filters),
      listKnowledgeRepresentativeOptions(ownerId),
    ]);
    return NextResponse.json({ assets, representatives });
  } catch (error) {
    return knowledgeErrorResponse(error, "Failed to load the knowledge library.");
  }
}

export async function POST(request: Request) {
  const filesOnly = new URL(request.url).searchParams.get("view") === "files";
  let cleanup: (() => Promise<void>) | undefined;
  let release: (() => void) | undefined;
  try {
    const session = await requireDashboardApiOwnerSession();
    const ownerId = await resolveKnowledgeLibraryOwnerId(session?.ownerId, request.headers.get("x-delegate-representative"));
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("multipart/form-data")) {
      function receipt(asset: KnowledgeAssetRecord) {
        if (!filesOnly) return asset;
        const { id, title, kind, status, originalFileName } = asset;
        return { id, title, kind, status, originalFileName };
      }
      const headers = { "Cache-Control": "private, no-store" };
      release = acquireKnowledgeUpload();
      const upload = await readKnowledgeUpload(request);
      cleanup = upload.cleanup;
      const { form, file } = upload;
      if (!file || file.size === 0) {
        throw new KnowledgeLibraryError("请选择要上传的知识文件。", 422);
      }
      if (file.size > KNOWLEDGE_FILE_BYTES) {
        throw new KnowledgeLibraryError("文件不能超过 150 MB。", 413);
      }
      const kind = detectKnowledgeFileKind(file.name);
      const importMetadata = readFormString(form, "obsidianImport");
      const notionMetadata = readFormString(form, "notionImport");
      let notionImport;
      if (notionMetadata) {
        if (notionMetadata.length > 256_000 || kind !== "markdown" || importMetadata) throw new KnowledgeLibraryError("Notion 来源信息无效。", 422);
        try { notionImport = notionImportSchema.parse(JSON.parse(notionMetadata)); }
        catch { throw new KnowledgeLibraryError("Notion 来源信息无效。", 422); }
      }
      let obsidianImport;
      if (importMetadata) {
        if (importMetadata.length > 256_000 || kind !== "markdown") throw new KnowledgeLibraryError("Obsidian 导入仅支持 Markdown 笔记。", 422);
        try { obsidianImport = obsidianImportSchema.parse(JSON.parse(importMetadata)); }
        catch { throw new KnowledgeLibraryError("Obsidian 来源信息无效。", 422); }
      }
      const bytes = await file.arrayBuffer();
      if ((obsidianImport || notionImport) && new TextDecoder().decode(bytes).length > KNOWLEDGE_TEXT_CHARACTERS) throw new KnowledgeLibraryError("笔记正文超过 2,000,000 字符。", 413);
      const checksum = checksumKnowledgeSource(bytes);
      const conflictPolicy = obsidianImport ? "keep_both" : readUploadConflictPolicy(form);
      const conflicts = await findKnowledgeFileConflicts(ownerId, {
        fileName: file.name,
        checksum,
      });
      if (conflictPolicy === "skip_duplicates" && conflicts.exact) {
        return NextResponse.json({
          asset: receipt(await getKnowledgeAsset(ownerId, conflicts.exact.id)),
          upload: {
            outcome: "skipped_duplicate",
            conflictType: "exact",
            conflictAssetId: conflicts.exact.id,
          },
        }, { headers });
      }
      const replacement = conflictPolicy === "replace_existing"
        ? conflicts.exact ?? conflicts.sameName
        : null;
      const stored = await storeKnowledgeSource({
        ownerId,
        fileName: file.name,
        contentType: file.type || "application/octet-stream",
        bytes,
      });
      let asset;
      try {
        if (replacement) {
          asset = await enqueueKnowledgeIngestion(ownerId, replacement.id, {
            ...(notionImport ? { notionImport } : {}),
            kind,
            originalFileName: file.name,
            mimeType: file.type || "application/octet-stream",
            sizeBytes: file.size,
            sourceObjectBucket: stored.bucket,
            sourceObjectKey: stored.objectKey,
            ...(stored.etag ? { sourceObjectEtag: stored.etag } : {}),
            ...(stored.versionId ? { sourceObjectVersion: stored.versionId } : {}),
            sourceObjectChecksum: stored.checksum,
          });
        } else {
          const title = obsidianImport ? file.name.replace(/\.[^.]+$/, "").slice(0, 180) : await resolveUniqueKnowledgeAssetTitle(
            ownerId,
            readFormString(form, "title") || file.name.replace(/\.[^.]+$/, ""),
          );
          asset = await createKnowledgeAsset(ownerId, {
            kind,
            title,
            ...(obsidianImport ? { metadata: { obsidianImport } } : {}),
            ...(notionImport ? { metadata: { notionImport }, sourceUrl: notionImport.sourceUrl } : {}),
            ...(obsidianImport?.publishSource ? { sourceUrl: obsidianImport.publishSource.sourceUrl } : {}),
            visibility: readVisibility(form),
            originalFileName: file.name,
            mimeType: file.type || "application/octet-stream",
            sizeBytes: file.size,
            sourceObjectBucket: stored.bucket,
            sourceObjectKey: stored.objectKey,
            ...(stored.etag ? { sourceObjectEtag: stored.etag } : {}),
            ...(stored.versionId ? { sourceObjectVersion: stored.versionId } : {}),
            sourceObjectChecksum: stored.checksum,
            tags: readJsonArray<string>(form, "tags"),
            representativeLinks: readJsonArray<NonNullable<KnowledgeAssetCreateInput["representativeLinks"]>[number]>(form, "representativeLinks"),
            createdBy: session?.email ?? session?.ownerId ?? "dashboard-owner",
          }, { processingMode: "deferred", ...((obsidianImport || notionImport) ? { numberFileName: true } : {}) });
        }
      } catch (error) {
        await deleteKnowledgeSource({ bucket: stored.bucket, objectKey: stored.objectKey }).catch(() => undefined);
        throw error;
      }
      const assetId = asset.id;
      if (!replacement) await enqueueKnowledgeIngestion(ownerId, assetId);
      return NextResponse.json({
        asset: receipt(asset),
        upload: {
          outcome: replacement ? "replaced" : "created",
          ...(replacement
            ? {
                conflictType: conflicts.exact?.id === replacement.id ? "exact" : "same_name",
                conflictAssetId: replacement.id,
              }
            : conflicts.sameName
              ? { conflictType: "same_name", conflictAssetId: conflicts.sameName.id }
              : {}),
        },
      }, { status: replacement ? 200 : 201, headers });
    }

    const body = (await request.json()) as Record<string, unknown>;
    const {
      browserCapture,
      sourceObjectBucket: _sourceObjectBucket,
      sourceObjectKey: _sourceObjectKey,
      sourceObjectEtag: _sourceObjectEtag,
      sourceObjectVersion: _sourceObjectVersion,
      sourceObjectChecksum: _sourceObjectChecksum,
      ...publicBody
    } = body;
    const capture = browserCapture === undefined ? null : knowledgeBrowserCaptureSchema.parse(browserCapture);
    if (capture && publicBody.kind !== "url") throw new KnowledgeLibraryError("浏览器采集仅适用于网址知识。", 422);
    const asset = await createKnowledgeAsset(ownerId, {
      ...(publicBody as KnowledgeAssetCreateInput),
      ...(capture ? {
        sourceUrl: capture.sourceUrl,
        sourceText: capture.text,
        metadata: { ingestionMethod: "browser_capture", capturedAt: capture.capturedAt },
      } : {}),
      createdBy: session?.email ?? session?.ownerId ?? "dashboard-owner",
    }, { processingMode: "deferred" });
    const assetId = asset.id;
    await enqueueKnowledgeIngestion(ownerId, assetId);
    return NextResponse.json({ asset }, { status: 201 });
  } catch (error) {
    if (filesOnly) return withPrivateNoStore(knowledgeErrorResponse(error, "文件上传失败，请稍后重试。", false));
    return knowledgeErrorResponse(error, "Failed to import knowledge.");
  } finally { try { await cleanup?.(); } finally { release?.(); } }
}

function readEnum<const T extends readonly string[]>(params: URLSearchParams, key: string, allowed: T): T[number] | undefined {
  const value = params.get(key);
  return value && allowed.includes(value) ? (value as T[number]) : undefined;
}

function readFormString(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : "";
}

function readVisibility(form: FormData) {
  const value = readFormString(form, "visibility");
  const allowed = ["owner_only", "organization_shared", "selected_representatives", "public_material"] as const;
  return allowed.includes(value as (typeof allowed)[number]) ? value as (typeof allowed)[number] : "owner_only";
}

function readUploadConflictPolicy(form: FormData) {
  const value = readFormString(form, "conflictPolicy");
  const allowed = ["skip_duplicates", "replace_existing", "keep_both"] as const;
  return allowed.includes(value as (typeof allowed)[number])
    ? value as (typeof allowed)[number]
    : "skip_duplicates";
}

function readJsonArray<T>(form: FormData, key: string): T[] {
  const value = readFormString(form, key);
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) throw new Error();
    return parsed as T[];
  } catch {
    throw new KnowledgeLibraryError(`${key} 格式无效。`, 422);
  }
}

export function knowledgeErrorResponse(error: unknown, fallback: string, exposeUnexpectedError = true) {
  const authResponse = dashboardAuthErrorResponse(error);
  if (authResponse) return authResponse;
  if (error instanceof KnowledgeLibraryError) {
    return NextResponse.json({ error: error.message }, { status: error.statusCode });
  }
  if (error instanceof ZodError) {
    return NextResponse.json({ error: error.issues[0]?.message ?? "提交内容无效。", issues: error.issues }, { status: 422 });
  }
  return NextResponse.json({ error: exposeUnexpectedError && error instanceof Error ? error.message : fallback }, { status: 500 });
}
