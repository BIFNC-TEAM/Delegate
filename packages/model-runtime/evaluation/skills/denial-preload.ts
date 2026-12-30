// Explicit --import for a dedicated worker after fixture publication. Never imported by the product.
import { mkdirSync } from "node:fs";
import { isAbsolute } from "node:path";
import { PrismaClient } from "@prisma/client";
import { collectDenials } from "./denials";
import { isolatedDatabaseUrl, QA_OWNER_ID, representatives } from "./local-scope";

const dir = process.env.DELEGATE_SKILLS_EVAL_DENIAL_DIR;
if (!dir || !isAbsolute(dir) || process.env.NODE_ENV === "production" || !process.env.DATABASE_URL) {
  throw Error("isolated_denial_recorder_required");
}
const db = new PrismaClient({ datasourceUrl: isolatedDatabaseUrl(process.env, true) });
try {
  const rows = await db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    return tx.representative.findMany({
      where: { ownerId: QA_OWNER_ID, slug: { in: representatives.map(rep => rep.slug) }, activeVersionId: { not: null } },
      select: { id: true, activeVersionId: true },
    });
  });
  if (!rows.length) throw Error("published_skill_fixtures_required");
  mkdirSync(dir, { mode: 0o700 });
  collectDenials(dir, new Map(rows.map(row => [row.id, row.activeVersionId!])));
} finally {
  await db.$disconnect();
}
