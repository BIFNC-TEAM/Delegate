import { InvalidWorkspacePin, readExecution } from "./workspace/history";
import { generationRequests } from "./workspace/generation";
import type { FileTask, FileTaskSource, Prisma } from "@prisma/client";
import { AGENT_WALLET_SERVICE_CREDIT_PRODUCT_CODE } from "./service-entitlements";
import {
  resolvePublicRepresentativeAvailability,
  getRepresentativeRuntimeAuthoritySnapshot,
} from "./representative-setup";

export type Tx = Prisma.TransactionClient;
export type FileActor = {
  representativeId: string;
  identityId: string;
  linkId: string;
  thread: string;
  revalidate?: () => Promise<void>;
};
export class FileTaskError extends Error {
  constructor(readonly code: "not_found" | "blocked" | "conflict" | "invalid_answer" | "credit_required") {
    super(code);
  }
}
export function fail(code: FileTaskError["code"]): never {
  throw new FileTaskError(code);
}

export async function clock(tx: Tx) {
  const [row] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  return row!.now;
}

export async function lockScope(tx: Tx, actor: FileActor, conversationId: string) {
  // Same lock as ordinary ingress. Lock the publication pointer before reading
  // it, and the conversation before tasks (also the order in the trigger).
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${conversationId}))`;
  await tx.$executeRaw`SELECT id FROM "Representative" WHERE id=${actor.representativeId} FOR SHARE`;
  await tx.$executeRaw`SELECT id FROM "Conversation" WHERE id=${conversationId} FOR UPDATE`;
  await tx.$executeRaw`SELECT id FROM "AudienceIdentity" WHERE id=${actor.identityId} FOR SHARE`;
  await tx.$executeRaw`SELECT id FROM "Account" WHERE id=(SELECT "accountId" FROM "AudienceIdentity" WHERE id=${actor.identityId}) FOR SHARE`;
  await tx.$executeRaw`SELECT id FROM "IdentityLink" WHERE id=${actor.linkId} FOR SHARE`;
  await tx.$executeRaw`SELECT id FROM "RepresentativeChannelBinding" WHERE "representativeId"=${actor.representativeId} AND kind='WEB' FOR SHARE`;
  const identity = await tx.audienceIdentity.findUnique({
    where: { id: actor.identityId },
    select: { status: true, mergedIntoId: true, accountId: true, account: { select: { status: true } } },
  });
  const link = await tx.identityLink.findFirst({
    where: {
      id: actor.linkId,
      provider: "LOGTO",
      audienceIdentityId: actor.identityId,
      revokedAt: null,
      verifiedAt: { not: null },
      assuranceLevel: { in: ["PLATFORM_VERIFIED", "STEP_UP_VERIFIED"] },
    },
  });
  if (
    !identity ||
    identity.status !== "REGISTERED" ||
    identity.mergedIntoId ||
    (identity.account && identity.account.status !== "ACTIVE") ||
    !link
  )
    fail("not_found");
  if (identity.accountId) {
    // The task pins accountId and linkId. Resolve only that Logto subject,
    // including the issuer proof used by legacy links during shadow migration.
    // A logout revokes AppSession, while suspension revokes login authority.
    const evidence = link.metadata;
    const legacyIssuer = evidence && typeof evidence === "object" && !Array.isArray(evidence)
      ? evidence.issuer : null;
    const issuer = link.issuer === "delegate" && typeof legacyIssuer === "string"
      ? legacyIssuer : link.issuer;
    const [login] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status::text AS status FROM "AuthIdentity"
      WHERE "accountId" = ${identity.accountId} AND provider = 'LOGTO'
        AND issuer = ${issuer} AND subject = ${link.providerSubject}
      FOR SHARE
    `;
    if (login?.status !== "ACTIVE") fail("not_found");
  }
  const conv = await tx.conversation.findFirst({
    where: {
      id: conversationId,
      representativeId: actor.representativeId,
      sourceChannel: "web",
      audienceIdentityId: actor.identityId,
      contact: { audienceIdentityId: actor.identityId, representativeId: actor.representativeId },
    },
    include: {
      assignments: { where: { status: "ACTIVE" }, take: 1 },
      episodes: { orderBy: { sequence: "desc" }, take: 1 },
      representative: {
        include: {
          activeVersion: { select: { status: true, representativeId: true, workspaceVersion: { select: { versionId: true } } } },
          channelBindings: { where: { kind: "WEB" } },
          runtimePolicyOverlays: { where: { enabled: true } },
        },
      },
    },
  });
  if (!conv) fail("not_found");
  const rep = conv.representative;
  const versionId = rep.activeVersionId;
  if (
    !versionId ||
    rep.activeVersion?.representativeId !== rep.id ||
    rep.activeVersion.status !== "PUBLISHED" ||
    resolvePublicRepresentativeAvailability({
      ...rep,
      webChannelStatuses: rep.channelBindings.map((b) => b.status),
      webChannelBindings: rep.channelBindings,
      overlays: rep.runtimePolicyOverlays.map((o) => ({
        ...o,
        payload: (o.payload ?? {}) as Record<string, unknown>,
      })),
    }) !== "available"
  )
    fail("not_found");
  const latest = conv.episodes[0];
  const human =
    !!conv.assignments.length ||
    [conv.state, latest?.status].some((s) => s === "NEEDS_HUMAN" || s === "HUMAN_ACTIVE");
  await actor.revalidate?.();
  return { actor, conv, rep, versionId, latest, human, accountId: identity.accountId };
}
export type Scope = Awaited<ReturnType<typeof lockScope>>;

