import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { readAccountSessionMode, usesLegacyAccountSessionAuthority } from "./account-shadow";
import { resolveChannelAvailability } from "./channel-availability";
import { lockAndResolveExactMessageIdentityEvidence } from "./contact-memory-source-evidence";
import { prisma } from "./prisma";
import { buildWebConversationThreadId } from "./web-audience";

type Tx = Prisma.TransactionClient;
type Access = "eligible" | "disabled" | "login_required" | "forbidden";
type Scope = { runId: string; representativeId: string; conversationId: string; contactId: string;
  versionId: string; audienceIdentityId?: string };
const record = (v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};

export const v2ApprovalWaitEnabled = () => process.env.DELEGATE_V2_APPROVAL_WAIT === "true";

// Bind a waiting action to the login used at ingress. No session token or
// change of login can supply evidence retroactively for an older message.
export function v2ApprovalLoginDigest(context: unknown, linkId: string) {
  const auth = record(record(context).v2ApprovalAuth);
  return createHash("sha256").update(JSON.stringify([linkId, auth.expiresAt, auth.appSessionId ?? null])).digest("hex");
}

async function checkRun(tx: Tx, runId: string, scope?: Scope, history?: "origin" | "recipient"): Promise<Access> {
  const needsLiveLogin = Boolean(scope) && history !== "origin";
  const run = await tx.generationRun.findUnique({ where: { id: runId }, select: {
    status: true, errorCode: true, contextSnapshot: true, conversationId: true, episodeId: true, representativeVersionId: true,
    episode: { select: { conversationId: true, representativeVersionId: true, status: true, endedAt: true } },
    inputMessage: { select: { id: true, senderId: true, episodeId: true, redactedAt: true, sourceIdentityLinkId: true } },
    conversation: { select: { sourceChannel: true, channelThreadId: true, contactId: true, representativeId: true,
      audienceIdentityId: true, activeEpisodeId: true,
      channelBindings: { where: { kind: "WEB" }, take: 1, select: { representativeBinding: { select: {
        representativeId: true, kind: true, desiredState: true, status: true, healthStatus: true,
      } } } },
      representative: { select: { slug: true, ownerId: true, publicMode: true, lifecycleState: true, activeVersionId: true,
        claimStatus: true, computeEnabled: true,
        runtimePolicyOverlays: { where: { enabled: true }, select: {
          enabled: true, priority: true, startsAt: true, expiresAt: true, payload: true,
        } },
      } } } },
  } });
  if (!run) return "forbidden";
  const c = run.conversation, rep = c.representative, msg = run.inputMessage;
  const snapshot = record(run.contextSnapshot), bound = record(snapshot.v2ComputeApproval);
  if (snapshot.agentVariant !== "v2" || c.sourceChannel !== "web" || !c.contactId || msg.redactedAt ||
      !run.episodeId || msg.episodeId !== run.episodeId || run.episode?.conversationId !== run.conversationId ||
      run.episode.representativeVersionId !== run.representativeVersionId) return "forbidden";
  // Pausing new reception and transferring a conversation to a human do
  // not revoke the channel on an existing technical task. All other live
  // publication, channel and overlay checks apply, including at delivery.
  const binding = c.channelBindings[0]?.representativeBinding;
  if (!binding || binding.kind !== "WEB" || binding.representativeId !== c.representativeId ||
      !resolveChannelAvailability({
        channel: "web", activeVersionId: rep.activeVersionId, publicMode: rep.publicMode,
        lifecycleState: rep.lifecycleState === "PAUSED" && bound.protocol === "v2_web_action" ? "PUBLISHED" : rep.lifecycleState,
        binding: { legacyStatus: binding.status, desiredState: binding.desiredState, healthStatus: binding.healthStatus },
        overlays: rep.runtimePolicyOverlays.map(row => ({ ...row, payload: record(row.payload) })),
      }).available) return "forbidden";
  if (scope && (scope.representativeId !== c.representativeId || scope.conversationId !== run.conversationId ||
      scope.contactId !== c.contactId || scope.versionId !== run.representativeVersionId ||
      (scope.audienceIdentityId && scope.audienceIdentityId !== c.audienceIdentityId) ||
      !c.representativeId.startsWith("onboarding-") || !/^\d{7}$/.test(rep.slug) || rep.claimStatus !== "CLAIMED" ||
      !rep.computeEnabled || rep.activeVersionId !== run.representativeVersionId ||
      // A compute disable invalidates pending operations in the same transaction.
      // The workspace-wide revision also changes for unrelated download permissions.
      !(history === "origin" ? run.status === "COMPLETED"
        : history === "recipient" ? ["PROCESSING", "WAITING_APPROVAL", "COMPLETED"].includes(run.status)
        : ["PROCESSING", "WAITING_APPROVAL"].includes(run.status)) ||
      ["v2_stop_requested", "v2_episode_closed", "v2_delivery_revoked"].includes(run.errorCode ?? "") ||
      run.episodeId !== c.activeEpisodeId || run.episode.endedAt || ["RESOLVED", "ARCHIVED", "FAILED"].includes(run.episode.status)))
    return "forbidden";
  const auth = record(snapshot.v2ApprovalAuth);
  if (!msg.sourceIdentityLinkId || !c.audienceIdentityId || !msg.senderId?.trim() ||
      c.channelThreadId !== buildWebConversationThreadId(msg.senderId) ||
      !Number.isSafeInteger(auth.expiresAt) || (needsLiveLogin && Number(auth.expiresAt) <= Date.now() / 1000)) return "login_required";
  if (history === "origin" && snapshot.v2ComputeApproval) return "forbidden";
  if (!scope || snapshot.v2ComputeApproval) {
    if (bound.protocol !== "v2_web_action" || bound.runId !== runId || bound.conversationId !== run.conversationId ||
        bound.ownerId !== rep.ownerId || bound.representativeId !== c.representativeId || bound.contactId !== c.contactId || bound.messageId !== msg.id ||
        bound.versionId !== run.representativeVersionId || bound.audienceIdentityId !== c.audienceIdentityId ||
        bound.episodeId !== run.episodeId || bound.loginDigest !== v2ApprovalLoginDigest(snapshot, msg.sourceIdentityLinkId)) return "forbidden";
  }
  const evidence = await lockAndResolveExactMessageIdentityEvidence(tx, {
    representativeId: c.representativeId, contactId: c.contactId, conversationId: run.conversationId,
    messageId: msg.id, sourceChannel: "WEB",
  });
  if (!evidence || evidence.canonicalAudienceIdentityId !== c.audienceIdentityId ||
      evidence.identityLinkId !== msg.sourceIdentityLinkId) return "login_required";
  if (auth.appSessionId === undefined) {
    if (needsLiveLogin && !usesLegacyAccountSessionAuthority(readAccountSessionMode())) return "login_required";
    const account = await tx.account.findFirst({ where: { audienceIdentity: { id: c.audienceIdentityId } },
      select: { status: true } });
    return !account || account.status === "ACTIVE" ? "eligible" : "forbidden";
  }
  if (typeof auth.appSessionId !== "string" || !auth.appSessionId) return "login_required";
  // Hold all live session authority through the dispatch transaction. A normal
  // expiry after dispatch doesn't erase an authorized result from its thread.
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT s.id FROM "AppSession" s
      JOIN "AuthIdentity" i ON i.id = s."authIdentityId" AND i."accountId" = s."accountId"
      JOIN "Account" a ON a.id = s."accountId"
      JOIN "AudienceIdentity" v ON v."accountId" = a.id
    WHERE s.id = ${auth.appSessionId} AND s.application = 'PUBLIC_REPRESENTATIVES'
      AND s."publicAudienceId" = ${msg.senderId} AND s."revokedAt" IS NULL
      AND (${!needsLiveLogin} OR (s."idleExpiresAt" > clock_timestamp() AND s."absoluteExpiresAt" > clock_timestamp()))
      AND i.provider = 'LOGTO' AND i.status = 'ACTIVE' AND i.issuer = ${evidence.issuer} AND i.subject = ${evidence.providerSubject}
      AND a.status = 'ACTIVE' AND v.id = ${c.audienceIdentityId} AND v.status = 'REGISTERED' AND v."mergedIntoId" IS NULL
    FOR SHARE OF s, i, a, v`;
  return rows.length === 1 ? "eligible" : "login_required";
}

export async function v2ApprovalAccess(scope: Scope, tx?: Tx): Promise<Access> {
  if (!v2ApprovalWaitEnabled()) return "disabled";
  return tx ? checkRun(tx, scope.runId, scope) : prisma.$transaction(client => checkRun(client, scope.runId, scope));
}

// Neither validation opens an approval wait. The original authenticated
// session may expire naturally, but an explicit revocation always applies.
export async function validDirectHistoryIdentity(tx: Tx, recipient: Scope, originRunId: string) {
  if (!recipient.audienceIdentityId || recipient.runId === originRunId) return false;
  return await checkRun(tx, originRunId, { ...recipient, runId: originRunId }, "origin") === "eligible"
    && await checkRun(tx, recipient.runId, recipient, "recipient") === "eligible";
}

export async function validV2DeliveryIdentity(tx: Tx, runId: string) {
  return await checkRun(tx, runId) === "eligible";
}
