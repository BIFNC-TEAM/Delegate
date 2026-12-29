import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { publishedPreview } from "./conversation-platform";
import { previewProfile } from "@delegate/domain/representative-knowledge-settings";

export type PreviewSource =
  | { type: "draft"; fileIds: string[] }
  | { type: "published"; version: number };

export async function readPreviewContext(
  ownerId: string, slug: string, source: PreviewSource, question: string,
) {
  return prisma.$transaction(async tx => {
    const rep = await tx.representative.findFirst({
      where: { ownerId, slug },
      select: { id: true, owner: { select: { displayName: true } },
        activeVersion: { select: { id: true, versionNumber: true, snapshot: true } } },
    });
    if (!rep) return null;
    const version = rep.activeVersion;
    const current = source.type === "published" && version?.versionNumber === source.version
      ? publishedPreview(version.snapshot) : undefined;
    if (source.type === "published" && !current) return null;
    const ids = source.type === "draft" ? source.fileIds : current?.fileIds ?? [];
    const profile = current ? previewProfile(current, current.ownerName ?? rep.owner.displayName, question) : undefined;
    if (!ids.length) return { profile, documents: [] };

    // Select a bounded excerpt in PostgreSQL. A single asset can hold two million characters.
    // A draft can contain a newly selected asset before its first representative binding.
    const corpus = source.type === "draft"
      ? Prisma.sql`SELECT id, title, "extractedText" AS body FROM "KnowledgeAsset"
          WHERE "ownerId" = ${ownerId} AND id IN (${Prisma.join(ids)})
          AND status = 'READY' AND "archivedAt" IS NULL`
      : Prisma.sql`SELECT a.id, COALESCE(r."citationTitle", a.title) AS title, r."safeText" AS body
          FROM "RepresentativeVersionResource" r
          JOIN "KnowledgeAsset" a ON a.id = r."knowledgeAssetId"
          JOIN "KnowledgeAssetRepresentative" link ON link."assetId" = a.id AND link."representativeId" = r."representativeId"
          WHERE a."ownerId" = ${ownerId} AND a.id IN (${Prisma.join(ids)}) AND a."archivedAt" IS NULL
          AND a.status <> 'ARCHIVED' AND link.enabled AND link."reviewStatus" = 'APPROVED'
          AND r."publishedVersionId" = ${version!.id} AND r."representativeId" = ${rep.id}
          AND r."sourceKind" = 'KNOWLEDGE_ASSET'`;
    const terms = [...new Set(question.toLowerCase().match(/[a-z0-9_-]{3,}|[\p{Script=Han}]{2,4}/gu) ?? [])].slice(0, 10);
    const matches = terms.map(term => Prisma.sql`NULLIF(strpos(lower(body), ${term}), 0)`);
    const position = matches.length ? Prisma.sql`LEAST(${Prisma.join(matches)})` : Prisma.sql`NULL::integer`;
    const documents = await tx.$queryRaw<{ title: string; text: string }[]>(Prisma.sql`
      WITH corpus AS (${corpus}), ranked AS (
        SELECT id, title, body, ${position} AS hit FROM corpus WHERE body IS NOT NULL AND body <> ''
      )
      SELECT title, substring(body FROM greatest(1, hit - 700) FOR 2400) AS text
      FROM ranked ORDER BY hit NULLS LAST, id LIMIT 6`);
    return { profile, documents };
  }, { isolationLevel: "RepeatableRead" });
}
