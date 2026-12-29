import { PublicMaterialAccessError } from "./public-material-delivery";
import { readWorkbenchDownload } from "./workbench-download";
import { containsToolProtocol } from "@delegate/model-runtime/tool-protocol";
import { Prisma } from "@prisma/client";
import { revalidateCitationHistoryAcquisitionInTransaction } from "./agent-context-authorization";
import {
  assertCitationRangeBounds, citationBodyHash, citationFingerprint, citationRangeManifest,
  readCitationRangesInTransaction, readDeliveredCitationOriginInTransaction,
  readHistoricalCitationAcquisition, readHistoricalPublicCitationProjectionInTransaction,
} from "./citation-persistence";
import { prisma } from "./prisma";
import { publicKnowledgeAssetFilter } from "./workspace/public-knowledge";
import { buildWebConversationThreadId } from "./web-audience";

export type PublicCitationRange = { id: string; start: number; end: number };
export type PublicRangeSource = { downloadUrl?: string; title: string; number?: number; domain?: string; url?: string };
export type PublicCitationSources = { status: "available" | "unavailable"; sources: PublicRangeSource[] };
export const publicCitationRangeProjection = {
  orderBy: { ordinal: "asc" as const }, select: { id: true, start: true, end: true, ordinal: true, bodyHash: true,
    sources: { select: { source: { select: { ordinal: true } } } } },
};
const record = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
export function projectPublicCitationRanges(message: { text: string | null; content: unknown; citationRanges?: Array<{ id: string; start: number; end: number; ordinal: number; bodyHash: string; sources: Array<{ source: { ordinal: number } }> }> }): PublicCitationRange[] | undefined {
  const content = record(message.content);
  if (content.citationProtocol !== "reference-v1") return undefined;
  const rows = message.citationRanges ?? [];
  const ranges = rows.map(row => ({ start: row.start, end: row.end, sourceIds: row.sources.map(item => String(item.source.ordinal)) }));
  try {
    assertCitationRangeBounds(message.text ?? "", ranges);
    if (rows.some((row, index) => row.ordinal !== index + 1 || row.bodyHash !== citationBodyHash(message.text ?? ""))
      || citationFingerprint(content.citationManifest) !== citationFingerprint(citationRangeManifest(message.text ?? "", ranges))) return [];
    return rows.map(({ id, start, end }) => ({ id, start, end }));
  } catch { return []; }
}

export class PublicCitationSourceError extends Error {
  constructor(readonly status: 400 | 404) { super(status === 404 ? "citation_not_found" : "invalid_citation_request"); }
}
const unavailable = (): PublicCitationSources => ({ status: "unavailable", sources: [] });

/** Read-only range lookup under the requesting visitor's current identity.
 * Never trust client-supplied source lists, titles, coordinates or old metadata.
 */
type CitationScope = { representativeSlug: string; audienceIdentityId: string; audienceId: string; messageId: string; rangeId: string };
type CitationPin = { versionId: string; assetId: string; ordinal: number };
function citationPath(input: CitationScope, pin: CitationPin) {
  const params = new URLSearchParams({ versionId: pin.versionId, messageId: input.messageId,
    rangeId: input.rangeId, ordinal: String(pin.ordinal) });
  return `/reps/${encodeURIComponent(input.representativeSlug)}/knowledge/${encodeURIComponent(pin.assetId)}/download?${params}`;
}

export async function readCitationDownload(input: CitationScope & CitationPin) {
  const { versionId, assetId, ordinal, ...scope } = input;
  const expected = citationPath(scope, { versionId, assetId, ordinal });
  const check = async () => {
    let liveVersion: string | undefined;
    const card = await resolveSources(scope, (url, live) => { if (url === expected) liveVersion = live; })
      .catch(error => { if (!(error instanceof PublicCitationSourceError)) throw error; return unavailable(); });
    if (card.status !== "available" || !liveVersion) throw new PublicMaterialAccessError("此引用已不可用。", 403);
    return liveVersion;
  };
  const live = await check();
  const file = await readWorkbenchDownload(scope.representativeSlug, assetId, live);
  if (await check() !== live) throw new PublicMaterialAccessError("引用授权已变更。", 410);
  return file;
}

export function getPublicCitationSources(input: CitationScope) {
  return resolveSources(input);
}

