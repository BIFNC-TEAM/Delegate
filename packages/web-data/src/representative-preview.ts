import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";

export async function readDraftPreviewContext(
  ownerId: string, slug: string, ids: string[], question: string,
) {
  return prisma.$transaction(async tx => {
    const rep = await tx.representative.findFirst({ where: { ownerId, slug }, select: { id: true } });
    if (!rep) return null;
    if (!ids.length) return { documents: [] };

    // Select a bounded excerpt in PostgreSQL. A single asset can hold two million characters.
    // A draft can contain a newly selected asset before its first representative binding.
    const corpus = Prisma.sql`SELECT id, title, "extractedText" AS body FROM "KnowledgeAsset"
          WHERE "ownerId" = ${ownerId} AND id IN (${Prisma.join(ids)})
          AND status = 'READY' AND "archivedAt" IS NULL`;
    const terms = [...new Set(question.toLowerCase().match(/[a-z0-9_-]{3,}|[\p{Script=Han}]{2,4}/gu) ?? [])].slice(0, 10);
    const matches = terms.map(term => Prisma.sql`NULLIF(strpos(lower(body), ${term}), 0)`);
    const position = matches.length ? Prisma.sql`LEAST(${Prisma.join(matches)})` : Prisma.sql`NULL::integer`;
    const documents = await tx.$queryRaw<{ title: string; text: string }[]>(Prisma.sql`
      WITH corpus AS (${corpus}), ranked AS (
        SELECT id, title, body, ${position} AS hit FROM corpus WHERE body IS NOT NULL AND body <> ''
      )
      SELECT title, substring(body FROM greatest(1, hit - 700) FOR 2400) AS text
      FROM ranked ORDER BY hit NULLS LAST, id LIMIT 6`);
    return { documents };
  }, { isolationLevel: "RepeatableRead" });
}