export async function authorizeSource(tx: Tx, s: Scope, task: FileTask) {
  if (
    task.ownerId !== s.rep.ownerId ||
    task.identityId !== s.actor.identityId ||
    task.linkId !== s.actor.linkId ||
    task.accountId !== s.accountId ||
    task.representativeId !== s.rep.id ||
    task.conversationId !== s.conv.id
  )
    fail("not_found");
  await tx.$executeRaw`SELECT id FROM "FileTaskSource" WHERE id=${task.sourceId} FOR SHARE`;
  const source = await tx.fileTaskSource.findFirst({
    where: {
      id: task.sourceId,
      conversationId: s.conv.id,
      identityId: task.identityId,
      representativeId: s.rep.id,
      revokedAt: null,
    },
  });
  if (
    !source ||
    source.episodeId !== task.episodeId ||
    source.expiresAt <= (await clock(tx)) ||
    !(await tx.conversationEpisode.findFirst({ where: { id: task.episodeId, conversationId: s.conv.id } }))
  )
    fail("not_found");
  if (task.workspaceSnapshotId !== null) {
    try {
      await readExecution(tx, { ownerId: task.ownerId, representativeId: task.representativeId,
        versionId: task.versionId, snapshotId: task.workspaceSnapshotId });
    } catch (error) {
      if (error instanceof InvalidWorkspacePin) fail("blocked");
      throw error;
    }
  }
  return source;
}

// This is the preparation gate, not permission to execute. The current
// handoff in finishFileStep has no compute adapter and ends in unavailable.
export async function getFileUploadAvailability(slug: string, versionId?: string, tx?: Tx) {
  const authority = await getRepresentativeRuntimeAuthoritySnapshot(slug, versionId, tx);
  if (!authority) return "unavailable" as const;
  const { enabled, capabilityModes } = authority.compute;
  if (!enabled || capabilityModes.read !== "allow" || capabilityModes.exec !== "allow" ||
    capabilityModes.write !== "allow") return "disabled" as const;
  return "preparation_only" as const;
}

export async function canPrepare(tx: Tx, s: Scope, versionId = s.versionId) {
  for (const id of new Set([versionId, s.versionId])) {
    if (await getFileUploadAvailability(s.rep.slug, id, tx) !== "preparation_only") return false;
  }
  return true;
}

export async function hasCredit(tx: Tx, { conv, rep, actor }: Scope) {
  if (rep.accessMode === "FREE") return true;
  if (rep.accessMode === "TRIAL_THEN_CREDITS" && conv.freeRepliesUsed < rep.freeReplyLimit) {
    const retry = await tx.outboxEvent.findMany({
      where: {
        conversationId: conv.id,
        eventType: generationRequests,
        status: "FAILED",
        attemptCount: { lt: 5 },
      },
      select: { aggregateId: true },
    });
    const pending = await tx.generationRun.count({
      where: {
        conversationId: conv.id,
        OR: [
          { status: { in: ["QUEUED", "PROCESSING", "WAITING_APPROVAL"] } },
          { status: "FAILED", id: { in: retry.map((e) => e.aggregateId) } },
        ],
        runtimePolicySnapshot: { path: ["billingMode"], equals: "free" },
      },
    });
    if (conv.freeRepliesUsed + pending < rep.freeReplyLimit) return true;
  }
  return !!(await tx.serviceEntitlementAccount.findFirst({
    where: {
      audienceIdentityId: actor.identityId,
      representativeId: rep.id,
      productCode: AGENT_WALLET_SERVICE_CREDIT_PRODUCT_CODE,
      status: "ACTIVE",
      remainingUnits: { gt: 0 },
      OR: [{ expiresAt: null }, { expiresAt: { gt: await clock(tx) } }],
    },
  }));
}

export function current(s: Scope, task: FileTask) {
  return s.conv.channelThreadId === s.actor.thread && s.latest?.id === task.episodeId;
}
export function deadline(task: FileTask) {
  return task.stepDeadline ?? task.waitUntil;
}
export function effectiveStatus(task: FileTask, s: Scope, now: Date) {
  if (["cancelled", "restarted", "unavailable", "blocked", "expired"].includes(task.status))
    return task.status;
  const until = deadline(task);
  if (until && now >= until) return "expired";
  // Only an actual pause persisted by an older release requires recovery.
  if (task.status === "paused") return "paused";
  if (
    ["waiting_user", "uploaded", "credit_required"].includes(task.status) &&
    task.publicationSequence !== s.rep.publicationSequence
  )
    return "version_changed";
  return task.status;
}

export type BoundSource = FileTaskSource;
