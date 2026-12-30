import { buildRepresentativeVersionResourceRootUri, resolveOpenVikingEnv } from "@delegate/openviking";
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { hasOwnerOrganizationPermission, ownerPermissionSelect } from "./owner-access";
import { lockManagedWorkspace } from "./workspace/scope";

// The local launcher may enable one explicitly confirmed release. This never
// enables the automatic publish/backfill queue or a remote database.
export const localVersionTrigger = "local_owner_version";
// Separate explicit release consent from the legacy publish/backfill triggers.
// A local exception must never authorize a job in a different environment.
export const ownerVersionTrigger = "owner_published_version";

// A release owns its own projection IDs. A newer consent may narrow an older
// conversation's ceiling, never lend that conversation its sources or bytes.
export async function workbenchRetrievalScope(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  representativeId: string,
  versionId: string,
  lock = false,
) {
  const triggers = localVersionSyncAllowed() ? [ownerVersionTrigger, localVersionTrigger] : [ownerVersionTrigger];
  const rows = await db.$queryRaw<Array<{
    slug: string; activeVersionId: string; resourceKey: string | null;
    originalUri: string | null; activeUri: string | null;
  }>>(Prisma.sql`
    SELECT rep.slug, rep."activeVersionId", item."resourceKey",
           item."originalUri", item."activeUri"
    FROM "Representative" rep
    JOIN "RepresentativeVersion" original ON original.id = ${versionId}
      AND original."representativeId" = rep.id AND original.status = 'PUBLISHED'
    JOIN "RepresentativeVersion" active ON active.id = rep."activeVersionId"
      AND active."representativeId" = rep.id AND active.status = 'PUBLISHED'
    JOIN "RepresentativeContextSync" job ON job.id = rep."openvikingLastSyncJobId"
      AND job."representativeId" = rep.id AND job."requestedVersionId" = active.id
    JOIN "RepresentativeContextSync" prior ON prior.id = (
      SELECT j.id FROM "RepresentativeContextSync" j
      WHERE j."representativeId" = rep.id AND j."requestedVersionId" = original.id
      ORDER BY j."createdAt" DESC, j.id DESC LIMIT 1
    )
    LEFT JOIN LATERAL (
      SELECT pin."resourceKey", p."remoteUri" AS "originalUri", q."remoteUri" AS "activeUri"
      FROM "RepresentativeVersionResource" pin
      JOIN "RepresentativeVersionResource" live ON live."publishedVersionId" = active.id
        AND live."representativeId" = rep.id AND live."resourceKey" = pin."resourceKey"
        AND live."knowledgeAssetId" IS NOT DISTINCT FROM pin."knowledgeAssetId"
        AND live."sourceKind" = pin."sourceKind" AND live."contentHash" = pin."contentHash"
        AND (active.id = original.id OR live."safeText" = pin."safeText")
      JOIN "PublicKnowledgeProjectionItem" p ON p."publishedVersionId" = original.id
        AND p."representativeId" = rep.id AND p."resourceKey" = pin."resourceKey"
        AND p."knowledgeAssetId" IS NOT DISTINCT FROM pin."knowledgeAssetId"
        AND p."sourceKind" = pin."sourceKind" AND p."contentHash" = pin."contentHash" AND p.provider = 'openviking'
      JOIN "PublicKnowledgeProjectionItem" q ON q."publishedVersionId" = active.id
        AND q."representativeId" = rep.id AND q."resourceKey" = live."resourceKey"
        AND q."knowledgeAssetId" IS NOT DISTINCT FROM live."knowledgeAssetId"
        AND q."sourceKind" = live."sourceKind" AND q."contentHash" = live."contentHash" AND q.provider = 'openviking'
      WHERE pin."publishedVersionId" = original.id AND pin."representativeId" = rep.id
        AND pin."resourceKey" = ANY(prior."verifiedResourceKeys")
        AND pin."resourceKey" = ANY(job."verifiedResourceKeys")
        AND NOT (pin."resourceKey" = ANY(prior."failedResourceKeys" || job."failedResourceKeys"))
        AND NOT EXISTS (SELECT 1 FROM "PublicKnowledgeRevocation" revoked
          WHERE revoked."publishedVersionId" IN (original.id, active.id) AND revoked."resourceKey" = pin."resourceKey")
    ) item ON true
    WHERE rep.id = ${representativeId} AND rep."lifecycleState" = 'PUBLISHED'
      AND rep."openvikingEnabled" AND rep."openvikingAutoRecall"
      AND (rep."openvikingLastSyncStatus" = job.status
        OR (rep."openvikingLastSyncStatus" = 'pending' AND job.status = 'retry_wait'))
      AND job.id = (SELECT j.id FROM "RepresentativeContextSync" j
        WHERE j."representativeId" = rep.id AND j."requestedVersionId" = active.id
        ORDER BY j."createdAt" DESC, j.id DESC LIMIT 1)
      AND ${Prisma.join(["job","prior"].map(alias => {
        const j = Prisma.raw(alias);
        return Prisma.sql`${j}."requestedByOwnerId" = rep."ownerId"
          AND ${j}.trigger IN (${Prisma.join(triggers)})
          AND NOT ${j}."globalFailure"
          AND (${j}.status IN ('queued','running','succeeded')
            OR (${j}.status IN ('failed','retry_wait') AND cardinality(${j}."failedResourceKeys") > 0))`;
      }), " AND ")}
      ${lock ? Prisma.sql`FOR SHARE OF rep, job, prior NOWAIT` : Prisma.empty}
  `);
  if (!rows.length) return null;
  const { slug, activeVersionId } = rows[0]!;
  const originalRoot = buildRepresentativeVersionResourceRootUri(slug, versionId);
  const activeRoot = buildRepresentativeVersionResourceRootUri(slug, activeVersionId);
  return new Set(rows.flatMap(({ resourceKey, originalUri, activeUri }) =>
    resourceKey && originalUri === originalRoot + resourceKey && activeUri === activeRoot + resourceKey
      ? [resourceKey] : []));
}

