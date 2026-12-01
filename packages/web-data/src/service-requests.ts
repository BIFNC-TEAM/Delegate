import { runServiceRequestTransaction } from "./service-request-transaction";
import { createHash } from "node:crypto";
import { Prisma, type ServiceRequest } from "@prisma/client";
import { readRequestOptions, normalizeRequestOptions, type RequestOption } from "./conversation-service-request-contract";
import { writeRequestEvent } from "./service-request-events";
import { prisma } from "./prisma";
import { withServiceRequestPartyNames } from "./service-request-visitor-names";
import { requireRegisteredServiceVisitor } from "./service-visitor-auth";
import { ServiceRequestError, publishedServiceBoundariesSchema, resolveServiceBoundaryAction, serviceRequestItemSchema } from "./service-request-contract";

// Constructed only by authenticated host adapters, never from model arguments.
export type ServiceRequestActor =
  | { role: "owner"; ownerId: string; representativeId: string }
  | { role: "visitor"; contactId: string; audienceIdentityId: string | null; representativeId: string };
type Tx = Prisma.TransactionClient;
const json = (value: unknown) => value as Prisma.InputJsonValue;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export async function authorizeServiceRequestActor(tx: Tx, actor: ServiceRequestActor) {
  const representative = await tx.representative.findUnique({ where: { id: actor.representativeId }, select: { ownerId: true } });
  if (!representative || (actor.role === "owner" && representative.ownerId !== actor.ownerId)) throw new ServiceRequestError("forbidden", 403);
}
async function requireRegisteredVisitor(tx: Tx, actor: ServiceRequestActor) {
  if (actor.role !== "visitor") return;
  await requireRegisteredServiceVisitor(tx, actor.audienceIdentityId);
}
function visible(actor: ServiceRequestActor): Prisma.ServiceRequestWhereInput {
  return actor.role === "owner"
    ? { ownerId: actor.ownerId, ...(actor.representativeId ? { representativeId: actor.representativeId } : {}) }
    : { representativeId: actor.representativeId, ...(actor.audienceIdentityId
      ? { audienceIdentityId: actor.audienceIdentityId } : { contactId: actor.contactId, audienceIdentityId: null }) };
}
async function get(tx: Tx, actor: ServiceRequestActor, id: string) {
  if (actor.role === "visitor") await authorizeServiceRequestActor(tx, actor);
  const row = await tx.serviceRequest.findFirst({ where: { ...visible(actor), id } });
  if (!row) throw new ServiceRequestError("not_found", 404);
  return row;
}
function recipient(actor: ServiceRequestActor, row: ServiceRequest) {
  return actor.role === "owner" ? row.direction === "visitor_to_owner" : row.direction === "owner_to_visitor";
}
export async function getServiceRequest(actor: ServiceRequestActor, id: string) {
  return prisma.$transaction(async tx => {
    const row = await get(tx, actor, id);
    const notification = await tx.serviceRequestNotification.findUnique({ where: { requestId: row.id } });
    const message = notification?.messageId ? await tx.message.findUnique({ where: { id: notification.messageId }, select: { deliveryStatus: true } }) : null;
    const [named] = await withServiceRequestPartyNames(tx, [row]);
    return { ...named!, notification: notification ? { status: message?.deliveryStatus?.toLowerCase() ?? notification.status, preparationStatus: notification.status } : null };
  });
}
/** Routing hints only; full business content must still be read through authorized tools. */
export async function readPendingServiceRequestFollowUps(actor: ServiceRequestActor, conversationId: string) {
  if (actor.role !== "visitor") throw new ServiceRequestError("forbidden", 403);
  return prisma.$transaction(async tx => {
    await authorizeServiceRequestActor(tx, actor);
    const conversation = await tx.conversation.findFirst({ where: { id: conversationId,
      representativeId: actor.representativeId, contactId: actor.contactId, audienceIdentityId: actor.audienceIdentityId }, select: { id: true } });
    if (!conversation) throw new ServiceRequestError("forbidden", 403);
    const rows = await tx.serviceRequest.findMany({ where: { ...visible(actor), conversationId,
      direction: "owner_to_visitor", status: "pending" }, select: { id: true, parentId: true, content: true, parent: { select: { summary: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 6 });
    return { items: rows.slice(0, 5).map(row => ({ id: row.id, parentId: row.parentId,
      question: row.content.slice(0, 256), originalSummary: (row.parent?.summary ?? "").slice(0, 256),
      truncated: row.content.length > 256 || (row.parent?.summary.length ?? 0) > 256 })), hasMore: rows.length > 5 };
  });
}
/** Check uniqueness over the entire authorized pending set, including hints
 * omitted from the bounded prompt. Return at most one ID, never full records. */
export async function resolvePendingServiceRequestFollowUpQuote(actor: ServiceRequestActor, conversationId: string, quote: string) {
  if (actor.role !== "visitor" || !quote || quote.length > 500) throw new ServiceRequestError("invalid_target_quote", 400);
  return prisma.$transaction(async tx => {
    await authorizeServiceRequestActor(tx, actor);
    const conversation = await tx.conversation.findFirst({ where: { id: conversationId,
      representativeId: actor.representativeId, contactId: actor.contactId, audienceIdentityId: actor.audienceIdentityId }, select: { id: true } });
    if (!conversation) throw new ServiceRequestError("forbidden", 403);
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT s.id FROM "ServiceRequest" s JOIN "ServiceRequest" p ON p.id = s."parentId"
      WHERE s."conversationId" = ${conversationId} AND s."representativeId" = ${actor.representativeId}
        AND s."contactId" = ${actor.contactId} AND s."audienceIdentityId" IS NOT DISTINCT FROM ${actor.audienceIdentityId}
        AND s.direction = 'owner_to_visitor' AND s.status = 'pending'
        AND (strpos(lower(regexp_replace(normalize(s.content, NFKC), '\\s+', '', 'g')), ${quote}) > 0
          OR strpos(lower(regexp_replace(normalize(p.summary, NFKC), '\\s+', '', 'g')), ${quote}) > 0)
      LIMIT 2`;
    return rows.length === 1 ? rows[0]!.id : null;
  });
}
/** Initial applications use current policy even while a human episode stays
 * pinned. Hold the publication pointer stable until this transaction commits. */
export async function currentServiceRequestVersion(tx: Tx, representativeId: string) {
  await tx.$queryRaw`SELECT id FROM "Representative" WHERE id = ${representativeId} FOR SHARE`;
  const representative = await tx.representative.findUnique({ where: { id: representativeId }, select: { activeVersionId: true } });
  const version = representative?.activeVersionId ? await tx.representativeVersion.findFirst({ where: { id: representative.activeVersionId, representativeId } }) : null;
  if (!version) throw new ServiceRequestError("representative_unavailable", 409);
  return version;
}
export async function createServiceRequest(input: {
  actor: ServiceRequestActor; conversationId: string; representativeVersionId: string;
  kind: string; content: string; summary: string; ruleIds: string[]; idempotencyKey: string; options?: RequestOption[] | undefined;
}, transaction?: Tx) {
  if (input.actor.role !== "visitor") throw new ServiceRequestError("forbidden", 403);
  const write = async (tx: Tx) => {
    await authorizeServiceRequestActor(tx, input.actor);
    await requireRegisteredVisitor(tx, input.actor);
    const conversation = await tx.conversation.findFirst({ where: {
      id: input.conversationId, representativeId: input.actor.representativeId,
      contactId: input.actor.role === "visitor" ? input.actor.contactId : "",
      audienceIdentityId: input.actor.role === "visitor" ? input.actor.audienceIdentityId : null,
    } });
    if (!conversation) throw new ServiceRequestError("forbidden", 403);
    const item = serviceRequestItemSchema.omit({ itemId: true }).safeParse({ content: input.content, summary: input.summary, ruleIds: input.ruleIds });
    if (!item.success || !input.idempotencyKey || input.idempotencyKey.length > 250) throw new ServiceRequestError("invalid_request", 400);
    const prior = await tx.serviceRequest.findUnique({ where: { conversationId_idempotencyKey: { conversationId: input.conversationId, idempotencyKey: input.idempotencyKey } } });
    if (prior) {
      if (prior.payloadHash !== hash([input.kind, input.content, input.summary, input.ruleIds, prior.representativeVersionId, input.options ?? null])) throw new ServiceRequestError("idempotency_conflict", 409);
      return prior;
    }
    const version = await currentServiceRequestVersion(tx, input.actor.representativeId);
    const snapshot = version.snapshot as { knowledge?: { serviceBoundaries?: unknown } };
    const rules = publishedServiceBoundariesSchema.safeParse(snapshot.knowledge?.serviceBoundaries);
    if (!rules.success || input.ruleIds.some(id => !rules.data.boundaries.some(rule => rule.id === id)) || resolveServiceBoundaryAction(rules.data, input.ruleIds) !== "approve") throw new ServiceRequestError("request_not_permitted", 403);
    const owner = await tx.representative.findUniqueOrThrow({ where: { id: input.actor.representativeId }, select: { ownerId: true } });
    const payloadHash = hash([input.kind, input.content, input.summary, input.ruleIds, version.id, input.options ?? null]);
    const row = await tx.serviceRequest.upsert({
      where: { conversationId_idempotencyKey: { conversationId: input.conversationId, idempotencyKey: input.idempotencyKey } },
      update: {},
      create: { ownerId: owner.ownerId, representativeId: input.actor.representativeId, conversationId: input.conversationId,
        contactId: conversation.contactId, audienceIdentityId: conversation.audienceIdentityId,
        representativeVersionId: version.id, direction: "visitor_to_owner", kind: input.kind,
        content: input.content, summary: input.summary, ruleIds: input.ruleIds, options: json(input.options ?? readRequestOptions([], "visitor_to_owner")),
        idempotencyKey: input.idempotencyKey, payloadHash },
    });
    if (row.payloadHash !== payloadHash) throw new ServiceRequestError("idempotency_conflict", 409);
    await writeRequestEvent(tx, row, `你的申请已提交，等待owner回复：${row.summary}`);
    return row;
  };
  return transaction ? write(transaction) : runServiceRequestTransaction(write);
}
export async function resolveServiceRequest(actor: ServiceRequestActor, id: string, action: "accepted" | "rejected" | "withdraw", text = "", selectedOptionId?: string, transaction?: Tx) {
  const write = async (tx: Tx) => {
    await requireRegisteredVisitor(tx, actor);
    const row = await get(tx, actor, id);
    const withdrawing = action === "withdraw";
    if (withdrawing ? recipient(actor, row) : !recipient(actor, row) || (actor.role !== "owner" && action !== "rejected")) throw new ServiceRequestError("forbidden", 403);
    if (row.status !== "pending") throw new ServiceRequestError("state_conflict", 409);
    const selected = selectedOptionId ? readRequestOptions(row.options, row.direction).find(o => o.id === selectedOptionId) : undefined;
    if (selectedOptionId && (!selected || !["accept", "reject", "complete"].includes(selected.action))) throw new ServiceRequestError("invalid_option", 400);
    const state = selected ? selected.action === "reject" ? "rejected" : "completed" : action;
    const result = await tx.serviceRequest.updateMany({ where: { id, status: "pending" }, data: {
      status: withdrawing ? "disabled" : state, disabledReason: withdrawing ? "withdrawn" : null,
      resolvedAt: new Date(), ...(withdrawing ? {} : { reply: { action: state, text, ...(selected ? { selectedOptionId: selected.id, selectedOptionLabel: selected.label } : {}) } }),
    } });
    if (result.count !== 1) throw new ServiceRequestError("state_conflict", 409);
    if (!withdrawing && row.direction === "visitor_to_owner") await tx.serviceRequestNotification.create({ data: { requestId: row.id, conversationId: row.conversationId, text: `你的服务申请（${row.summary.slice(0, 80)}）：${state === "completed" ? `已选择${selected?.label ?? "普通选项"}` : state === "accepted" ? "owner已接受" : "接收方已拒绝"}${text ? `。${text}` : ""}` } });
    const updated = await tx.serviceRequest.findUniqueOrThrow({ where: { id } });
    if (!withdrawing) await writeRequestEvent(tx, updated, `申请处理结果：${selected?.label ?? (action === "accepted" ? "同意" : "拒绝")}。${text}`);
    return { ...updated, notification: withdrawing ? null : { status: "pending" } };
  };
  return transaction ? write(transaction) : runServiceRequestTransaction(write);
}
export async function createServiceRequestSuccessor(input: {
  actor: ServiceRequestActor; parentId: string; mode: "follow_up" | "answer" | "replace";
  content: string; summary: string; ruleIds: string[]; kind: string; representativeVersionId: string;
  options: Array<{ id: string; label: string; action?: string }>; reply: unknown; idempotencyKey: string;
  generateOptions?: (question: string) => Promise<Array<{ id: string; label: string }>>;
  preserveChainVersion?: boolean;
}, transaction?: Tx) {
  // Generate outside the write transaction, and never regenerate for an existing successor.
  if (input.mode === "follow_up" && input.generateOptions) {
    const parent = await prisma.$transaction(tx => get(tx, input.actor, input.parentId));
    if (input.actor.role !== "owner" || !recipient(input.actor, parent)) throw new ServiceRequestError("forbidden", 403);
    const existing = await prisma.serviceRequest.findUnique({ where: { parentId: input.parentId } });
    if (!existing) input = { ...input, options: [...(await input.generateOptions(input.content)).filter(option => option.id !== "other"), { id: "other", label: "其他" }] };
  }
  const write = async (tx: Tx) => {
    await requireRegisteredVisitor(tx, input.actor);
    if (!input.idempotencyKey || input.idempotencyKey.length > 250) throw new ServiceRequestError("invalid_request", 400);
    // Serialize successors before reading their idempotency record. A retry
    // waiting here must see the successor committed by the winning transaction.
    await tx.$queryRaw`SELECT id FROM "ServiceRequest" WHERE id = ${input.parentId} FOR UPDATE`;
    const parent = await get(tx, input.actor, input.parentId);
    const payloadHash = hash([input.mode, input.content, input.summary, input.ruleIds, input.kind, input.representativeVersionId, ...(input.mode === "follow_up" ? [] : [input.options]), input.reply]);
    const prior = await tx.serviceRequest.findUnique({ where: { parentId: parent.id } });
    if (prior && prior.idempotencyKey === input.idempotencyKey) {
      if (prior.payloadHash !== payloadHash) throw new ServiceRequestError("idempotency_conflict", 409);
      return prior;
    }
    if (parent.status !== "pending") throw new ServiceRequestError("state_conflict", 409);
    const canReceive = recipient(input.actor, parent);
    if (input.mode === "follow_up" ? input.actor.role !== "owner" || !canReceive
      : input.mode === "answer" ? input.actor.role !== "visitor" || !canReceive
      : canReceive || input.actor.role !== "visitor") throw new ServiceRequestError("forbidden", 403);
    const version = await tx.representativeVersion.findFirst({ where: { id: input.representativeVersionId, representativeId: parent.representativeId } });
    if (!version) throw new ServiceRequestError("invalid_version", 400);
    if (!input.content.trim() || input.content.length > 8000 || !input.summary.trim() || input.summary.length > 2000) throw new ServiceRequestError("invalid_request", 400);
    const kind = input.mode === "replace" ? input.kind : parent.kind;
    const ruleIds = input.mode === "replace" ? input.ruleIds : serviceRequestItemSchema.shape.ruleIds.parse(parent.ruleIds);
    if (input.mode !== "follow_up") {
      const conversation = await tx.conversation.findUniqueOrThrow({ where: { id: parent.conversationId } });
      const episode = conversation.activeEpisodeId ? await tx.conversationEpisode.findUnique({ where: { id: conversation.activeEpisodeId } }) : null;
      if (input.preserveChainVersion ? version.id !== parent.representativeVersionId : episode?.representativeVersionId !== version.id) throw new ServiceRequestError("version_conflict", 409);
      const rules = publishedServiceBoundariesSchema.safeParse((version.snapshot as { knowledge?: { serviceBoundaries?: unknown } }).knowledge?.serviceBoundaries);
      if (!rules.success || ruleIds.some(id => !rules.data.boundaries.some(rule => rule.id === id)) || resolveServiceBoundaryAction(rules.data, ruleIds) !== "approve") throw new ServiceRequestError("request_not_permitted", 403);
    }

    const result = await tx.serviceRequest.updateMany({ where: { id: parent.id, status: "pending" }, data: {
      status: "disabled", disabledReason: input.mode === "replace" ? "superseded" : "follow_up", resolvedAt: new Date(),
      ...(input.mode === "replace" ? {} : { reply: json(input.reply) }),
    } });
    if (result.count !== 1) throw new ServiceRequestError("state_conflict", 409);
    const successor = await tx.serviceRequest.create({ data: {
      ownerId: parent.ownerId, representativeId: parent.representativeId, conversationId: parent.conversationId, contactId: parent.contactId,
      audienceIdentityId: parent.audienceIdentityId, representativeVersionId: input.representativeVersionId,
      direction: input.mode === "follow_up" ? "owner_to_visitor" : "visitor_to_owner", parentId: parent.id,
      kind, content: input.content, summary: input.summary, ruleIds,
      options: json(input.mode === "follow_up" ? normalizeRequestOptions(input.options, "continue") : input.options.length ? input.options : readRequestOptions([], "visitor_to_owner")), idempotencyKey: input.idempotencyKey, payloadHash,
    } });
    if (input.mode === "follow_up") await tx.serviceRequestNotification.create({ data: { requestId: successor.id, conversationId: parent.conversationId,
      text: `owner请求补充信息：${input.content}\n${input.options.map(option => `${option.id}: ${option.label}`).join("\n")}` } });
    await writeRequestEvent(tx, successor, input.mode === "follow_up" ? `owner请求补充信息：${successor.content}` : "补充后的申请已提交给 owner，提交步骤已完成，无需再次确认。");
    return { ...successor, notification: input.mode === "follow_up" ? { status: "pending" } : null };
  };
  return transaction ? write(transaction) : runServiceRequestTransaction(write);
}
export async function listServiceRequests(actor: ServiceRequestActor, input: {
  box?: "sent" | "received" | "all"; contactId?: string; kind?: string; status?: string;
  from?: Date; to?: Date; ascending?: boolean; cursor?: string; limit?: number;
} = {}) {
  const limit = Math.max(1, Math.min(input.limit ?? 25, 100));
  const from = input.from ?? new Date(Date.now() - 365 * 86400000);
  const to = input.to ?? new Date();
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from > to) throw new ServiceRequestError("invalid_time_range", 400);
  return prisma.$transaction(async tx => {
    if (actor.role === "visitor") await authorizeServiceRequestActor(tx, actor);
    const sentDirection = actor.role === "owner" ? "owner_to_visitor" : "visitor_to_owner";
    const direction = input.box && input.box !== "all" ? (input.box === "sent" ? sentDirection : sentDirection === "visitor_to_owner" ? "owner_to_visitor" : "visitor_to_owner") : undefined;
    const where: Prisma.ServiceRequestWhereInput = { ...visible(actor),
      ...(input.contactId ? { AND: [{ contactId: input.contactId }] } : {}),
      ...(direction ? { direction } : {}), ...(input.kind ? { kind: input.kind } : {}), ...(input.status ? { status: input.status } : {}),
      createdAt: { gte: from, lte: to } };
    if (input.cursor && !await tx.serviceRequest.findFirst({ where: { ...where, id: input.cursor } })) throw new ServiceRequestError("invalid_cursor", 400);
    const order = input.ascending ? "asc" : "desc";
    const rows = await tx.serviceRequest.findMany({ where, orderBy: [{ createdAt: order }, { id: order }], take: limit + 1,
      ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}) });
    const named = await withServiceRequestPartyNames(tx, rows.slice(0, limit));
    return { items: named, nextCursor: rows.length > limit ? rows[limit - 1]!.id : null };
  });
}
export async function getServiceRequestChain(actor: ServiceRequestActor, id: string, offset = 0, limit = 25, includeDirections = false) {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new ServiceRequestError("invalid_pagination", 400);
  return prisma.$transaction(async tx => {
    // Recursive SQL is fixed by the host, never model/user-provided SQL.
    const root = await get(tx, actor, id);
    const rows = await tx.$queryRaw<Array<{ id: string; parentId: string | null; direction: string; content: string; reply: Prisma.JsonValue | null; depth: number }>>`
      WITH RECURSIVE chain AS (
        SELECT id, "parentId", direction, content, reply, 0 AS depth FROM "ServiceRequest" WHERE id = ${id}
        UNION ALL SELECT p.id, p."parentId", p.direction, p.content, p.reply, c.depth + 1
        FROM "ServiceRequest" p JOIN chain c ON p.id = c."parentId"
        WHERE p."representativeId" = ${root.representativeId} AND p."ownerId" = ${root.ownerId}
      ) SELECT * FROM chain ORDER BY depth DESC OFFSET ${offset} LIMIT ${limit + 1}`;
    // Preserve the public c007 chain projection. The summary host explicitly
    // opts in to trusted role evidence; it is not chosen by model parameters.
    return { items: rows.slice(0, limit).map(({ depth: _depth, direction, ...row }) => includeDirections ? { ...row, direction } : row), nextOffset: rows.length > limit ? offset + limit : null };
  });
}

export async function getServiceRequestOwnerActor(slug: string, ownerId: string): Promise<ServiceRequestActor> {
  const representative = await prisma.representative.findFirst({ where: { slug }, select: { id: true, ownerId: true } });
  if (!representative) throw new ServiceRequestError("not_found", 404);
  if (representative.ownerId !== ownerId && !await prisma.serviceRequest.findFirst({ where: { representativeId: representative.id, ownerId } })) throw new ServiceRequestError("forbidden", 403);
  return { role: "owner", ownerId, representativeId: representative.id };
}
export async function getServiceRequestVisitorContext(slug: string, audienceIdentityId: string, conversationId: string) {
  const conversation = await prisma.conversation.findFirst({ where: {
    id: conversationId, audienceIdentityId, representative: { slug },
  }, include: { representative: { select: { id: true } }, episodes: false } });
  if (!conversation) throw new ServiceRequestError("not_found", 404);
  const episode = conversation.activeEpisodeId ? await prisma.conversationEpisode.findUnique({ where: { id: conversation.activeEpisodeId } }) : null;

  return { actor: { role: "visitor" as const, representativeId: conversation.representativeId, contactId: conversation.contactId,
    audienceIdentityId }, conversationId: conversation.id, ...(episode?.representativeVersionId ? { representativeVersionId: episode.representativeVersionId } : {}) };
}
export async function setServiceBoundaryDraft(actor: ServiceRequestActor, value: unknown) {
  if (actor.role !== "owner") throw new ServiceRequestError("forbidden", 403);
  const parsed = publishedServiceBoundariesSchema.safeParse(value);
  if (!parsed.success) throw new ServiceRequestError("invalid_rules", 400);
  return prisma.$transaction(async tx => {
    await authorizeServiceRequestActor(tx, actor);
    const representative = await tx.representative.findUniqueOrThrow({ where: { id: actor.representativeId }, select: { roleSummary: true } });
    return tx.knowledgePack.upsert({ where: { representativeId: actor.representativeId },
      update: { serviceBoundaries: json(parsed.data) },
      create: { representativeId: actor.representativeId, identitySummary: representative.roleSummary, faq: [], materials: [], policies: [], serviceBoundaries: json(parsed.data) },
      select: { serviceBoundaries: true } });
  });
}

export async function createServiceRequestBatch(context: {
  actor: ServiceRequestActor; conversationId: string; representativeVersionId: string;
}, value: unknown, transaction?: Tx, itemOptions?: Record<string, RequestOption[]>,
  legacyReplayOptions?: () => Record<string, RequestOption[]> | undefined) {
  const { validateServiceRequestBatch } = await import("./service-request-contract");
  const batch = validateServiceRequestBatch(value);
  const write = async (tx: Tx) => {
    await authorizeServiceRequestActor(tx, context.actor);
    if (context.actor.role !== "visitor") throw new ServiceRequestError("forbidden", 403);
    await requireRegisteredVisitor(tx, context.actor);
    const message = await tx.message.findFirst({ where: { id: batch.messageId, conversationId: context.conversationId, senderType: "AUDIENCE",
      conversation: { representativeId: context.actor.representativeId, contactId: context.actor.contactId, audienceIdentityId: context.actor.audienceIdentityId } } });
    if (!message) throw new ServiceRequestError("invalid_source_message", 403);
    let options = itemOptions;
    let payloadHash = hash([batch, options ?? null]);
    const prior = await tx.serviceRequestBatch.findUnique({ where: { messageId: batch.messageId } });
    if (prior && prior.payloadHash !== payloadHash) {
      const legacyOptions = legacyReplayOptions?.();
      if (!legacyOptions || hash([batch, legacyOptions]) !== prior.payloadHash) throw new ServiceRequestError("batch_manifest_conflict", 409);
      options = legacyOptions;
      payloadHash = prior.payloadHash;
    }
    if (!prior) {
      const version = await currentServiceRequestVersion(tx, context.actor.representativeId);
      const rules = publishedServiceBoundariesSchema.safeParse((version.snapshot as { knowledge?: { serviceBoundaries?: unknown } }).knowledge?.serviceBoundaries);
      if (!rules.success || batch.items.some(item => item.ruleIds.some(id => !rules.data.boundaries.some(rule => rule.id === id)) || resolveServiceBoundaryAction(rules.data, item.ruleIds) !== "approve")) throw new ServiceRequestError("request_not_permitted", 403);
    }
    const reservation = await tx.serviceRequestBatch.upsert({ where: { messageId: batch.messageId }, update: {},
      create: { id: hash([context.conversationId, batch.messageId]), conversationId: context.conversationId, messageId: batch.messageId, payloadHash } });
    if (reservation.payloadHash !== payloadHash) throw new ServiceRequestError("batch_manifest_conflict", 409);
    const results = [];
    for (const item of batch.items) {
      const request = await createServiceRequest({ ...context, ...item, options: options?.[item.itemId], kind: item.ruleIds[0]!, idempotencyKey: `${batch.messageId}:${item.itemId}` }, tx);
      results.push({ itemId: item.itemId, status: "created", request });
    }
    return { results };
  };
  return transaction ? write(transaction) : runServiceRequestTransaction(write);
}

export async function readPublishedServiceBoundaries(representativeId: string, versionId: string) {
  const version = await prisma.representativeVersion.findFirst({ where: { id: versionId, representativeId } });
  const value = (version?.snapshot as { knowledge?: { serviceBoundaries?: unknown } } | null)?.knowledge?.serviceBoundaries;
  if (value === undefined) return null;
  const parsed = publishedServiceBoundariesSchema.safeParse(value);
  if (!parsed.success) throw new ServiceRequestError("invalid_published_rules", 409);
  return parsed.data;
}

export async function getServiceBoundaryDraft(actor: ServiceRequestActor) {
  if (actor.role !== "owner") throw new ServiceRequestError("forbidden", 403);
  return prisma.$transaction(async tx => {
    await authorizeServiceRequestActor(tx, actor);
    const pack = await tx.knowledgePack.findUnique({ where: { representativeId: actor.representativeId }, select: { serviceBoundaries: true } });
    return { serviceBoundaries: pack?.serviceBoundaries ?? null };
  });
}
