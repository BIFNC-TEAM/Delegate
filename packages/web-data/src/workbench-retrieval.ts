import { resolveOpenVikingEnv } from "@delegate/openviking";
import { prisma } from "./prisma";

// The local launcher may enable one explicitly confirmed release. This never
// enables the automatic publish/backfill queue or a remote database.
export const localVersionTrigger = "local_owner_version";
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
      select: {id: true, activeVersion: {select: {id: true, status: true, versionNumber: true}},
        openvikingEnabled: true, openvikingAutoRecall: true, openvikingLastSyncStatus: true,
        openvikingLastSyncJobId: true, openvikingLastSyncItemCount: true}
    });
    if (!rep?.activeVersion || rep.activeVersion.status !== "PUBLISHED") return null;
    const version = rep.activeVersion.versionNumber;
    const status = rep.openvikingLastSyncStatus;
    const busy = inProgress.includes(status ?? "");
    const indexed = status === "succeeded" && (rep.openvikingLastSyncItemCount ?? 0) > 0;
    const canSync = rep.openvikingEnabled && localVersionSyncAllowed() && !busy && !indexed;
    if (expectedVersion === undefined) return {version, busy, canSync, indexed,
      recall: rep.openvikingEnabled && rep.openvikingAutoRecall, status};
    if (!canSync || expectedVersion !== version) return null;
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
      trigger: localVersionTrigger, requestedByOwnerId: ownerId, status: "queued",
      itemCount: 0, attemptCount: 0, availableAt: new Date(), startedAt: new Date(),
    }});
    await tx.representative.update({where: {id: rep.id}, data: {openvikingLastSyncJobId: job.id}});
    return {version, busy: true, canSync: false, indexed: false, recall: false, status: "queued"};
  });
}