async function resolveSources(input: CitationScope, onOriginal?: (url: string, live: string) => void): Promise<PublicCitationSources> {
  for (const value of Object.values(input)) if (typeof value !== "string" || !value.trim() || value.length > 191) throw new PublicCitationSourceError(400);
  return prisma.$transaction(async tx => {
    const message = await tx.message.findFirst({ where: { id: input.messageId, senderType: "REPRESENTATIVE", deliveryStatus: "SENT", redactedAt: null,
      OR: [{ retentionExpiresAt: null }, { retentionExpiresAt: { gt: new Date() } }],
      conversation: { representative: { slug: input.representativeSlug }, audienceIdentityId: input.audienceIdentityId, sourceChannel: "web", channelThreadId: buildWebConversationThreadId(input.audienceId) } },
      select: { id: true, text: true, content: true, outputForGenerationRuns: { where: { status: "COMPLETED" }, take: 1, orderBy: { completedAt: "desc" }, select: { id: true } } } });
    if (!message) throw new PublicCitationSourceError(404);
    const origin = message.outputForGenerationRuns[0];
    if (!origin || !message.text || containsToolProtocol(message.text)) return unavailable();
    const rangeExists = await tx.messageCitationRange.findFirst({ where: { id: input.rangeId, messageId: message.id }, select: { id: true } });
    if (!rangeExists) throw new PublicCitationSourceError(404);
    const ranges = await readCitationRangesInTransaction(tx, message.id, message.text);
    const range = ranges?.find(item => item.id === input.rangeId);
    if (!range) return unavailable();
    try {
      const historical = await readDeliveredCitationOriginInTransaction(tx, origin.id, message.id);
      if (!historical || historical.currentScope.audienceIdentityId !== input.audienceIdentityId) return unavailable();
      const { scope } = historical;
      const showNumbers = !historical.merged && record(message.content).showCitationNumbers === true;
      const sources: PublicRangeSource[] = [];
      for (const item of [...range.sources].sort((a, b) => a.source.ordinal - b.source.ordinal)) {
        const source = item.source;
        let downloadUrl: string | undefined;
        const acquisition = readHistoricalCitationAcquisition(historical, source, item.acquisition);
        if (!acquisition) return unavailable();
        if (source.sourceKind === "public_knowledge") {
          // Public historical metadata is tied to the old published resource,
          // with live asset/binding checks; it does not grant model reuse.
          const projection = await readHistoricalPublicCitationProjectionInTransaction(tx, historical, source, acquisition);
          if (!projection) return unavailable();
          if (projection.knowledgeAssetId) {
            const asset = await tx.knowledgeAsset.findFirst({ where: { id: projection.knowledgeAssetId, ...publicKnowledgeAssetFilter(scope.ownerId),
              representativeLinks: { some: { representativeId: scope.representativeId, enabled: true, reviewStatus: "APPROVED" } } }, select: { id: true } });
            if (!asset) return unavailable();
          }
          const resource = await tx.representativeVersionResource.findUnique({ where: { publishedVersionId_resourceKey: { publishedVersionId: source.versionKey, resourceKey: projection.resourceKey } },
            select: { representativeId: true, contentHash: true, safeText: true, sourceKind: true, knowledgeAssetId: true, publishedVersion: { select: { status: true } } } });
          if (!resource || resource.representativeId !== scope.representativeId || resource.contentHash !== source.contentHash
            || resource.knowledgeAssetId !== projection.knowledgeAssetId || resource.sourceKind !== projection.sourceKind
            || resource.publishedVersion.status !== "PUBLISHED" || !resource.safeText
            || citationBodyHash(resource.safeText) !== resource.contentHash) return unavailable();
          if (resource.knowledgeAssetId) {
            // Join the immutable source referenced by this answer to a matching
            // live grant. A later FAQ release may still use the exact same bytes.
            const [match] = await tx.$queryRaw<Array<{ versionId: string }>>`
              SELECT g."versionId" FROM "WorkbenchDownloadGrant" g
              JOIN "Representative" r ON r.id = g."representativeId" AND r."activeVersionId" = g."versionId"
              JOIN "RepresentativeVersion" v ON v."representativeId" = r.id AND v.id = ${source.versionKey}
              JOIN "KnowledgeAsset" a ON a.id = g."assetId" AND a."ownerId" = r."ownerId"
              WHERE g."representativeId" = ${scope.representativeId} AND g."assetId" = ${resource.knowledgeAssetId}
                AND g."ownerId" = ${scope.ownerId} AND r."ownerId" = g."ownerId" AND a.status = 'READY'
                AND r."publicMode" AND r."lifecycleState" = 'PUBLISHED' AND a."archivedAt" IS NULL
                AND g."sourceObjectChecksum" = a."sourceObjectChecksum" AND g."processingVersion" = a."processingVersion"
                AND g.checksum = ${source.contentHash} AND g.checksum = a.checksum
                AND v.snapshot->'knowledgeAssets' @> jsonb_build_array(jsonb_build_object(
                  'assetId', g."assetId", 'processingVersion', g."processingVersion", 'checksum', g.checksum,
                  'sourceObjectChecksum', g."sourceObjectChecksum"))
            `;
            if (match) {
              downloadUrl = citationPath(input, { assetId: resource.knowledgeAssetId, versionId: source.versionKey, ordinal: source.ordinal });
              onOriginal?.(downloadUrl, match.versionId);
            }
          }
        } else if (!historical.merged && ["governed_memory", "web", "mcp"].includes(source.sourceKind)) {
          await revalidateCitationHistoryAcquisitionInTransaction(tx, scope, origin.id, acquisition, { delivery: true });
        } else return unavailable();
        const metadata = record(source.metadata);
        if (typeof metadata.title !== "string" || !metadata.title.trim()) return unavailable();
        const visible: PublicRangeSource = { title: metadata.title.slice(0, 200), ...(showNumbers ? { number: source.ordinal } : {}) };
        if (source.sourceKind !== "public_knowledge" && typeof metadata.url === "string") {
          const url = new URL(metadata.url);
          if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) { visible.url = url.href; visible.domain = url.hostname; }
        }
        if (downloadUrl) visible.downloadUrl = downloadUrl;
        sources.push(visible);
      }
      return { status: "available", sources };
    } catch { return unavailable(); }
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
