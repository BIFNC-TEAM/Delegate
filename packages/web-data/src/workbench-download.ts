import { getPublicRepresentativeRuntime } from "./representative-setup";
import { prisma } from "./prisma";
import { readKnowledgeSource } from "./knowledge-storage";
import { PublicMaterialAccessError } from "./public-material-delivery";

export async function listWorkbenchDownloads(slug: string) {
  const runtime = await getPublicRepresentativeRuntime(slug);
  if (runtime.status !== "available" || !runtime.setup.knowledgeSettings)
    return [];
  const ids = runtime.setup.knowledgeSettings.files
    .filter((f) => f.allowDownload)
    .map((f) => f.id);
  const rep = await prisma.representative.findUnique({
    where: { slug },
    select: { ownerId: true },
  });
  if (!rep) return [];
  const rows = await prisma.knowledgeAsset.findMany({
    where: {
      id: { in: ids },
      ownerId: rep.ownerId,
      status: "READY",
      archivedAt: null,
      sourceObjectBucket: { not: null },
      sourceObjectKey: { not: null },
    },
    select: { id: true, title: true },
  });
  return rows.map((row) => ({
    ...row,
    url: `/reps/${encodeURIComponent(slug)}/knowledge/${encodeURIComponent(row.id)}/download`,
  }));
}

/** Every request rechecks the active published permission; draft switches never authorize downloads. */
export async function readWorkbenchDownload(slug: string, assetId: string) {
  const runtime = await getPublicRepresentativeRuntime(slug);
  if (
    runtime.status !== "available" ||
    !runtime.setup.knowledgeSettings?.files.some(
      (f) => f.id === assetId && f.allowDownload,
    )
  )
    throw new PublicMaterialAccessError("该资料未开放下载。", 403);
  const rep = await prisma.representative.findUnique({
    where: { slug },
    select: { ownerId: true, activeVersion: { select: { snapshot: true } } },
  });
  const snapshot = rep?.activeVersion?.snapshot as
    | {
        knowledgeSettings?: {
          files?: Array<{ id: string; allowDownload: boolean }>;
        };
        knowledgeAssets?: Array<{
          assetId: string;
          checksum: string;
          processingVersion: number;
        }>;
      }
    | undefined;
  // Recheck after the first read in case a newer version was activated meanwhile.
  if (
    !snapshot?.knowledgeSettings?.files?.some(
      (f) => f.id === assetId && f.allowDownload,
    )
  )
    throw new PublicMaterialAccessError("该资料未开放下载。", 403);
  const pin = snapshot.knowledgeAssets?.find((p) => p.assetId === assetId);
  if (!pin) throw new PublicMaterialAccessError("资料版本不可用。", 404);
  const asset = await prisma.knowledgeAsset.findFirst({
    where: {
      id: assetId,
      ownerId: rep!.ownerId,
      status: "READY",
      archivedAt: null,
      checksum: pin.checksum,
      processingVersion: pin.processingVersion,
    },
  });
  if (!asset?.sourceObjectBucket || !asset.sourceObjectKey)
    throw new PublicMaterialAccessError("原文件不可用，请联系创建者。", 404);
  const object = await readKnowledgeSource({
    bucket: asset.sourceObjectBucket,
    objectKey: asset.sourceObjectKey,
  });
  return {
    bytes: object.bytes,
    contentType:
      asset.mimeType || object.contentType || "application/octet-stream",
    fileName: (asset.originalFileName || asset.title).replace(
      /[\r\n\\/]/g,
      "_",
    ),
  };
}
