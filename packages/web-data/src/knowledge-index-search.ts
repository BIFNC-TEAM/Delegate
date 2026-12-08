import { hasCurrentKnowledgeBinding } from "./knowledge-scoped-index";
import { buildKnowledgeClient } from "./knowledge-vector";
import { prisma } from "./prisma";

export async function findAuthorizedKnowledgeIndex(params: {
  ownerId: string | null | undefined;
  assetId: string;
  representativeId?: string;
  query: string;
}) {
  const { ownerId, assetId, representativeId, query } = params;
  if (!ownerId || !process.env.DATABASE_URL) return [];
  const scopeKey = representativeId ? `representative:${representativeId}` : "workspace";
  const asset = await prisma.knowledgeAsset.findFirst({
    where: { id: assetId, ownerId, status: "READY", archivedAt: null },
    select: { processingVersion: true, checksum: true },
  });
  if (!asset?.checksum) return [];
  const scopes = await prisma.knowledgeIndexScope.findMany({
    where: { assetId, scopeKey, version: asset.processingVersion, checksum: asset.checksum, status: "succeeded" },
  });
  for (const scope of scopes) {
    if (!await hasCurrentKnowledgeBinding(scope)) continue;
    const result = await buildKnowledgeClient(ownerId, { scoped: true, timeoutMs: 10_000 }).find({
      query, targetUri: scope.targetUri, limit: 10,
    });
    const current = await prisma.knowledgeAsset.findFirst({
      where: { id: assetId, ownerId, archivedAt: null, status: "READY", processingVersion: scope.version, checksum: scope.checksum },
      select: { id: true },
    });
    if (!current || !await hasCurrentKnowledgeBinding(scope)) return [];
    return result.resources.filter((hit) => hit.uri === scope.targetUri || hit.uri.startsWith(`${scope.targetUri}/`));
  }
  return [];
}
