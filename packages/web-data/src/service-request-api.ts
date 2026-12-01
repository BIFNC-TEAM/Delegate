import { normalizeRequestOptions, preparationPayloadSchema, readRequestOptions } from "./conversation-service-request-contract";
import { serviceRequestBusinessText } from "@delegate/domain/service-request-content";
import { z } from "zod";
import { ServiceRequestError } from "./service-request-contract";
import { getServiceRequest, getServiceRequestChain,
  getServiceBoundaryDraft, listServiceRequests, resolveServiceRequest, setServiceBoundaryDraft, type ServiceRequestActor } from "./service-requests";
const id = z.string().min(1).max(200);
const text = z.string().max(8000);
const operationSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("resolve"), id, action: z.enum(["accepted", "rejected", "withdraw"]), text: text.default("") }).strict(),
  z.object({ operation: z.literal("configure"), rules: z.unknown() }).strict(),
]);
export async function executeServiceRequestOperation(context: {
  actor: ServiceRequestActor;
}, value: unknown) {
  const parsed = operationSchema.safeParse(value);
  if (!parsed.success) throw new ServiceRequestError("invalid_operation", 400);
  const op = parsed.data;
  if (op.operation === "configure") return setServiceBoundaryDraft(context.actor, op.rules);
  return resolveServiceRequest(context.actor, op.id, op.action, op.text);
}
export async function queryServiceRequestOperation(actor: ServiceRequestActor, params: URLSearchParams) {
  if (params.get("configuration") === "true") return getServiceBoundaryDraft(actor);
  const id = params.get("id");
  if (id) return params.get("chain") === "true"
    ? getServiceRequestChain(actor, id, Number(params.get("offset") ?? 0), Number(params.get("limit") ?? 25))
    : getServiceRequest(actor, id);
  const box = params.get("box");
  const status = params.get("status");
  const limit = Number(params.get("limit") ?? 25);
  if (actor.role === "visitor" && params.has("objectId")) throw new ServiceRequestError("invalid_object", 400);
  if (box && box !== "received" && box !== "sent" && box !== "all" || status && !["pending", "accepted", "rejected", "completed", "disabled"].includes(status)
    || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new ServiceRequestError("invalid_query", 400);
  return listServiceRequests(actor, {
    ...(box ? { box: box as "received" | "sent" | "all" } : {}), ...(status ? { status } : {}), limit,
    ...(actor.role === "owner" && params.get("objectId") ? { contactId: params.get("objectId")! } : {}),
    ...(params.get("kind") ? { kind: params.get("kind")! } : {}),
    ...(params.get("from") ? { from: new Date(params.get("from")!) } : {}),
    ...(params.get("to") ? { to: new Date(params.get("to")!) } : {}),
    ...(params.get("cursor") ? { cursor: params.get("cursor")! } : {}), ascending: params.get("order") === "asc",
  });
}

// Internal identity keys, hashes and idempotency tokens never leave HTTP/tool boundaries.
export function serviceRequestPublicResult(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(serviceRequestPublicResult);
  if (value && typeof value === "object" && "confirmedRevision" in value) {
    const preparation = value as Record<string, unknown>;
    const draft = preparation.status === "draft" ? preparationPayloadSchema.safeParse(preparation.payload) : null;
    value = { ...preparation, expiresAt: null, confirmationPending: preparation.confirmedRevision !== null && preparation.status === "draft" && preparation.publicationState !== "failed",
      ...(draft?.success ? { payload: { ...draft.data, items: draft.data.items.map(item => ({
        ...item, options: normalizeRequestOptions(item.options, preparation.mode === "follow_up" ? "continue" : "complete"),
      })) } } : {}),
    };
  }
  if (value && typeof value === "object" && "direction" in value && "options" in value) {
    const request = value as Record<string, unknown>;
    value = { ...value, options: readRequestOptions((value as { options: unknown }).options, String((value as { direction: unknown }).direction)),
      ...(typeof request.content === "string" ? { displayContent: serviceRequestBusinessText(request.content) } : {}),
      ...(typeof request.summary === "string" ? { displaySummary: serviceRequestBusinessText(request.summary) } : {}) };
  }
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key]) =>
    !["audienceIdentityId", "contactId", "payloadHash", "idempotencyKey", "confirmedRevision", "confirmationMessageId", "answerMessageId"].includes(key)).map(([key, item]) => [key, serviceRequestPublicResult(item)]));
  return value;
}
