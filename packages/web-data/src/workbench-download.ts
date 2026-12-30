import type { OriginalPin } from "./workbench-original-pins";
import { getPublicRepresentativeRuntime } from "./representative-setup";
import { prisma } from "./prisma";
import { checksumKnowledgeSource, readKnowledgeSource } from "./knowledge-storage";
import { PublicMaterialAccessError } from "./public-material-delivery";

import { grantSelect, matchesGrant, originalSnapshot } from "./workbench-original-pins";

async function publishedDownloads(slug: string) {
  const runtime = await getPublicRepresentativeRuntime(slug);
  if (runtime.status !== "available" || !runtime.setup.knowledgeSettings) return;
  const rep = await prisma.representative.findUnique({
    where: { slug },
    select: { id: true, ownerId: true, activeVersion: { select: {
      id: true, snapshot: true, downloadGrants: { select: grantSelect },
    } } },
  });
  const active = rep?.activeVersion;
  const parsed = originalSnapshot.safeParse(active?.snapshot);
  if (!rep || !active || !parsed.success || runtime.setup.id !== rep.id) return;
  const selected = new Set(runtime.setup.knowledgeSettings.files.map(f => f.id));
  const pins = parsed.data.knowledgeAssets.filter(pin =>
    selected.has(pin.assetId) && parsed.data.knowledgeSettings.files.some(f => f.id === pin.assetId)
    && active.downloadGrants.some(grant => matchesGrant(pin, grant, rep.ownerId)),
  );
  return {
    pins, versionId: active.id,
    // The final asset query must observe the grant itself. A withdrawal can
    // happen after loading the publication but before fetching this row.
    grantFor: (pin: OriginalPin) => ({
      representativeLinks: { some: { representativeId: rep.id,
        downloadGrants: { some: { ownerId: rep.ownerId, versionId: active.id,
          assetId: pin.assetId, checksum: pin.checksum, processingVersion: pin.processingVersion,
          sourceObjectChecksum: pin.sourceObjectChecksum!,
        } },
      } },
    }),
    visibility: {
      ownerId: rep.ownerId, status: "READY" as const, archivedAt: null,
      visibility: { in: ["SELECTED_REPRESENTATIVES", "PUBLIC_MATERIAL"] as ("SELECTED_REPRESENTATIVES" | "PUBLIC_MATERIAL")[] },
      representativeLinks: { some: { representativeId: rep.id, enabled: true, reviewStatus: "APPROVED" as const,
        representative: { activeVersionId: active.id, publicMode: true, lifecycleState: "PUBLISHED" as const },
      } },
    },
  };
}

export async function listWorkbenchDownloads(slug: string) {
  const published = await publishedDownloads(slug);
  if (!published?.pins.length) return [];
  const rows = await prisma.knowledgeAsset.findMany({
    where: {
      OR: published.pins.map(pin => ({
        id: pin.assetId, checksum: pin.checksum, processingVersion: pin.processingVersion,
        sourceObjectChecksum: pin.sourceObjectChecksum!, ...published.grantFor(pin),
      })),
      ...published.visibility,
      sourceObjectBucket: { not: null },
      sourceObjectKey: { not: null },
    },
    select: { id: true, title: true },
  });
  return rows.map((row) => ({
    ...row,
    url: '/reps/' + encodeURIComponent(slug) + '/knowledge/' + encodeURIComponent(row.id) + '/download?versionId=' + encodeURIComponent(published.versionId),
  }));
}

async function authorizedFile(slug: string, assetId: string, versionId: string) {
  const published = await publishedDownloads(slug);
  const pin = published?.pins.find(p => p.assetId === assetId);
  if (!published || !pin || !versionId || published.versionId !== versionId) throw new PublicMaterialAccessError("该资料未开放下载。", 403);
  const asset = await prisma.knowledgeAsset.findFirst({
    where: {
      id: assetId, ...published.visibility, AND: published.grantFor(pin),
      checksum: pin.checksum, processingVersion: pin.processingVersion,
    },
    select: {
      sourceObjectBucket: true, sourceObjectKey: true, sourceObjectChecksum: true,
      mimeType: true, originalFileName: true, title: true,
    },
  });
  if (!asset?.sourceObjectBucket || !asset.sourceObjectKey)
    throw new PublicMaterialAccessError("原文件不可用，请联系创建者。", 404);
  if (!pin.sourceObjectChecksum || asset.sourceObjectChecksum !== pin.sourceObjectChecksum)
    throw new PublicMaterialAccessError("原文件已变更，请刷新后重试。", 410);
  return { ...asset, bucket: asset.sourceObjectBucket, objectKey: asset.sourceObjectKey,
    ownerId: published.visibility.ownerId, checksum: pin.checksum, version: pin.processingVersion };
}

export async function readWorkbenchDownload(slug: string, assetId: string, versionId: string) {
  const asset = await authorizedFile(slug, assetId, versionId);
  const object = await readKnowledgeSource({ bucket: asset.bucket, objectKey: asset.objectKey });
  // Permissions or the source can change during a large transfer. The pin hashes extracted
  // text, while sourceObjectChecksum hashes the original file bytes.
  const current = await authorizedFile(slug, assetId, versionId);
  if (asset.ownerId !== current.ownerId || asset.version !== current.version || asset.checksum !== current.checksum
    || asset.bucket !== current.bucket || asset.objectKey !== current.objectKey
    || asset.sourceObjectChecksum !== current.sourceObjectChecksum
    || checksumKnowledgeSource(object.bytes) !== asset.sourceObjectChecksum)
    throw new PublicMaterialAccessError("原文件已变更，请刷新后重试。", 410);
  return {
    bytes: object.bytes,
    contentType: asset.mimeType || object.contentType || "application/octet-stream",
    fileName: (asset.originalFileName || asset.title).replace(/[\r\n\\/]/g, "_"),
  };
}
