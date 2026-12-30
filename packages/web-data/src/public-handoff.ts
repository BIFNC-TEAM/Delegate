import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { ChannelUnavailableError, resolveChannelAvailability } from "./channel-availability";
import { resolveAndLockIngressIdentityProvenance } from "./contact-memory-source-evidence";
import {
  acceptInboundConversationMessage, PublicAudienceHandoffControlError, runConversationWriteTransaction,
} from "./conversation-platform";
import { createOrReuseHandoffRequestInTransaction } from "./handoff-entitlements";
import { publishedServiceBoundariesSchema, resolveServiceBoundaryAction } from "./service-request-contract";
import { isRegisteredServiceVisitor } from "./service-visitor-auth";
import { schedulePublishedWebHandoffReview } from "./service-request-preparations";
import {
  buildWebConversationThreadId, resolveWebAudienceContact, resolveWebAudienceConversation, type WebAudienceClient,
} from "./web-audience";

type Input = {
  representativeSlug: string;
  audienceId: string;
  audienceIdentityId: string;
  sourceIdentityLinkId: string;
  requestId: string;
};
type Receipt = { status: "waiting_human" | "human_active"; handoffId?: string; replayed: boolean };
const denied = () => new PublicAudienceHandoffControlError("audience_mismatch", "Sign in again before requesting human service.", 403);
const unavailable = (paused = false) => new PublicAudienceHandoffControlError(
  "representative_unavailable", "Representative is not publicly available.", paused ? 423 : 404,
);
const closed = () => new PublicAudienceHandoffControlError("handoff_request_closed", "This handoff request has already ended.");
const disabled = () => new PublicAudienceHandoffControlError("handoff_disabled", "Human service is not available here.");
const publishedRules = z.object({
  knowledge: z.object({ serviceBoundaries: publishedServiceBoundariesSchema.optional() }).optional(),
});

