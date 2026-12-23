import { frozenPatches } from "./patch-content";
import { z } from "zod";
import { renderAgentsPrompt } from "./agents-merge";
import type { Prisma, PrismaClient } from "@prisma/client";
import { checkWorkspaceChain, resolveWorkspaceChain } from "./scope";

export class InvalidWorkspacePin extends Error {
  constructor() { super("Invalid workspace snapshot"); }
}

export type VersionScope = { ownerId: string; representativeId: string; versionId: string };

// This reader accepts only the execution formats it can fully deliver.
// A legacy version must continue through its original published setup.
const plainSegment = z.strictObject({ scope: z.enum(["owner", "representative"]), text: z.string() });
const segment = z.union([plainSegment, plainSegment.extend({ languageRule: z.enum(["match", "simplified"]) })]);
const execution = z.strictObject({
  format: z.literal(1), versionId: z.string().min(1), chain: z.unknown(),
  segments: z.array(segment), patches: frozenPatches, legacyRole: z.literal(true).optional(),
});

export async function readExecution(tx: Prisma.TransactionClient, input: VersionScope & { snapshotId: string }) {
  const pin = await readWorkspacePin(tx, input);
  if ((pin.content as { format: unknown }).format === "legacy") {
    return { snapshotId: pin.id, basisId: pin.basisId, legacyRole: true as const,
      patches: [], segments: [], prompt: "" };
  }
  return decodeExecution(input, pin);
}

export function validateExecution(input: VersionScope, pin: { content: Prisma.JsonValue }) {
  const parsed = execution.safeParse(pin.content);
  if (!parsed.success) throw new InvalidWorkspacePin();
  const doc = parsed.data;
  if (doc.versionId !== input.versionId || (doc.legacyRole && doc.segments.length)) throw new InvalidWorkspacePin();
  try { checkWorkspaceChain(doc.chain, { id: input.representativeId, ownerId: input.ownerId }); }
  catch { throw new InvalidWorkspacePin(); }
  return doc;
}

export function decodeExecution(input: VersionScope, pin: { id: string; basisId: string; content: Prisma.JsonValue }) {
  const doc = validateExecution(input, pin);
  return { snapshotId: pin.id, basisId: pin.basisId, legacyRole: doc.legacyRole, patches: doc.patches, segments: doc.segments, prompt: renderAgentsPrompt(doc.segments) };
}

// Only independent messages select a current pointer. Continuing an existing
// job must pass its own immutable snapshot ID to readExecution.
export async function currentExecution(tx: Prisma.TransactionClient, input: VersionScope) {
  const { versionId, ownerId, representativeId } = input;
  const state = await tx.workspaceVersion.findUniqueOrThrow({
    where: { versionId, ownerId, representativeId }, select: { currentId: true },
  });
  return readExecution(tx, { ...input, snapshotId: state.currentId });
}

export async function readWorkspacePin(tx: Prisma.TransactionClient, input: VersionScope & { snapshotId: string }) {
  const { ownerId, representativeId, versionId, snapshotId } = input;
  if (!snapshotId || !ownerId || !representativeId || !versionId) throw new InvalidWorkspacePin();
  const pin = await tx.workspaceSnapshot.findFirst({
    where: { id: snapshotId, ownerId, representativeId, versionId },
    select: { id: true, content: true, basisId: true },
  });
  const doc = pin?.content;
  if (!pin || !doc || typeof doc !== "object" || Array.isArray(doc)
    || doc.versionId !== versionId || (doc.format !== "legacy" && doc.format !== 1)) {
    throw new InvalidWorkspacePin();
  }
  try { checkWorkspaceChain(doc.chain, { id: representativeId, ownerId }); }
  catch { throw new InvalidWorkspacePin(); }
  // A legacy marker is valid only on the original, immutable backfill.
  // No later snapshot may opt into the old worker path by changing its format.
  if (doc.format === "legacy") {
    const mapped = await tx.workspaceVersion.findUnique({
      where: { ownerId, representativeId, versionId, publishedId: snapshotId },
      select: { published: { select: { basis: { select: { content: true } } } } },
    });
    if (!mapped || !Array.isArray(doc.patches) || doc.patches.length ||
      JSON.stringify(mapped.published.basis.content) !== JSON.stringify(doc)) throw new InvalidWorkspacePin();
  }
  return pin;
}

// Freeze a reference to the original version, never materialize today's editable representative
// or skill installs as a historical prompt. The migration guards mapped version content.
export async function backfillWorkspaceBatch(
  db: PrismaClient,
  input: { ownerId: string; limit: number; after?: string },
) {
  if (!input.ownerId || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 500) {
    throw new Error("Expected an owner and a bounded batch");
  }
  const rows = await db.representativeVersion.findMany({
    where: {
      representative: { ownerId: input.ownerId }, workspaceVersion: null,
      ...(input.after ? { id: { gt: input.after } } : {}),
    },
    select: { id: true, representativeId: true }, orderBy: { id: "asc" }, take: input.limit,
  });
  let created = 0;
  for (const row of rows) {
    const inserted = await db.$transaction(async tx => {
      const [rep] = await tx.$queryRaw<{ id: string; ownerId: string }[]>`
        SELECT r.id, r."ownerId" FROM "Representative" r
        JOIN "RepresentativeVersion" v ON v."representativeId" = r.id
        WHERE v.id = ${row.id} AND r.id = ${row.representativeId} AND r."ownerId" = ${input.ownerId}
        FOR UPDATE OF r, v
      `;
      if (!rep) throw new Error("Workspace version ownership changed during backfill");
      if (await tx.workspaceVersion.findUnique({ where: { versionId: row.id }, select: { versionId: true } })) return false;
      const owner = { ownerId: rep.ownerId, representativeId: rep.id };
      const content = { chain: resolveWorkspaceChain(rep), format: "legacy", versionId: row.id, patches: [] };
      const basis = await tx.workspaceRevision.create({ data: { ...owner, content }, select: { id: true } });
      const version = { ...owner, versionId: row.id, basisId: basis.id };
      const pin = await tx.workspaceSnapshot.create({ data: { ...version, content }, select: { id: true } });
      await tx.workspaceVersion.create({ data: { ...version, publishedId: pin.id, currentId: pin.id } });
      return true;
    });
    if (inserted) created++;
  }
  // A concurrent insert can sort before the cursor. Re-scan gaps from the start after the last page.
  const missing = await db.representativeVersion.count({
    where: { representative: { ownerId: input.ownerId }, workspaceVersion: null },
  });
  return { created, missing, next: missing && rows.length === input.limit ? rows.at(-1)!.id : null };
}
