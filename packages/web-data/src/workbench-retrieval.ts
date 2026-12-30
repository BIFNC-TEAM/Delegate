import { resolveOpenVikingEnv } from "@delegate/openviking";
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

// Used at recall, model admission and delivery. Check the exact latest job,
// not just an earlier success for this version. A NOWAIT lock at admission
// makes admission retry on conflict rather than mix two version states.
export async function currentWorkbenchRetrieval(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  representativeId: string,
  versionId: string,
  lock = false,
) {
  const rows = await db.$queryRaw<Array<{ id:string }>>(Prisma.sql`
    SELECT rep."id"
      FROM "Representative" rep
      JOIN "RepresentativeContextSync" job ON job."id" = rep."openvikingLastSyncJobId"
     WHERE rep."id" = ${representativeId} AND rep."activeVersionId" = ${versionId}
       AND rep."lifecycleState" = 'PUBLISHED'
       AND rep."openvikingEnabled" AND rep."openvikingAutoRecall"
       AND rep."openvikingLastSyncStatus" = 'succeeded'
       AND job."representativeId" = rep."id" AND job."requestedByOwnerId" = rep."ownerId"
       AND job."requestedVersionId" = rep."activeVersionId" AND job."status" = 'succeeded'
       AND job."trigger" IN (${localVersionTrigger}, ${ownerVersionTrigger})
       ${lock ? Prisma.sql`FOR SHARE OF rep NOWAIT` : Prisma.empty}
  `);
  return rows.length === 1;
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
      data: {openvikingLastSyncStatus: "queued", openvikingLastSyncError: null}
    });
    if (!lock.count) return null;
    const job = await tx.representativeContextSync.create({data: {
      representativeId: rep.id, requestedVersionId: rep.activeVersion.id,
      trigger, requestedByOwnerId: ownerId, status: "queued",
      itemCount: 0, attemptCount: 0, availableAt: new Date(), startedAt: new Date(),
    }});
    await tx.representative.update({where: {id: rep.id}, data: {openvikingLastSyncJobId: job.id}});
    return {version, busy: true, canSync: false, indexed: false, recall: false, status: "queued"};
  });
}