// The host supplies only verified principal coordinates and a retry key. Never
// route arbitrary visitor text through the non-generating admission path.
export async function requestPublicAudienceHandoff(input: Input): Promise<Receipt> {
  if (!z.string().uuid().safeParse(input.requestId).success) {
    throw new PublicAudienceHandoffControlError("invalid_request", "A request identifier is required.", 400);
  }
  const { representativeSlug, audienceId, audienceIdentityId, sourceIdentityLinkId } = input;
  if (!audienceId || !audienceIdentityId || !sourceIdentityLinkId) throw denied();
  return runConversationWriteTransaction(async tx => {
    const rep = await tx.representative.findUnique({
      where: { slug: representativeSlug },
      select: { id: true, ownerId: true, lifecycleState: true, publicMode: true, activeVersionId: true, humanInLoop: true,
        activeVersion: { select: { snapshot: true } },
        channelBindings: { where: { kind: "WEB" }, select: { status: true, desiredState: true, healthStatus: true } },
        runtimePolicyOverlays: { where: { enabled: true }, select: {
          enabled: true, priority: true, startsAt: true, expiresAt: true, payload: true,
        } },
      },
    });
    if (!rep) throw unavailable();
    const binding = rep.channelBindings[0];
    const availability = resolveChannelAvailability({
      channel: "web", lifecycleState: rep.lifecycleState, publicMode: rep.publicMode, activeVersionId: rep.activeVersionId,
      binding: binding ? { ...binding, legacyStatus: binding.status } : null,
      overlays: rep.runtimePolicyOverlays.map(row => ({ ...row, payload: row.payload && typeof row.payload === "object"
        && !Array.isArray(row.payload) ? row.payload : {} })),
    });
    if (!availability.available) throw unavailable(availability.code === "representative_paused");
    const policy = publishedRules.safeParse(rep.activeVersion?.snapshot);
    const allowNewService = rep.humanInLoop && policy.success && (!policy.data.knowledge?.serviceBoundaries ||
      resolveServiceBoundaryAction(policy.data.knowledge.serviceBoundaries, ["human"]) !== "decline");
    if (!await isRegisteredServiceVisitor(tx, audienceIdentityId)) throw denied();

    const client = tx as unknown as WebAudienceClient;
    const representativeId = rep.id;
    const contact = await resolveWebAudienceContact({ representativeId, representativeSlug, audienceId }, client);
    if (contact.audienceIdentityId !== audienceIdentityId) throw denied();
    const contactId = contact.id;
    const scope = { representativeId, contactId, audienceIdentityId, sourceChannel: "web", channelThreadId: buildWebConversationThreadId(audienceId) };
    const reference = await tx.conversation.findFirst({ where: scope, select: { id: true } });
    // Persist the channel binding on initial contact, and on an imported conversation without one.
    const conversationId = reference?.id ?? (await resolveWebAudienceConversation({ representativeId, contactId, audienceId }, client)).id;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${conversationId}))`;
    const conversation = await tx.conversation.findFirst({ where: { ...scope, id: conversationId }, select: {
      id: true, state: true, activeEpisodeId: true, channelBindings: { where: { kind: "WEB" }, take: 1, select: { id: true } },
    } });
    if (!conversation || !await resolveAndLockIngressIdentityProvenance(tx, {
      sourceChannel: "WEB", audienceIdentityId, senderId: audienceId, connectionId: null, webIdentityLinkId: sourceIdentityLinkId,
    })) throw denied();
    if (!conversation.channelBindings.length) {
      const bound = await resolveWebAudienceConversation({ representativeId, contactId, audienceId }, client);
      if (bound.id !== conversationId) throw denied();
    }

    // An active grant lock prevents concurrent reservations. An immutable
    // receipt also prevents an old network retry from opening a new request
    // after cancellation, rejection, handback or a later conversation.
    const digest = createHash("sha256").update(JSON.stringify([representativeId, audienceIdentityId, input.requestId.toLowerCase()])).digest("hex");
    const key = { ownerId: rep.ownerId, idempotencyKey: "web-handoff:" + digest };
    const prior = await tx.eventAudit.findUnique({ where: { ownerId_idempotencyKey: key }, select: { conversationId: true, payload: true } });
    const active = await tx.handoffRequest.findFirst({ where: {
      representativeId, audienceIdentityId, status: { in: ["OPEN", "REVIEWING", "ACCEPTED"] },
    }, select: { id: true, conversationId: true, episodeId: true, handoffEntitlementGrantId: true } });
    if (prior) {
      const saved = z.object({ handoffId: z.string().nullable() }).safeParse(prior.payload);
      if (prior.conversationId !== conversationId || !saved.success || saved.data.handoffId !== (active?.id ?? null)
        || (!active && conversation.state !== "HUMAN_ACTIVE")) throw closed();
    }
    if (active && (active.conversationId !== conversationId || active.episodeId !== conversation.activeEpisodeId)) {
      throw new PublicAudienceHandoffControlError("active_request_exists", "A handoff is active in another conversation.");
    }
    const human = conversation.state === "HUMAN_ACTIVE";
    if (active && !human && !allowNewService && !active.handoffEntitlementGrantId) throw disabled();
    let handoffId = active?.id;
    if (!active && !human) {
      const received = await acceptInboundConversationMessage({
        representativeSlug, conversationId, text: "申请人工接待", channel: "web", senderId: audienceId, sourceIdentityLinkId,
        queueGeneration: false, controlAction: "request_handoff", clientMessageId: "web-handoff:" + randomUUID(),
      }, tx);
      const episodeId = received.message.episodeId;
      if (!episodeId) throw unavailable();
      const result = await createOrReuseHandoffRequestInTransaction({
        representativeId, contactId, conversationId, episodeId, reason: "web_direct",
        summary: "访客申请人工接待", recommendedPriority: 50, recommendedOwnerAction: "请接管会话并回复访客。",
      }, tx);
      // Preserve purchased service under its original terms. Reject any free
      // fallback in the same transaction, including the synthetic message.
      if (!allowNewService && !result.request?.handoffEntitlementGrantId) throw disabled();
      if (!result.request) {
        if (result.outcome === "entitlement_required") {
          throw new PublicAudienceHandoffControlError("handoff_entitlement_required", "An active human-service entitlement is required.", 402);
        }
        throw new PublicAudienceHandoffControlError(result.outcome, "Human service is not available here.");
      }
      handoffId = result.request.id;
      if (result.outcome === "created" && result.request.serviceLevelSnapshot === "PRIORITY") {
        // Use the actual reservation rather than the current product catalog.
        // 85 is the existing dashboard threshold for high-priority requests.
        await tx.handoffRequest.update({
          where: { id: handoffId },
          data: { summary: "访客申请优先人工接待", recommendedPriority: 85 },
        });
      }
      const episode = await tx.conversationEpisode.update({
        where: { id: episodeId, conversationId }, data: { status: "NEEDS_HUMAN" },
        select: { representativeVersion: { select: { snapshot: true } } },
      });
      await tx.conversation.update({ where: { id: conversationId }, data: { state: "NEEDS_HUMAN" } });
      if (result.outcome === "created") await schedulePublishedWebHandoffReview(tx, {
        id: conversationId, representativeId, contactId, representative: { slug: representativeSlug },
      }, result.request, episode.representativeVersion?.snapshot);
    }
    if (!prior) await tx.eventAudit.create({ data: { ...key, representativeId, contactId, conversationId,
      type: "HANDOFF_REQUESTED", payload: { handoffId: handoffId ?? null, source: "web_direct" } } });
    return { status: human ? "human_active" as const : "waiting_human" as const,
      ...(handoffId ? { handoffId } : {}), replayed: !!prior || !!active || human };
  }).catch(error => {
    if (error instanceof ChannelUnavailableError) {
      if (error.code === "identity_provenance_invalid") throw denied();
      throw unavailable(error.code === "representative_paused");
    }
    throw error;
  });
}
