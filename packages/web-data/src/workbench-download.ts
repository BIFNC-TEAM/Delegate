import { getPublicRepresentativeRuntime } from "./representative-setup";
import { prisma } from "./prisma";
import { checksumKnowledgeSource, readKnowledgeSource } from "./knowledge-storage";
import { PublicMaterialAccessError } from "./public-material-delivery";

async function publishedDownloads(slug: string) {
  const runtime = await getPublicRepresentativeRuntime(slug);
  if (runtime.status !== "available" || !runtime.setup.knowledgeSettings) return;
  const rep = await prisma.representative.findUnique({
    where: { slug },
    select: { id: true, ownerId: true, activeVersion: { select: { snapshot: true } } },
  });
  const snapshot = rep?.activeVersion?.snapshot as {
    knowledgeSettings?: { files?: Array<{ id: string; allowDownload: boolean }> };
    knowledgeAssets?: Array<{ assetId: string; checksum: string; processingVersion: number }>;
  } | undefined;
  if (!rep || !snapshot?.knowledgeAssets) return;
  const allowed = new Set(runtime.setup.knowledgeSettings.files.filter(f => f.allowDownload).map(f => f.id));
  const pins = snapshot.knowledgeAssets.filter(pin =>
    allowed.has(pin.assetId) && pin.checksum && Number.isInteger(pin.processingVersion)
    && snapshot.knowledgeSettings?.files?.some(f => f.id === pin.assetId && f.allowDownload),
  );
  return {
    pins,
    visibility: {
      ownerId: rep.ownerId, status: "READY" as const, archivedAt: null,
      representativeLinks: { some: { representativeId: rep.id, enabled: true, reviewStatus: "APPROVED" as const } },
    },
  };
}

export async function listWorkbenchDownloads(slug: string) {
  const published = await publishedDownloads(slug);
  if (!published?.pins.length) return [];
  const rows = await prisma.knowledgeAsset.findMany({
    where: {
      OR: published.pins.map(({ assetId, checksum, processingVersion }) => ({
        id: assetId, checksum, processingVersion,
      })),
      ...published.visibility,
      sourceObjectBucket: { not: null },
      sourceObjectKey: { not: null },
    },
    select: { id: true, title: true },
  });
  return rows.map((row) => ({
    ...row,
    url: '/reps/' + encodeURIComponent(slug) + '/knowledge/' + encodeURIComponent(row.id) + '/download',
  }));
}

async function authorizedFile(slug: string, assetId: string) {
  const published = await publishedDownloads(slug);
  const pin = published?.pins.find(p => p.assetId === assetId);
  if (!published || !pin) throw new PublicMaterialAccessError("该资料未开放下载。", 403);
  const asset = await prisma.knowledgeAsset.findFirst({
    where: {
      id: assetId, ...published.visibility,
      checksum: pin.checksum, processingVersion: pin.processingVersion,
    },
    select: {
      sourceObjectBucket: true, sourceObjectKey: true, sourceObjectChecksum: true,
      mimeType: true, originalFileName: true, title: true,
    },
  });
  if (!asset?.sourceObjectBucket || !asset.sourceObjectKey)
    throw new PublicMaterialAccessError("原文件不可用，请联系创建者。", 404);
  return { ...asset, bucket: asset.sourceObjectBucket, objectKey: asset.sourceObjectKey,
    ownerId: published.visibility.ownerId, checksum: pin.checksum, version: pin.processingVersion };
}

export async function readWorkbenchDownload(slug: string, assetId: string) {
  const asset = await authorizedFile(slug, assetId);
  const object = await readKnowledgeSource({ bucket: asset.bucket, objectKey: asset.objectKey });
  // Permissions or the source can change during a large transfer. The pin hashes extracted
  // text, while sourceObjectChecksum hashes the original file bytes.
  const current = await authorizedFile(slug, assetId);
  if (asset.ownerId !== current.ownerId || asset.version !== current.version || asset.checksum !== current.checksum
    || asset.bucket !== current.bucket || asset.objectKey !== current.objectKey
    || asset.sourceObjectChecksum !== current.sourceObjectChecksum
    || (asset.sourceObjectChecksum && checksumKnowledgeSource(object.bytes) !== asset.sourceObjectChecksum))
    throw new PublicMaterialAccessError("原文件已变更，请刷新后重试。", 410);
  return {
    bytes: object.bytes,
    contentType: asset.mimeType || object.contentType || "application/octet-stream",
    fileName: (asset.originalFileName || asset.title).replace(/[\r\n\\/]/g, "_"),
  };
}
