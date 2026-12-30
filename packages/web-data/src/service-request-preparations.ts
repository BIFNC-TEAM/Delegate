import { generationRequests, versionMapping, pinForGeneration } from "./workspace/generation";
import { runServiceRequestTransaction } from "./service-request-transaction";
import { createHash } from "node:crypto";
import { normalizeRepresentativeHandoffPrompt } from "@delegate/domain";
import {
  getWorkflowEngineConfig, handoffFollowUpDedupeKey, resolveWorkflowDispatchTarget,
  scheduleHandoffFollowUp, shouldDispatchWorkflowViaTemporalOutbox,
} from "@delegate/workflows";
import { serviceRequestBusinessText } from "@delegate/domain/service-request-content";
import { z } from "zod";
import { Prisma, type Message, type ServiceRequestPreparation } from "@prisma/client";
import { prisma } from "./prisma";
import { withServiceRequestPartyNames } from "./service-request-visitor-names";
import { isRegisteredServiceVisitor, requireRegisteredServiceVisitor } from "./service-visitor-auth";
import { acceptInboundConversationMessage, ensureConversationLeadAndHandoffInTransaction, GENERATION_WORK_MAX_ATTEMPTS, queueClarificationRetryInTransaction } from "./conversation-platform";
import { clarificationRetryRunKey, readClarificationRetryBinding } from "./clarification-retry-run";
import { resolveWebAudienceContact, resolveWebAudienceConversation, buildWebConversationThreadId } from "./web-audience";
import { currentServiceRequestVersion, authorizeServiceRequestActor, createServiceRequestBatch, createServiceRequestSuccessor, getServiceRequest, getServiceRequestChain, type ServiceRequestActor } from "./service-requests";
import { publishedServiceBoundariesSchema, resolveServiceBoundaryAction, readServiceRequestLimit, ServiceRequestError } from "./service-request-contract";
import { normalizeRequestOptions, preparationPayloadSchema, clarificationChoiceSchema, readRequestInteraction, readRequestOptions, type PreparationPayload } from "./conversation-service-request-contract";
import { writeInteractionMessage } from "./service-request-events";
import { alignAppointmentDate, mentionsDate } from "./appointment-date";
import { serviceRequestItemSchema } from "./service-request-contract";

type Tx = Prisma.TransactionClient;
export type PreparationContext = { actor: ServiceRequestActor; conversationId: string; representativeVersionId: string; sourceIdentityLinkId?: string };
const json = (value: unknown) => value as Prisma.InputJsonValue;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const isHumanControlled = (status: string | undefined) => status === "NEEDS_HUMAN" || status === "HUMAN_ACTIVE";

async function authorize(tx: Tx, context: PreparationContext, historicalChain = false) {
  if (context.actor.role === "visitor") await authorizeServiceRequestActor(tx, context.actor);
  if (context.actor.role === "visitor") await requireRegisteredServiceVisitor(tx, context.actor.audienceIdentityId);
  const conversation = await tx.conversation.findFirst({ where: { id: context.conversationId, representativeId: context.actor.representativeId,
    ...(context.actor.role === "visitor" ? { contactId: context.actor.contactId, audienceIdentityId: context.actor.audienceIdentityId } : {}) }, include: { representative: { select: { ownerId: true, slug: true, activeVersionId: true, publicMode: true, lifecycleState: true } } } });
  if (!conversation) throw new ServiceRequestError("not_found", 404);
  if (context.actor.role === "owner" && conversation.representative.ownerId !== context.actor.ownerId
    && !await tx.serviceRequest.findFirst({ where: { conversationId: conversation.id, ownerId: context.actor.ownerId } })) throw new ServiceRequestError("forbidden", 403);
  if (context.actor.role === "visitor" && (!conversation.representative.publicMode || conversation.representative.lifecycleState !== "PUBLISHED")) throw new ServiceRequestError("representative_unavailable", 409);
  const episode = conversation.activeEpisodeId ? await tx.conversationEpisode.findUnique({ where: { id: conversation.activeEpisodeId } }) : null;
  if (historicalChain) {
    if (!await tx.representativeVersion.findFirst({ where: { id: context.representativeVersionId, representativeId: context.actor.representativeId } })) throw new ServiceRequestError("version_conflict", 409);
  } else if (!episode || episode.representativeVersionId !== context.representativeVersionId) throw new ServiceRequestError("version_conflict", 409);
  const humanControlled = [conversation.state, episode?.status].some(isHumanControlled);
  return { ...conversation, humanControlled };
}
async function owned(tx: Tx, actor: ServiceRequestActor, id: string) {
  if (actor.role === "visitor") await authorizeServiceRequestActor(tx, actor);
  if (actor.role === "visitor") await requireRegisteredServiceVisitor(tx, actor.audienceIdentityId);
  const row = await tx.serviceRequestPreparation.findFirst({ where: { id, actorRole: actor.role, representativeId: actor.representativeId,
    ...(actor.role === "owner" ? { ownerId: actor.ownerId } : { contactId: actor.contactId, audienceIdentityId: actor.audienceIdentityId }) } });
  if (!row) throw new ServiceRequestError("not_found", 404);
  return row;
}
function active(row: ServiceRequestPreparation, revision?: number) {
  if (!["draft", "clarifying"].includes(row.status)) throw new ServiceRequestError("preparation_state_conflict", 409);
  if (revision !== undefined && row.revision !== revision) throw new ServiceRequestError("revision_conflict", 409);
}
export async function getPreparation(actor: ServiceRequestActor, id: string) {
  return prisma.$transaction(async tx => (await withServiceRequestPartyNames(tx, [await owned(tx, actor, id)]))[0]!);
}
const endedGeneration = new Set(["COMPLETED", "FAILED", "CANCELED", "WAITING_HUMAN"]);
const legacyClarificationRetryKey = (id: string, revision: number) => `clarification-retry:${id}:${revision}`;

function clarificationAnswerWhere(preparationId: string, revision: number): Prisma.MessageWhereInput {
  return {
    AND: [
      { content: { path: ["serviceRequest", "preparationId"], equals: preparationId } },
      { content: { path: ["serviceRequest", "revision"], equals: revision } },
      { content: { path: ["serviceRequest", "type"], equals: "clarification_answer" } },
    ],
  };
}