export async function currentWorkbenchRetrieval(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  representativeId: string,
  versionId: string,
  lock = false,
) {
  const scope = await workbenchRetrievalScope(db, representativeId, versionId, lock);
  return !!scope && scope.size > 0;
}

export function publishedVersionSyncAllowed() {
  try {
    const ov = resolveOpenVikingEnv();
    return ov.enabled && ov.resourceSyncEnabled && ov.hasModelCredentials;
  } catch { return false; }
}

export function localVersionSyncAllowed() {
  if (process.env.NODE_ENV !== "development" || process.env.LOCAL_WORKBENCH_VERSION_SYNC !== "1") return false;
  try {
    const db = new URL(process.env.DATABASE_URL || "");
    const ov = resolveOpenVikingEnv();
    if (!["localhost","127.0.0.1"].includes(db.hostname) || !ov.enabled || !ov.hasModelCredentials) return false;
    return (db.pathname === "/delegate_local" && ov.baseUrl === "http://127.0.0.1:21933") ||
      (db.pathname === "/delegate_post_test" && ov.baseUrl === "http://127.0.0.1:22933");
  } catch { return false; }
}

const inProgress = ["queued", "running", "pending", "retry_wait"];
export async function workbenchRetrieval(slug: string, ownerId: string, expectedVersion?: number) {
  return prisma.$transaction(async tx => {
    const rep = await tx.representative.findFirst({
      where: {slug, ownerId, id: {startsWith: "onboarding-"}, lifecycleState: "PUBLISHED"},
      select: {id: true, owner: { select: ownerPermissionSelect }, activeVersion: {select: {id: true, status: true, versionNumber: true}},
        openvikingEnabled: true, openvikingAutoRecall: true, openvikingLastSyncStatus: true,
        openvikingLastSyncJobId: true, openvikingLastSyncItemCount: true}
    });
    if (!rep?.activeVersion || rep.activeVersion.status !== "PUBLISHED") return null;
    const version = rep.activeVersion.versionNumber;
    const status = rep.openvikingLastSyncStatus;
    const busy = inProgress.includes(status ?? "");
    // A legacy generic sync may have reported success. Don't advertise that
    // as a usable release, or lock the owner out of explicitly authorizing it.
    const indexed = status === "succeeded" && (rep.openvikingLastSyncItemCount ?? 0) > 0 &&
      !!rep.openvikingLastSyncJobId && !!await tx.representativeContextSync.findFirst({
        where: {
          id: rep.openvikingLastSyncJobId, representativeId: rep.id,
          requestedVersionId: rep.activeVersion.id, requestedByOwnerId: ownerId,
          trigger: { in: [localVersionTrigger, ownerVersionTrigger] }, status: "succeeded",
        },
        select: { id: true },
      });
    const trigger = publishedVersionSyncAllowed() ? ownerVersionTrigger
      : localVersionSyncAllowed() ? localVersionTrigger : null;
    const canSync = rep.openvikingEnabled && !!trigger && !busy && !indexed;
    if (expectedVersion === undefined) return {version, busy, indexed,
      canSync: canSync && hasOwnerOrganizationPermission(rep.owner, "canManagePolicies"),
      recall: rep.openvikingEnabled && rep.openvikingAutoRecall, status};
    if (!canSync || !trigger || expectedVersion !== version) return null;
    // The route can authorize the caller before a concurrent revocation.
    // Hold the same representative and organization grant locks as publication
    // until the job, requester and release reference have committed together.
    await lockManagedWorkspace(tx, ownerId, rep.id);
    // Lock this release before issuing a job. Concurrent submissions and
    // publications must still match both the version and the previous job.
    const lock = await tx.representative.updateMany({
      where: {id: rep.id, ownerId, lifecycleState: "PUBLISHED", activeVersionId: rep.activeVersion.id,
        openvikingEnabled: true, openvikingLastSyncJobId: rep.openvikingLastSyncJobId,
        openvikingLastSyncStatus: status},
      data: {openvikingAutoRecall: true, openvikingLastSyncStatus: "queued", openvikingLastSyncError: null}
    });
    if (!lock.count) return null;
    const job = await tx.representativeContextSync.create({data: {
      representativeId: rep.id, requestedVersionId: rep.activeVersion.id,
      trigger, requestedByOwnerId: ownerId, status: "queued",
      itemCount: 0, attemptCount: 0, availableAt: new Date(), startedAt: new Date(),
    }});
    await tx.representative.update({where: {id: rep.id}, data: {openvikingLastSyncJobId: job.id}});
    return {version, busy: true, canSync: false, indexed: false, recall: true, status: "queued"};
  });
}
