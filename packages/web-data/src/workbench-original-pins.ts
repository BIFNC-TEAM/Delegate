import type { Prisma } from "@prisma/client";
import { z } from "zod";

type Source = { sourceObjectBucket: string | null; sourceObjectKey: string | null; sourceObjectChecksum: string | null };
export function originalChecksum(source: Source) {
  return source.sourceObjectBucket && source.sourceObjectKey && source.sourceObjectChecksum
    && /^[a-f0-9]{64}$/.test(source.sourceObjectChecksum) ? source.sourceObjectChecksum : null;
}

export const originalPin = z.object({
  assetId: z.string().min(1),
  processingVersion: z.number().int().nonnegative(),
  checksum: z.string().min(1),
  sourceObjectChecksum: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type OriginalPin = z.infer<typeof originalPin>;
export const originalSnapshot = z.object({
  knowledgeAssets: z.array(originalPin),
  knowledgeSettings: z.object({ files: z.array(z.object({ id: z.string(), allowDownload: z.boolean() })) }),
});
export const grantSelect = { ownerId: true, assetId: true, processingVersion: true, checksum: true, sourceObjectChecksum: true } as const;
type Grant = Prisma.WorkbenchDownloadGrantGetPayload<{ select: typeof grantSelect }>;

export function matchesGrant(pin: OriginalPin, grant: Grant | undefined, ownerId: string) {
  return !!grant && grant.ownerId === ownerId && pin.assetId === grant.assetId &&
    pin.processingVersion === grant.processingVersion && pin.checksum === grant.checksum &&
    pin.sourceObjectChecksum === grant.sourceObjectChecksum;
}

// The snapshot records the release decision. Only a live grant permits a read.
// On restore we additionally intersect with existing consent under the lock.
export async function switchOriginalGrants(tx: Prisma.TransactionClient,
  input: { representativeId: string; ownerId: string; versionId: string; snapshot: unknown; restoringFrom?: string }) {
  const { representativeId, ownerId, versionId, restoringFrom } = input;
  const prior = restoringFrom ? await tx.workbenchDownloadGrant.findMany({
    where: { representativeId, ownerId, versionId: restoringFrom }, select: grantSelect,
  }) : null;
  const snapshot = originalSnapshot.parse(input.snapshot);
  const allowed = new Set(snapshot.knowledgeSettings.files.filter(f => f.allowDownload).map(f => f.id));
  const grants = snapshot.knowledgeAssets.flatMap(pin => {
    if (!pin.sourceObjectChecksum || !allowed.has(pin.assetId) ||
        (prior && !prior.some(g => matchesGrant(pin, g, ownerId)))) return [];
    return [{ ...pin, sourceObjectChecksum: pin.sourceObjectChecksum, ownerId, representativeId, versionId }];
  });
  await tx.workbenchDownloadGrant.deleteMany({ where: { representativeId } });
  if (grants.length) await tx.workbenchDownloadGrant.createMany({ data: grants });
}