function findClarificationAnswer(tx: Tx, row: ServiceRequestPreparation, revision: number) {
  return tx.message.findFirst({
    where: { conversationId: row.conversationId, senderType: "AUDIENCE", ...clarificationAnswerWhere(row.id, revision) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
}

type ClarificationProgress = { state: "held" | "pending" | "failed"; message: Message | null };
type ListedPreparation = ServiceRequestPreparation & {
  visitorName?: string;
  ownerName?: string;
  clarificationState?: ClarificationProgress["state"];
  publicationState?: "pending" | "failed";
};

async function readClarificationProgress(
  tx: Tx, conversationId: string, rows: ServiceRequestPreparation[], humanControlled: boolean,
): Promise<Map<string, ClarificationProgress>> {
  const waiting = rows.filter(row => row.status === "clarifying").flatMap(row => {
    const payload = preparationPayloadSchema.parse(row.payload);
    return payload.awaitingAgent ? [{ id: row.id, revision: row.revision, answerId: payload.answerMessageId }] : [];
  });
  if (!waiting.length) return new Map();
  const answerIds = waiting.flatMap(row => row.answerId ? [row.answerId] : []);
  const legacyRows = waiting.filter(row => !row.answerId);
  const messages = await tx.message.findMany({
    where: { conversationId, senderType: "AUDIENCE", OR: [
      ...(answerIds.length ? [{ id: { in: answerIds } }] : []),
      ...legacyRows.map(row => clarificationAnswerWhere(row.id, row.revision)),
    ] },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  const messagesById = new Map(messages.map(message => [message.id, message]));
  const legacyMessages = new Map<string, Message>();
  for (const message of messages) {
    const interaction = readRequestInteraction(message.content);
    if (interaction?.type !== "clarification_answer" || !interaction.preparationId || !interaction.revision) continue;
    const key = `${interaction.preparationId}:${interaction.revision}`;
    if (!legacyMessages.has(key)) legacyMessages.set(key, message);
  }
  const sources = waiting.map(({ id, revision, answerId }) => {
    const message = (answerId ? messagesById.get(answerId) : legacyMessages.get(`${id}:${revision}`)) ?? null;
    const runKey = message
      ? readRequestInteraction(message.content)?.revision === revision && message.clientMessageId
        ? `reply:${conversationId}:${message.clientMessageId}`
        : clarificationRetryRunKey(conversationId, id, revision - 1)
      : null;
    return { id, message, runKey };
  });
  if (humanControlled) return new Map(sources.map(source => [source.id, { state: "held", message: source.message }]));

  const runKeys = sources.flatMap(({ runKey }) => runKey ? [runKey] : []);
  const runs = runKeys.length ? await tx.generationRun.findMany({
    where: { conversationId, idempotencyKey: { in: runKeys } },
    select: { id: true, status: true, startedAt: true, queuedAt: true, idempotencyKey: true, inputMessageId: true },
  }) : [];
  const runsByKey = new Map(runs.map(run => [run.idempotencyKey, run]));
  const failedRunIds = runs.filter(run => run.status === "FAILED").map(run => run.id);
  const retryEvents = failedRunIds.length ? await tx.outboxEvent.findMany({
    where: { conversationId, aggregateType: "generation_run", aggregateId: { in: failedRunIds }, eventType: generationRequests,
      OR: [{ status: "PROCESSING" }, { status: { in: ["PENDING", "FAILED"] }, attemptCount: { lt: GENERATION_WORK_MAX_ATTEMPTS } }] },
    select: { aggregateId: true },
  }) : [];
  const retryingIds = new Set(retryEvents.map(event => event.aggregateId));
  const resumed = runs.some(run => run.status === "WAITING_HUMAN") ? await tx.conversationStateTransition.findFirst({
    where: { conversationId, toState: "ACTIVE", reason: { in: ["operator_returned_to_ai", "audience_ended_human_service"] } },
    orderBy: { createdAt: "desc" }, select: { createdAt: true },
  }) : null;
  return new Map<string, ClarificationProgress>(sources.map(({ id, message, runKey }) => {
    const run = runKey ? runsByKey.get(runKey) : undefined;
    if (!run || run.inputMessageId !== message?.id) return [id, { state: "failed", message }];
    if (run.status === "WAITING_HUMAN" && (!resumed || resumed.createdAt < (run.startedAt ?? run.queuedAt))) {
      return [id, { state: "held", message }];
    }
    return [id, { state: !endedGeneration.has(run.status) || retryingIds.has(run.id) ? "pending" : "failed", message }];
  }));
}
export async function listPreparations(context: PreparationContext) {
  return prisma.$transaction(async tx => {
    const conversation = await authorize(tx, context);
    const scoped: Prisma.ServiceRequestPreparationWhereInput = {
      representativeId: context.actor.representativeId, actorRole: context.actor.role,
      ...(context.actor.role === "owner"
        ? { ownerId: context.actor.ownerId, conversationId: context.conversationId }
        : {
            contactId: context.actor.contactId, audienceIdentityId: context.actor.audienceIdentityId,
            OR: [
              { conversationId: context.conversationId },
              // An answer can concern a submitted request from a different browser.
              // Only the authenticated drafting thread can reopen it.
              { mode: "answer", parent: { status: "pending" },
                idempotencyKey: { startsWith: answerPrefix(context.conversationId) } },
            ],
          }),
    };
    const [actionable, recent] = await Promise.all([
      tx.serviceRequestPreparation.findMany({ where: { ...scoped, status: { in: ["draft", "clarifying"] } }, orderBy: { createdAt: "desc" } }),
      tx.serviceRequestPreparation.findMany({ where: { ...scoped, status: { notIn: ["draft", "clarifying"] } }, orderBy: { createdAt: "desc" }, take: 50 }),
    ]);
    const rows = await withServiceRequestPartyNames(tx, [...actionable, ...recent].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()));
    const confirming = rows.filter(row => row.status === "draft" && row.confirmedRevision === row.revision && row.confirmationMessageId);
    const messageIds = confirming.map(row => row.confirmationMessageId!);
    const runs = messageIds.length ? await tx.generationRun.findMany({ where: { conversationId: context.conversationId, inputMessageId: { in: messageIds } }, select: { inputMessageId: true, status: true } }) : [];
    const byMessage = new Map(runs.map(run => [run.inputMessageId, run.status]));
    const progressById = await readClarificationProgress(tx, context.conversationId, actionable, conversation.humanControlled);
    const failedConfirmations = new Set(confirming.filter(row => {
      const status = byMessage.get(row.confirmationMessageId!);
      return isHumanControlled(conversation.state) || !status || endedGeneration.has(status);
    }).map(row => row.id));
    // Business writes may commit before the observed generation status changes.
    // Re-read affected drafts together to avoid returning a stale progress label.
    const refreshIds = [...progressById.keys(), ...failedConfirmations];
    const updated = refreshIds.length ? await tx.serviceRequestPreparation.findMany({ where: { ...scoped, id: { in: refreshIds } } }) : [];
    const freshById = new Map(updated.map(row => [row.id, row]));
    const confirmingIds = new Set(confirming.map(row => row.id));
    return rows.map((row): ListedPreparation | null => {
      const progress = progressById.get(row.id);
      if (progress) {
        const fresh = freshById.get(row.id);
        if (!fresh) return null;
        if (fresh.revision !== row.revision || fresh.status !== row.status) return fresh;
        return { ...row, clarificationState: progress.state };
      }
      if (!confirmingIds.has(row.id)) return row;
      if (!failedConfirmations.has(row.id)) return { ...row, publicationState: "pending" as const };
      const fresh = freshById.get(row.id);
      if (!fresh) return null;
      if (fresh.status !== "draft" || fresh.revision !== row.revision || fresh.confirmedRevision !== row.revision) return fresh;
      return { ...fresh, publicationState: "failed" as const };
    }).filter(row => row !== null);
  });
}
/** Polling reads must not create conversations/episodes or refresh activity timestamps. */
export async function readWebServiceRequestContext(input: { slug: string; audienceId: string; audienceIdentityId: string }): Promise<PreparationContext | null> {
  await prisma.$transaction(tx => requireRegisteredServiceVisitor(tx, input.audienceIdentityId));
  const conversation = await prisma.conversation.findFirst({ where: { representative: { slug: input.slug }, audienceIdentityId: input.audienceIdentityId,
    sourceChannel: "web", channelThreadId: buildWebConversationThreadId(input.audienceId) } });
  if (!conversation?.activeEpisodeId) return null;
  const episode = await prisma.conversationEpisode.findUnique({ where: { id: conversation.activeEpisodeId } });
  if (!episode?.representativeVersionId) return null;
  return { actor: { role: "visitor", representativeId: conversation.representativeId, contactId: conversation.contactId, audienceIdentityId: input.audienceIdentityId },
    conversationId: conversation.id, representativeVersionId: episode.representativeVersionId };
}
/** Resolve a signed-in visitor's Web context without accepting identity/version IDs from the client. */
export async function prepareWebServiceRequestContext(input: { slug: string; audienceId: string; audienceIdentityId: string }) {
  await prisma.$transaction(tx => requireRegisteredServiceVisitor(tx, input.audienceIdentityId));
  const representative = await prisma.representative.findUnique({ where: { slug: input.slug }, select: { id: true, activeVersionId: true } });
  if (!representative?.activeVersionId) throw new ServiceRequestError("representative_unavailable", 404);
  const contact = await resolveWebAudienceContact({ representativeId: representative.id, representativeSlug: input.slug, audienceId: input.audienceId });
  const conversation = await resolveWebAudienceConversation({ representativeId: representative.id, contactId: contact.id, audienceId: input.audienceId });
  if (conversation.audienceIdentityId !== input.audienceIdentityId) throw new ServiceRequestError("forbidden", 403);
  const episode = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${conversation.id}))`;
    const fresh = await tx.conversation.findUniqueOrThrow({ where: { id: conversation.id } });
    if (fresh.activeEpisodeId) return tx.conversationEpisode.findUnique({ where: { id: fresh.activeEpisodeId } });
    const latest = await tx.conversationEpisode.findFirst({ where: { conversationId: conversation.id }, orderBy: { sequence: "desc" } });
    const live = await tx.representative.findUniqueOrThrow({
      where: { id: representative.id }, select: { activeVersionId: true, activeVersion: versionMapping },
    });
    if (!live.activeVersionId) throw new ServiceRequestError("representative_unavailable", 404);
    const workspaceSnapshotId = await pinForGeneration(tx, {
      representativeId: representative.id, versionId: live.activeVersionId, mapping: live.activeVersion,
    });
    const created = await tx.conversationEpisode.create({ data: {
      conversationId: conversation.id, sequence: (latest?.sequence ?? 0) + 1,
      representativeVersionId: live.activeVersionId, ...(workspaceSnapshotId ? { workspaceSnapshotId } : {}),
    } });
    await tx.conversation.update({ where: { id: conversation.id }, data: { activeEpisodeId: created.id } });
    return created;
  });
  return { actor: { role: "visitor" as const, representativeId: representative.id, contactId: contact.id, audienceIdentityId: input.audienceIdentityId }, conversationId: conversation.id,
    representativeVersionId: episode?.representativeVersionId ?? representative.activeVersionId };
}
async function ensureSource(tx: Tx, context: PreparationContext, text: string, clientMessageId: string, queueGeneration = false, controlAction?: "clarification_answer") {
  {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${context.conversationId}))`;
    const existing = await tx.message.findUnique({ where: { conversationId_clientMessageId: { conversationId: context.conversationId, clientMessageId } } });
    if (existing) {
      if (existing.text !== text || existing.sourceIdentityLinkId !== (context.sourceIdentityLinkId ?? null)) throw new ServiceRequestError("idempotency_conflict", 409);
      const conversation = await tx.conversation.findUniqueOrThrow({ where: { id: context.conversationId } });
      const run = await tx.generationRun.findFirst({ where: { conversationId: context.conversationId, inputMessageId: existing.id }, orderBy: { createdAt: "desc" } });
      return { message: existing, run, heldForOperator: !run && isHumanControlled(conversation.state), replayed: true };
    }
  }
  const representative = await tx.representative.findUniqueOrThrow({ where: { id: context.actor.representativeId }, select: { slug: true } });
  return acceptInboundConversationMessage({
    representativeSlug: representative.slug, conversationId: context.conversationId, text, clientMessageId,
    channel: "web", queueGeneration, ...(controlAction ? { controlAction } : {}),
    ...(context.sourceIdentityLinkId ? { sourceIdentityLinkId: context.sourceIdentityLinkId } : {}),
  }, tx);
}
export async function beginRequestIntake(context: PreparationContext, input: { text: string; key: string }) {
  return prisma.$transaction(async tx => {
    await authorize(tx, context);
    if (context.actor.role !== "visitor") throw new ServiceRequestError("forbidden", 403);
    const accepted = await ensureSource(tx, context, input.text, `request-intake:${input.key}`, true);
    await tx.message.update({ where: { id: accepted.message.id }, data: { content: { ...(accepted.message.content as object ?? {}), serviceRequest: { version: 1, type: "intake" } } } });
    return { status: "accepted", messageId: accepted.message.id, runId: accepted.run?.id ?? null, heldForOperator: accepted.heldForOperator };
  });
}
export async function publishedRequestCatalog(representativeId: string, versionId: string) {
  const version = await prisma.representativeVersion.findFirst({ where: { id: versionId, representativeId } });
  const rules = publishedServiceBoundariesSchema.safeParse((version?.snapshot as { knowledge?: { serviceBoundaries?: unknown } } | null)?.knowledge?.serviceBoundaries);
  if (!rules.success) return { versionId, items: [] };
  const labels: Record<string, string> = { appointment: "预约安排", discount: "优惠申请", scope: "额外服务", dispute: "争议处理", human: "人工接待" };
  return { versionId, items: rules.data.boundaries.map(rule => ({ id: rule.id, label: rule.request || labels[rule.id] || rule.id, action: rule.action, canApply: rule.action === "approve" })) };
}
async function validateItems(tx: Tx, context: PreparationContext, payload: PreparationPayload) {
  if (payload.items.length > readServiceRequestLimit()) throw new ServiceRequestError("too_many_requests", 422);
  if (new Set(payload.items.map(i => i.itemId)).size !== payload.items.length) throw new ServiceRequestError("duplicate_item_id", 400);
  const version = await tx.representativeVersion.findFirst({ where: { id: context.representativeVersionId, representativeId: context.actor.representativeId } });
  const rules = publishedServiceBoundariesSchema.safeParse((version?.snapshot as { knowledge?: { serviceBoundaries?: unknown } } | null)?.knowledge?.serviceBoundaries);
  if (!rules.success || payload.items.some(item => item.ruleIds.some(id => !rules.data.boundaries.some(rule => rule.id === id)) || resolveServiceBoundaryAction(rules.data, item.ruleIds) !== "approve")) throw new ServiceRequestError("request_not_permitted", 403);
}
async function validateInitialItems(tx: Tx, context: PreparationContext, payload: PreparationPayload) {
  const version = await currentServiceRequestVersion(tx, context.actor.representativeId);
  await validateItems(tx, { ...context, representativeVersionId: version.id }, payload);
  return version.id;
}
export async function prepareInitialRequests(context: PreparationContext, input: { sourceMessageId: string; payload: PreparationPayload; binding?: { id: string; revision: number } }) {
  const original = preparationPayloadSchema.parse(input.payload);
  const cleaned = preparationPayloadSchema.parse({ ...original, items: original.items.map(item => ({ ...item, content: serviceRequestBusinessText(item.content), summary: serviceRequestBusinessText(item.summary) })) });
  return runServiceRequestTransaction(async tx => {
    await authorize(tx, context);
    if (context.actor.role !== "visitor") throw new ServiceRequestError("forbidden", 403);
    const source = await tx.message.findFirst({ where: { id: input.sourceMessageId, conversationId: context.conversationId, senderType: "AUDIENCE" } });
    if (!source) throw new ServiceRequestError("invalid_source_message", 403);
    await validateInitialItems(tx, context, cleaned);
    const key = `agent:${input.sourceMessageId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${context.conversationId + key}))`;
    const old = input.binding ? await owned(tx, context.actor, input.binding.id) : await tx.serviceRequestPreparation.findUnique({ where: { conversationId_actorRole_idempotencyKey: { conversationId: context.conversationId, actorRole: "visitor", idempotencyKey: key } } });
    // A clarification about headcount can arrive days later. Use the original
    // timestamp unless the visitor supplied a new date in a clarification.
    const answer = readRequestInteraction(source.content);
    const useOriginal = input.binding && old?.sourceMessageId && answer?.type === "clarification_answer"
      && !preparationPayloadSchema.parse(old.payload).answers?.some(entry => mentionsDate(entry.answer));
    const originalMessage = useOriginal ? await tx.message.findFirst({
      where: { id: old.sourceMessageId!, conversationId: context.conversationId, senderType: "AUDIENCE" },
      select: { text: true, createdAt: true },
    }) : null;
    const payload = preparationPayloadSchema.parse(alignAppointmentDate(
      cleaned, originalMessage?.text ?? answer?.text ?? source.text ?? "",
      originalMessage?.createdAt ?? source.createdAt, process.env.DELEGATE_V2_TIMEZONE ?? "Asia/Shanghai",
    ));
    if (old && !input.binding) {
      if (old.payloadHash !== digest(payload)) throw new ServiceRequestError("idempotency_conflict", 409);
      return old;
    }
    if (old) {
      await tx.$queryRaw`SELECT id FROM "ServiceRequestPreparation" WHERE id = ${old.id} FOR UPDATE`;
      const fresh = await owned(tx, context.actor, old.id); active(fresh, input.binding!.revision);
    }
    const conversation = await tx.conversation.findUniqueOrThrow({ where: { id: context.conversationId }, include: { representative: { select: { ownerId: true } } } });
    const normalized = { ...payload, items: payload.items.map(item => ({ ...item, options: normalizeRequestOptions(item.options.length ? item.options : [{ id: "accept", label: "同意" }], "complete") })),
      ...(old ? { answers: preparationPayloadSchema.parse(old.payload).answers ?? [] } : {}) };
    const data = { payload: json(normalized), status: payload.question ? "clarifying" : "draft", payloadHash: digest(payload), confirmedRevision: null, confirmationMessageId: null, expiresAt: null };
    const row = old ? await tx.serviceRequestPreparation.update({ where: { id: old.id }, data: { ...data, revision: { increment: 1 } } })
      : await tx.serviceRequestPreparation.create({ data: { ...data, ownerId: conversation.representative.ownerId, representativeId: context.actor.representativeId, conversationId: context.conversationId, contactId: conversation.contactId,
        audienceIdentityId: conversation.audienceIdentityId, representativeVersionId: context.representativeVersionId, actorRole: "visitor", mode: "initial", sourceMessageId: input.sourceMessageId, idempotencyKey: key } });
    await writeInteractionMessage(tx, row.conversationId, payload.question ?? `申请草稿待你确认：${payload.items.map(i => i.content).join("；")}`, { version: 1, type: payload.question ? "clarification" : "draft", preparationId: row.id, revision: row.revision,
      ...(payload.question ? { question: payload.question, choices: payload.choices ?? [] } : {}) }, "REPRESENTATIVE");
    return row;
  });
}
export async function prepareInitialRequestTool(context: PreparationContext, sourceMessageId: string, value: unknown, binding?: { id: string; revision: number }) {
  const parsed = z.object({ overflow: z.boolean(), question: z.string().trim().min(1).max(2000).optional(),
    choices: z.array(clarificationChoiceSchema).max(10).optional(),
    items: z.array(serviceRequestItemSchema.extend({ options: z.array(z.object({ id: z.string().min(1).max(100), label: z.string().trim().min(1).max(500) }).strict()).max(10).optional() })).min(1).max(100),
  }).strict().safeParse(value);
  if (!parsed.success) throw new ServiceRequestError("invalid_preparation", 400);
  if (parsed.data.overflow || parsed.data.items.length > readServiceRequestLimit()) throw new ServiceRequestError("too_many_requests", 422);
  return prepareInitialRequests(context, { sourceMessageId, ...(binding ? { binding } : {}), payload: {
    items: parsed.data.items.map(item => ({ ...item, options: normalizeRequestOptions(item.options ?? [{ id: "accept", label: "同意" }], "complete") })),
    ...(parsed.data.question ? { question: parsed.data.question } : {}), ...(parsed.data.choices ? { choices: parsed.data.choices } : {}),
  } });
}
// Only describe the version pinned to the visitor's episode. The owner's
// editable representative may already contain the next unpublished draft.
function publishedHandoffReview(snapshot: unknown) {
  const settings = z.object({
    conversation: z.object({
      handoffPrompt: z.string().optional().catch(undefined),
      handoffWindowHours: z.number().int().positive().optional().catch(undefined),
    }),
  }).safeParse(snapshot);
  const { handoffPrompt, handoffWindowHours } = settings.data?.conversation ?? {};
  const receipt = [
    "已登记人工接待，请等待委托人回复。",
    handoffPrompt?.trim() && normalizeRepresentativeHandoffPrompt(handoffPrompt),
    handoffWindowHours && `人工评估时窗为 ${handoffWindowHours} 小时，实际接待时间以对方确认为准。`,
  ].filter(Boolean).join("\n");
  return { receipt, handoffWindowHours };
}

// Use the same follow-up as the existing bot. Its only due action for an
// open request is an internal owner audit. It does not accept or expire it.
export async function schedulePublishedWebHandoffReview(
  tx: Tx,
  conversation: { id: string; contactId: string; representativeId: string; representative: { slug: string } },
  request: { id: string; createdAt: Date },
  snapshot: unknown,
) {
  const { handoffWindowHours } = publishedHandoffReview(snapshot);
  if (handoffWindowHours) await scheduleWebReview(tx, conversation, request, handoffWindowHours);
}

async function scheduleWebReview(
  tx: Tx,
  conversation: { id: string; contactId: string; representativeId: string; representative: { slug: string } },
  request: { id: string; createdAt: Date },
  handoffWindowHours: number,
) {
  const scheduledAt = scheduleHandoffFollowUp(request.createdAt, handoffWindowHours);
  const target = resolveWorkflowDispatchTarget({
    config: getWorkflowEngineConfig(process.env), kind: "handoff_follow_up",
    representativeKey: conversation.representative.slug, subjectId: request.id,
  });
  const temporal = shouldDispatchWorkflowViaTemporalOutbox(target);
  const scope = {
    representativeId: conversation.representativeId,
    contactId: conversation.contactId,
    conversationId: conversation.id,
  };
  const workflow = await tx.workflowRun.create({
    data: {
      ...scope, handoffRequestId: request.id, kind: "HANDOFF_FOLLOW_UP",
      status: "QUEUED", engine: temporal ? "TEMPORAL" : "LOCAL_RUNNER",
      dedupeKey: handoffFollowUpDedupeKey(request.id), scheduledAt,
      queueName: target.queueName, externalWorkflowId: target.externalWorkflowId,
      input: { handoffId: request.id, handoffWindowHours },
      ...(temporal ? {
        enginePhase: "DISPATCH_PENDING", nextWakeAt: scheduledAt,
        commandOutbox: { create: {
          commandType: "START",
          payload: { source: "handoff_follow_up_enqueue", scheduledAt: scheduledAt.toISOString() },
        } },
      } : {}),
    },
    select: { id: true },
  });
  await tx.eventAudit.create({ data: {
    ...scope, type: "WORKFLOW_ENQUEUED",
    payload: {
      workflowRunId: workflow.id, workflowKind: "handoff_follow_up", handoffId: request.id,
      representativeSlug: conversation.representative.slug, scheduledAt: scheduledAt.toISOString(),
      configuredEngine: target.configuredEngine, effectiveEngine: target.effectiveEngine,
      queueName: target.queueName, externalWorkflowId: target.externalWorkflowId,
    },
  } });
}

export async function requestServiceHandoffs(context: PreparationContext, sourceMessageId: string, value: unknown) {
  const parsed = z.object({ items: z.array(serviceRequestItemSchema).min(1).max(100), overflow: z.boolean() }).strict().safeParse(value);
  if (!parsed.success) throw new ServiceRequestError("invalid_batch", 400);
  if (parsed.data.overflow || parsed.data.items.length > readServiceRequestLimit()) throw new ServiceRequestError("too_many_requests", 422);
  return runServiceRequestTransaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${context.conversationId}))`;
    const conversation = await authorize(tx, context);
    const source = await tx.message.findFirst({ where: { id: sourceMessageId, conversationId: context.conversationId, senderType: "AUDIENCE" } });
    if (!source) throw new ServiceRequestError("invalid_source_message", 403);
    const version = await tx.representativeVersion.findUniqueOrThrow({ where: { id: context.representativeVersionId } });
    const rules = publishedServiceBoundariesSchema.parse((version.snapshot as { knowledge?: { serviceBoundaries?: unknown } }).knowledge?.serviceBoundaries);
    for (const item of parsed.data.items) if (resolveServiceBoundaryAction(rules, item.ruleIds) !== "handoff") throw new ServiceRequestError("handoff_not_permitted", 403);
    const review = publishedHandoffReview(version.snapshot);
    const results = [];
    for (const item of parsed.data.items) {
      const outcome = await ensureConversationLeadAndHandoffInTransaction(tx, { conversationId: conversation.id,
        reason: item.ruleIds.join(","), summary: item.summary, priority: 0, source: "service_boundary" });
      if (conversation.sourceChannel === "web" && outcome.handoffOutcome === "created"
        && outcome.handoff && review.handoffWindowHours) {
        await scheduleWebReview(tx, conversation, outcome.handoff, review.handoffWindowHours);
      }
      results.push({ itemId: item.itemId, status: outcome.handoffOutcome ?? outcome.skipped ?? "handoff_unavailable", handoffId: outcome.handoff?.id ?? null });
    }
    // A follow-up on the same open request must not restart its review window.
    if (results.some(result => result.status === "created" && result.handoffId)) {
      await writeInteractionMessage(tx, conversation.id, review.receipt,
        { version: 1, type: "reply" }, "SYSTEM", `service-handoff:${sourceMessageId}`);
    }
    return { results };
  });
}
export async function submitServiceRequestForm(context: PreparationContext, input: { key: string; payload: PreparationPayload }) {
  const payload = preparationPayloadSchema.parse(input.payload);
  if (context.actor.role !== "visitor" || !input.key || input.key.length > 100) throw new ServiceRequestError("invalid_request", 400);
  return runServiceRequestTransaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${context.conversationId}))`;
    await authorize(tx, context, true);
    // This is real form content, not a placeholder chat or a model-generation request.
    const accepted = await ensureSource(tx, context, payload.items.map(i => i.content).join("\n"), `request-form:${input.key}`);
    const items = payload.items.map(({ options: _options, ...item }) => item);
    const normalizeOptions = (version: "current" | "legacy") => Object.fromEntries(
      payload.items.map(item => [item.itemId, normalizeRequestOptions(item.options, "complete", version)]),
    );
    return createServiceRequestBatch(context, { messageId: accepted.message.id, overflow: false, items }, tx, normalizeOptions("current"), () => {
      try {
        return normalizeOptions("legacy");
      } catch (error) {
        if (!(error instanceof ServiceRequestError)) throw error;
        return undefined;
      }
    });
  });
}
export async function editPreparation(actor: ServiceRequestActor, input: { id: string; revision: number; items?: Array<{ content: string; options: Array<{ id: string; label: string }> }>; cancel?: boolean }) {
  return runServiceRequestTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "ServiceRequestPreparation" WHERE id = ${input.id} FOR UPDATE`;
    const row = await owned(tx, actor, input.id); active(row, input.revision);
    const payload = preparationPayloadSchema.parse(row.payload);
    if (!input.cancel && row.mode === "initial") {
      const context = { actor, conversationId: row.conversationId, representativeVersionId: row.representativeVersionId };
      await authorize(tx, context, true);
      await validateInitialItems(tx, context, payload);
    }
    if (input.items) {
      if (row.status !== "draft" || input.items.length !== payload.items.length) throw new ServiceRequestError("invalid_edit", 400);
      payload.items = payload.items.map((item, index) => {
        const edit = input.items![index]!;
        const ordinary = row.mode === "follow_up" ? "continue" : "complete";
        return { ...item, content: edit.content, summary: edit.content.slice(0, 2000), options: normalizeRequestOptions(edit.options, ordinary) };
      });
      preparationPayloadSchema.parse(payload);
    }
    return tx.serviceRequestPreparation.update({ where: { id: row.id }, data: { ...(input.cancel ? { status: "canceled" } : { payload: json(payload) }), revision: { increment: 1 }, confirmedRevision: null, confirmationMessageId: null, expiresAt: null } });
  });
}
export async function answerClarification(context: PreparationContext, input: { id: string; revision: number; selectedOptionId?: string | undefined; text?: string | undefined; key: string }) {
  return runServiceRequestTransaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${context.conversationId}))`;
    await authorize(tx, context);
    await tx.$queryRaw`SELECT id FROM "ServiceRequestPreparation" WHERE id = ${input.id} FOR UPDATE`;
    const row = await owned(tx, context.actor, input.id);
    if (row.conversationId !== context.conversationId || row.status === "canceled") throw new ServiceRequestError("preparation_state_conflict", 409);
    const sourceKey = `clarification:${digest([row.id, input.revision, input.key])}`;
    const inputHash = digest([input.id, input.revision, input.selectedOptionId ?? null, input.text?.trim() ?? ""]);
    const prior = await tx.message.findUnique({ where: { conversationId_clientMessageId: { conversationId: context.conversationId, clientMessageId: sourceKey } } });
    if (prior) {
      if ((prior.content as Record<string, unknown> | null)?.serviceRequestAnswerHash !== inputHash) throw new ServiceRequestError("idempotency_conflict", 409);
      const run = await tx.generationRun.findFirst({ where: { conversationId: context.conversationId, inputMessageId: prior.id,
        idempotencyKey: `reply:${context.conversationId}:${sourceKey}` } });
      return { status: "accepted", messageId: prior.id, runId: run?.id ?? null, heldForOperator: !run };
    }
    active(row, input.revision);
    if (row.status !== "clarifying" || row.conversationId !== context.conversationId) throw new ServiceRequestError("invalid_target", 400);
    const payload = preparationPayloadSchema.parse(row.payload);
    if (payload.awaitingAgent) throw new ServiceRequestError("clarification_already_answered", 409);
    const choice = payload.choices?.find(c => c.id === input.selectedOptionId);
    if (input.selectedOptionId && !choice) throw new ServiceRequestError("invalid_option", 400);
    if (choice?.requiresText && !input.text?.trim()) throw new ServiceRequestError("additional_information_required", 400);
    const answer = [choice?.label, input.text?.trim()].filter(Boolean).join("；");
    if (!answer || answer.length > 8000) throw new ServiceRequestError("invalid_answer", 400);
    const result = await ensureSource(tx, context, `对于“${payload.question}”的回答：${answer}`, sourceKey, true, "clarification_answer");
    const interaction = { version: 1, type: "clarification_answer", preparationId: row.id, revision: row.revision + 1, text: answer };
    await tx.message.update({ where: { id: result.message.id }, data: { content: { ...(result.message.content as object ?? {}), serviceRequest: interaction, serviceRequestAnswerHash: inputHash } } });
    const answers = [...(payload.answers ?? []), { question: payload.question!, answer }];
    await tx.serviceRequestPreparation.update({ where: { id: row.id }, data: { payload: json({ ...payload, answers, awaitingAgent: true, answerMessageId: result.message.id }), revision: { increment: 1 } } });
    return { status: "accepted", messageId: result.message.id, runId: result.run?.id ?? null, heldForOperator: result.heldForOperator };
  });
}
export async function retryClarification(context: PreparationContext, input: { id: string; revision: number }) {
  return runServiceRequestTransaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${context.conversationId}))`;
    const conversation = await authorize(tx, context, true);
    await tx.$queryRaw`SELECT id FROM "ServiceRequestPreparation" WHERE id = ${input.id} FOR UPDATE`;
    const row = await owned(tx, context.actor, input.id);
    if (context.actor.role !== "visitor" || row.conversationId !== context.conversationId) throw new ServiceRequestError("invalid_target", 400);
    if (row.status !== "canceled" && row.revision > input.revision) {
      const prior = await tx.generationRun.findUnique({
        where: { idempotencyKey: clarificationRetryRunKey(row.conversationId, row.id, input.revision) }, include: { inputMessage: true },
      });
      const legacyKey = legacyClarificationRetryKey(row.id, input.revision);
      const legacy = prior ? null : await tx.generationRun.findUnique({
        where: { idempotencyKey: `reply:${row.conversationId}:${legacyKey}` }, include: { inputMessage: true },
      });
      const previousAnswer = readRequestInteraction(legacy?.inputMessage.content);
      if ((prior && readClarificationRetryBinding(prior, prior.inputMessage))
        || (legacy?.inputMessage.conversationId === row.conversationId && legacy.inputMessage.senderType === "AUDIENCE"
          && legacy.inputMessage.clientMessageId === legacyKey && previousAnswer?.type === "clarification_answer"
          && previousAnswer.preparationId === row.id && previousAnswer.revision === input.revision + 1)) return row;
    }
    active(row, input.revision);
    const progress = (await readClarificationProgress(tx, row.conversationId, [row], conversation.humanControlled)).get(row.id);
    if (!progress || !progress.message) throw new ServiceRequestError("invalid_target", 400);
    if (progress.state === "held") throw new ServiceRequestError("human_control_active", 409);
    if (progress.state !== "failed") throw new ServiceRequestError("clarification_in_progress", 409);
    const payload = preparationPayloadSchema.parse(row.payload);
    // Historical retries wrote a copy for each consecutive revision. Follow
    // those exact revisions to the visitor's answer, including redacted rows.
    let answer = progress.message;
    let interaction = readRequestInteraction(answer.content);
    while (interaction?.revision && answer.clientMessageId === legacyClarificationRetryKey(row.id, interaction.revision - 1)) {
      const original = await findClarificationAnswer(tx, row, interaction.revision - 1);
      if (!original || original.redactedAt || answer.redactedAt) throw new ServiceRequestError("invalid_target", 400);
      answer = original;
      interaction = readRequestInteraction(answer.content);
    }
    if (answer.redactedAt || (answer.retentionExpiresAt && answer.retentionExpiresAt <= new Date())
      || !answer.episodeId || !answer.text || interaction?.type !== "clarification_answer"
      || interaction.preparationId !== row.id || !interaction.revision || interaction.revision > row.revision) {
      throw new ServiceRequestError("invalid_target", 400);
    }
    await validateInitialItems(tx, context, payload);
    const accepted = await queueClarificationRetryInTransaction(tx, {
      representativeSlug: conversation.representative.slug,
      ...(context.sourceIdentityLinkId ? { sourceIdentityLinkId: context.sourceIdentityLinkId } : {}),
    }, answer, { preparationId: row.id, revision: row.revision + 1, answerMessageId: answer.id });
    if (!accepted.run) throw new ServiceRequestError("human_control_active", 409);
    return tx.serviceRequestPreparation.update({ where: { id: row.id }, data: { revision: { increment: 1 }, payload: json({ ...payload, answerMessageId: answer.id }) } });
  });
}
/** Host reads the exact ingress message; the model cannot choose or forge this binding. */
export async function serviceRequestMessageBinding(context: PreparationContext, messageId: string, runId?: string) {
  const message = await prisma.message.findFirst({ where: { id: messageId, conversationId: context.conversationId, senderType: "AUDIENCE" } });
  const interaction = readRequestInteraction(message?.content);
  if (interaction?.type === "intake") return { type: "intake" as const, id: "", revision: 0, payload: null };
  if (!interaction?.preparationId || !interaction.revision || !["confirmation", "clarification_answer"].includes(interaction.type)) return null;
  const row = await getPreparation(context.actor, interaction.preparationId);
  if (!message || message.redactedAt || row.conversationId !== context.conversationId) throw new ServiceRequestError("revision_conflict", 409);
  if (row.revision !== interaction.revision) {
    const payload = preparationPayloadSchema.parse(row.payload);
    const run = runId && interaction.type === "clarification_answer" && row.status === "clarifying" && payload.awaitingAgent && payload.answerMessageId === messageId
      ? await prisma.generationRun.findFirst({ where: { id: runId, conversationId: row.conversationId, inputMessageId: messageId } })
      : null;
    if (!run || readClarificationRetryBinding(run, message)?.revision !== row.revision) throw new ServiceRequestError("revision_conflict", 409);
  }
  return { type: interaction.type, id: row.id, revision: row.revision, payload: row.payload };
}
export async function confirmInitialPreparation(context: PreparationContext, input: { id: string; revision: number; text?: string | undefined }) {
  return runServiceRequestTransaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${context.conversationId}))`;
    const conversation = await authorize(tx, context, true);
    await tx.$queryRaw`SELECT id FROM "ServiceRequestPreparation" WHERE id = ${input.id} FOR UPDATE`;
    const row = await owned(tx, context.actor, input.id);
    if (row.revision !== input.revision) throw new ServiceRequestError("revision_conflict", 409);
    if (row.status === "published") return row;
    active(row, input.revision);
    if (row.mode !== "initial" || row.status !== "draft" || row.conversationId !== context.conversationId) throw new ServiceRequestError("invalid_target", 400);
    await validateInitialItems(tx, context, preparationPayloadSchema.parse(row.payload));
    const episode = conversation.activeEpisodeId ? await tx.conversationEpisode.findUnique({ where: { id: conversation.activeEpisodeId } }) : null;
    const humanControlled = [conversation.state, episode?.status].some(isHumanControlled);
    const accepted = await ensureSource(tx, context, input.text?.trim() || "我已检查并确认当前申请草稿，请发布申请。", `confirm-request:${row.id}:${row.revision}`, !humanControlled);
    await tx.message.update({ where: { id: accepted.message.id }, data: { content: { ...(accepted.message.content as object ?? {}), serviceRequest: { version: 1, type: "confirmation", preparationId: row.id, revision: row.revision } } } });
    const confirmed = await tx.serviceRequestPreparation.update({ where: { id: row.id }, data: { confirmedRevision: row.revision, confirmationMessageId: accepted.message.id } });
    if (humanControlled) {
      // An explicitly authorized business command does not restart ordinary AI.
      await publishConfirmedInitial(context, row.id, accepted.message.id, tx);
      return tx.serviceRequestPreparation.findUniqueOrThrow({ where: { id: row.id } });
    }
    if (!accepted.run) throw new ServiceRequestError("generation_unavailable", 409);
    return confirmed;
  });
}
export async function publishConfirmedInitial(context: PreparationContext, preparationId: string, messageId: string, transaction?: Tx) {
  const write = async (tx: Tx) => {
    await authorize(tx, context, true);
    await tx.$queryRaw`SELECT id FROM "ServiceRequestPreparation" WHERE id = ${preparationId} FOR UPDATE`;
    const row = await owned(tx, context.actor, preparationId);
    if (row.confirmationMessageId !== messageId || row.confirmedRevision !== row.revision || row.conversationId !== context.conversationId) throw new ServiceRequestError("confirmation_required", 409);
    if (row.status === "published") return row.result;
    active(row);
    const payload = preparationPayloadSchema.parse(row.payload);
    const normalizedItems = payload.items.map(item => ({ ...item, options: normalizeRequestOptions(item.options, "complete") }));
    const items = normalizedItems.map(({ options: _options, ...item }) => item);
    const options = Object.fromEntries(normalizedItems.map(item => [item.itemId, item.options]));
    const result = await createServiceRequestBatch(context, { messageId: row.confirmationMessageId, overflow: false, items }, tx, options);
    await tx.serviceRequestPreparation.update({ where: { id: row.id }, data: { status: "published", payload: json({ ...payload, items: normalizedItems }), result: json(result) } });
    return result;
  };
  return transaction ? write(transaction) : runServiceRequestTransaction(write);
}

