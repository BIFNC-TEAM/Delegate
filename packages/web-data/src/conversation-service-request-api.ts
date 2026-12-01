import { z } from "zod";
import { ServiceRequestError } from "./service-request-contract";
import { normalizeRequestOptions, preparationPayloadSchema, readRequestOptions } from "./conversation-service-request-contract";
import { getServiceRequest, listServiceRequests, resolveServiceRequest, type ServiceRequestActor } from "./service-requests";
import { beginRequestIntake, answerClarification, confirmInitialPreparation, confirmRequestSuccessor, editPreparation, getPreparation, previewRequestSuccessor,
  retryClarification, submitServiceRequestForm, type PreparationContext, type SummarizeRequest } from "./service-request-preparations";
const id = z.string().min(1).max(200);
const key = z.string().min(1).max(100);
const text = z.string().trim().max(8000);
const revision = z.number().int().positive();
const option = z.object({ id: z.string().min(1).max(100), label: z.string().trim().min(1).max(500) }).strict();
const schema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("intake"), key, text: text.min(1) }).strict(),
  z.object({ operation: z.literal("form"), key, items: z.array(z.object({ content: text.min(1), ruleIds: z.array(id).min(1).max(50), options: z.array(option).max(10) }).strict()).min(1).max(100) }).strict(),
  z.object({ operation: z.literal("edit"), id, revision, items: z.array(z.object({ content: text.min(1), options: z.array(option).max(12) }).strict()).min(1).max(100) }).strict(),
  z.object({ operation: z.literal("cancel"), id, revision }).strict(),
  z.object({ operation: z.literal("clarify"), id, revision, key, selectedOptionId: id.optional(), text: text.optional() }).strict(),
  z.object({ operation: z.literal("retry_clarification"), id, revision }).strict(),
  z.object({ operation: z.literal("confirm"), id, revision, text: text.min(1).max(500).optional() }).strict(),
  z.object({ operation: z.literal("preview"), parentId: id, key, selectedOptionId: id.optional(), text: text.optional() }).strict(),
  z.object({ operation: z.literal("select"), id, selectedOptionId: id, text: text.default("") }).strict(),
]);
export async function executeConversationRequestOperation(input: { actor: ServiceRequestActor; context?: PreparationContext;
  summarize: SummarizeRequest; generateOptions: (q: string) => Promise<Array<{ id: string; label: string }>> }, value: unknown) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ServiceRequestError("invalid_operation", 400);
  const op = parsed.data;
  if (op.operation === "preview") return previewRequestSuccessor(input.actor, op, input.summarize, input.generateOptions);
  if (op.operation === "edit" || op.operation === "cancel") return editPreparation(input.actor, { ...op, ...(op.operation === "cancel" ? { cancel: true } : {}) });
  if (op.operation === "select") {
    const parent = await getServiceRequest(input.actor, op.id);
    const selected = readRequestOptions(parent.options, parent.direction).find(o => o.id === op.selectedOptionId);
    if (!selected || !["accept", "reject", "complete"].includes(selected.action)) throw new ServiceRequestError("invalid_option", 400);
    return resolveServiceRequest(input.actor, op.id, selected.action === "reject" ? "rejected" : "accepted", op.text, op.selectedOptionId);
  }
  if (op.operation === "confirm") {
    const row = await getPreparation(input.actor, op.id);
    if (row.mode !== "initial") return confirmRequestSuccessor(input.actor, op);
    if (!input.context) throw new ServiceRequestError("visitor_context_required", 400);
    return confirmInitialPreparation(input.context, op);
  }
  if (!input.context) throw new ServiceRequestError("visitor_context_required", 400);
  if (op.operation === "intake") return beginRequestIntake(input.context, op);
  if (op.operation === "clarify") return answerClarification(input.context, op);
  if (op.operation === "retry_clarification") return retryClarification(input.context, op);
  // Keep the original option IDs available for exact replay of older submissions.
  return submitServiceRequestForm(input.context, { key: op.key, payload: preparationPayloadSchema.parse({ items: op.items.map((item, index) => ({ ...item, itemId: String(index + 1), summary: item.content.slice(0, 2000), options: normalizeRequestOptions(item.options, "complete", "legacy") })) }) });
}

/** Both workflow adapters share the same bounded page contract. Target reads
 * return neighbors so chain navigation does not depend on a loaded list page. */
export async function queryWorkflowRequests(actor: ServiceRequestActor, params: URLSearchParams) {
  const target = params.get("id");
  if (target) {
    const row = await getServiceRequest(actor, target);
    const { prisma } = await import("./prisma");
    const child = await prisma.serviceRequest.findUnique({ where: { parentId: row.id }, select: { id: true } });
    const ids = [row.parentId, row.id, child?.id].filter((id): id is string => Boolean(id));
    const items = await Promise.all(ids.map(id => getServiceRequest(actor, id)));
    return { items, nextCursor: null };
  }
  const limit = Number(params.get("limit") ?? 100);
  const status = params.get("status");
  const box = params.get("box");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100
    || status && !["pending", "accepted", "rejected", "completed", "disabled"].includes(status)
    || box && !["received", "sent", "all"].includes(box)) throw new ServiceRequestError("invalid_query", 400);
  return listServiceRequests(actor, { limit, ...(status ? { status } : {}), ...(box ? { box: box as "received" | "sent" | "all" } : {}),
    ...(params.get("cursor") ? { cursor: params.get("cursor")! } : {}) });
}
