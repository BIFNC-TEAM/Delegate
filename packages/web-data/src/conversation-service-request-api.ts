import { ServiceRequestError } from "./service-request-contract";
import { normalizeRequestOptions, parseConversationRequestOperation, preparationPayloadSchema, readRequestOptions, type ConversationRequestOperation } from "./conversation-service-request-contract";
import { getServiceRequest, listServiceRequests, resolveServiceRequest, type ServiceRequestActor } from "./service-requests";
import { beginRequestIntake, answerClarification, confirmInitialPreparation, confirmRequestSuccessor, editPreparation, getPreparation, previewRequestSuccessor,
  retryClarification, submitServiceRequestForm, type PreparationContext, type SummarizeRequest } from "./service-request-preparations";
type OperationInput = {
  actor: ServiceRequestActor;
  context?: PreparationContext;
  summarize: SummarizeRequest;
  generateOptions: (q: string) => Promise<Array<{ id: string; label: string }>>;
};

export async function executeConversationRequestOperation(input: OperationInput, value: unknown) {
  return executeParsedConversationRequestOperation(input, parseConversationRequestOperation(value));
}

export async function executeParsedConversationRequestOperation(input: OperationInput, op: ConversationRequestOperation) {
  if (op.operation === "preview") return previewRequestSuccessor(input.actor, op, input.summarize, input.generateOptions, input.context?.conversationId);
  if (op.operation === "edit" || op.operation === "cancel") return editPreparation(input.actor, { ...op, ...(op.operation === "cancel" ? { cancel: true } : {}) });
  if (op.operation === "select") {
    const parent = await getServiceRequest(input.actor, op.id);
    const selected = readRequestOptions(parent.options, parent.direction).find(o => o.id === op.selectedOptionId);
    if (!selected || !["accept", "reject", "complete"].includes(selected.action)) throw new ServiceRequestError("invalid_option", 400);
    return resolveServiceRequest(input.actor, op.id, selected.action === "reject" ? "rejected" : "accepted", op.text, op.selectedOptionId);
  }
  if (op.operation === "confirm") {
    const row = await getPreparation(input.actor, op.id);
    if (row.mode !== "initial") return confirmRequestSuccessor(input.actor, op, input.context?.conversationId);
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