export type SummarizeRequest = (input: { chain: unknown; question: string; reply: unknown }) => Promise<{ content: string; summary: string }>;
function answerPrefix(conversationId: string) {
  return "web-answer:" + digest(conversationId) + ":";
}

export async function previewRequestSuccessor(actor: ServiceRequestActor, input: { parentId: string; text?: string | undefined; selectedOptionId?: string | undefined; key: string }, summarize: SummarizeRequest, generateOptions: (q: string) => Promise<Array<{ id: string; label: string }>>, visitorConversationId?: string) {
  const parent = await getServiceRequest(actor, input.parentId);
  if (parent.status !== "pending") throw new ServiceRequestError("state_conflict", 409);
  const followUp = actor.role === "owner" && parent.direction === "visitor_to_owner";
  if (!followUp && !(actor.role === "visitor" && parent.direction === "owner_to_visitor")) throw new ServiceRequestError("forbidden", 403);
  const selected = input.selectedOptionId ? readRequestOptions(parent.options, parent.direction).find(o => o.id === input.selectedOptionId) : undefined;
  if (input.selectedOptionId && !selected || (!selected || selected.action === "other" || followUp) && !input.text?.trim()) throw new ServiceRequestError("invalid_answer", 400);
  if (selected && ["accept", "reject", "complete"].includes(selected.action)) throw new ServiceRequestError("terminal_option", 400);
  const reply = followUp ? { action: "follow_up", text: input.text! } : { action: "answer", selectedOptionId: selected?.id, selectedOptionLabel: selected?.label, text: input.text ?? "" };
  // The database requires the original conversation for every link in a chain.
  // Bind an unconfirmed answer to its author's current contact and browser.
  const conversationId = parent.conversationId;
  const draftingThread = actor.role === "visitor" && visitorConversationId
    ? visitorConversationId : conversationId;
  const contactId = actor.role === "visitor" ? actor.contactId : parent.contactId;
  const idempotencyKey = draftingThread === conversationId
    ? "successor:" + input.key : answerPrefix(draftingThread) + digest(input.key);
  const context = { actor, conversationId: draftingThread, representativeVersionId: parent.representativeVersionId };
  const retry = await prisma.$transaction(async tx => {
    await authorize(tx, context, true);
    const prior = await tx.serviceRequestPreparation.findUnique({ where: { conversationId_actorRole_idempotencyKey: { conversationId, actorRole: actor.role, idempotencyKey } } });
    if (prior && actor.role === "visitor" && (prior.contactId !== actor.contactId || prior.audienceIdentityId !== actor.audienceIdentityId)) throw new ServiceRequestError("not_found", 404);
    if (prior && prior.payloadHash !== digest([parent.id, reply])) throw new ServiceRequestError("idempotency_conflict", 409);
    return prior;
  });
  if (retry) return retry;
  const chain = await getServiceRequestChain(actor, parent.id, 0, 100, true);
  if (chain.nextOffset !== null) throw new ServiceRequestError("chain_too_long", 422);
  const item = followUp ? { content: input.text!, summary: input.text!.slice(0, 2000) }
    : await summarize({ chain: chain.items, question: parent.content, reply });
  const options = followUp ? normalizeRequestOptions(await generateOptions(input.text!), "continue") : readRequestOptions([], "visitor_to_owner");
  const payload = preparationPayloadSchema.parse({ items: [{ content: item.content, summary: item.summary, ruleIds: parent.ruleIds, itemId: "1", options }] });
  return prisma.$transaction(async tx => {
    await authorize(tx, context, true);
    const fresh = await tx.serviceRequest.findUniqueOrThrow({ where: { id: parent.id } });
    if (fresh.status !== "pending") throw new ServiceRequestError("state_conflict", 409);
    const payloadHash = digest([parent.id, reply]);
    const row = await tx.serviceRequestPreparation.upsert({ where: { conversationId_actorRole_idempotencyKey: { conversationId, actorRole: actor.role, idempotencyKey } }, update: {},
      create: { ownerId: parent.ownerId, representativeId: parent.representativeId, conversationId, contactId, audienceIdentityId: parent.audienceIdentityId,
        representativeVersionId: parent.representativeVersionId, actorRole: actor.role, mode: followUp ? "follow_up" : "answer", parentId: parent.id, payload: json(payload), reply: json(reply),
        idempotencyKey, payloadHash, expiresAt: null } });
    if (row.payloadHash !== payloadHash) throw new ServiceRequestError("idempotency_conflict", 409);
    // Owner-only preview must not be published into the visitor's conversation.
    // Only the visitor's editable preparation needs the unconfirmed answer.
    if (actor.role === "visitor") await writeInteractionMessage(tx, draftingThread, "补充后的申请草稿待确认。", { version: 1, type: "draft", preparationId: row.id, revision: row.revision });
    return row;
  });
}
export async function confirmRequestSuccessor(actor: ServiceRequestActor, input: { id: string; revision: number }, visitorConversationId?: string) {
  return runServiceRequestTransaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "ServiceRequestPreparation" WHERE id = ${input.id} FOR UPDATE`;
    const row = await owned(tx, actor, input.id);
    if (row.revision !== input.revision) throw new ServiceRequestError("revision_conflict", 409);
    if (row.status === "published") return row.result;
    active(row, input.revision);
    if (row.status !== "draft" || !row.parentId || row.mode === "initial") throw new ServiceRequestError("invalid_target", 400);
    const draftingThread = actor.role === "visitor" && visitorConversationId ? visitorConversationId : row.conversationId;
    if (draftingThread !== row.conversationId && !row.idempotencyKey.startsWith(answerPrefix(draftingThread))) {
      throw new ServiceRequestError("not_found", 404);
    }
    await authorize(tx, { actor, conversationId: draftingThread, representativeVersionId: row.representativeVersionId }, true);
    const payload = preparationPayloadSchema.parse(row.payload);
    if (payload.items.length !== 1) throw new ServiceRequestError("invalid_target", 400);
    const item = payload.items[0]!;
    const options = normalizeRequestOptions(item.options, row.mode === "follow_up" ? "continue" : "complete");
    const result = await createServiceRequestSuccessor({ actor, parentId: row.parentId, mode: row.mode as "follow_up" | "answer", content: item.content, summary: item.summary, ruleIds: item.ruleIds,
      kind: item.ruleIds[0]!, representativeVersionId: row.representativeVersionId, options, reply: row.reply, idempotencyKey: `preparation:${row.id}`, preserveChainVersion: true }, tx);
    await tx.serviceRequestPreparation.update({ where: { id: row.id }, data: { status: "published", confirmedRevision: row.revision,
      payload: json({ ...payload, items: [{ ...item, ruleIds: result.ruleIds, options }] }), result: json(result) } });
    return result;
  });
}

// Context only. Each service operation still checks registration inside its transaction.
export function hasRegisteredServiceVisitor(id: string | null) {
  return isRegisteredServiceVisitor(prisma, id);
}
