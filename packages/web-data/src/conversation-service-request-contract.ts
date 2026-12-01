import { z } from "zod";
import { ServiceRequestError, serviceRequestItemSchema } from "./service-request-contract";

export const requestOptionSchema = z.object({
  id: z.string().trim().min(1).max(100), label: z.string().trim().min(1).max(500),
  action: z.enum(["accept", "reject", "complete", "continue", "other"]),
}).strict();
export type RequestOption = z.infer<typeof requestOptionSchema>;
const otherPattern = /^(其他|其它|other)$/i;
const legacyRejectPattern = /^(拒绝|不接受|不同意|不批准|reject|decline)$/i;
const additionalRejectPattern = /^(无法接受|不能接受|无法同意|不能同意|不予批准|无法批准|不能批准|cannot accept|can't accept|can’t accept|do not accept|cannot agree|do not agree|cannot approve|do not approve)$/i;
/** Reserved semantics are host-owned; matching is exact after normalization, never model inference. */
export function normalizeRequestOptions(value: unknown, ordinary: "accept" | "complete" | "continue" = "complete", version: "current" | "legacy" = "current"): RequestOption[] {
  const labels = z.array(z.object({ id: z.string().trim().min(1).max(100), label: z.string().trim().min(1).max(500), action: z.string().optional() }).strict()).max(12).safeParse(value);
  if (!labels.success) throw new ServiceRequestError("invalid_options", 400);
  const result: RequestOption[] = [];
  for (const entry of labels.data) {
    const label = entry.label.normalize("NFKC").trim();
    const rejectLabel = version === "legacy" ? label : label.replace(/[。.!]+$/u, "").trimEnd();
    if (otherPattern.test(label) || legacyRejectPattern.test(rejectLabel)
      || (version === "current" && additionalRejectPattern.test(rejectLabel)) || ["other", "reject"].includes(entry.id)) continue;
    result.push({ id: entry.id, label: entry.label, action: ordinary });
  }
  if (result.length > 10) throw new ServiceRequestError("invalid_options", 400);
  if (new Set(result.map(o => o.id)).size !== result.length || new Set(result.map(o => o.label.normalize("NFKC").trim().toLowerCase())).size !== result.length) throw new ServiceRequestError("duplicate_options", 400);
  return [...result, { id: "reject", label: "拒绝", action: "reject" }, { id: "other", label: "其他", action: "other" }];
}
export function readRequestOptions(value: unknown, direction: string): RequestOption[] {
  const parsed = z.array(requestOptionSchema).safeParse(value);
  if (parsed.success && parsed.data.length) return parsed.data;
  if (direction === "owner_to_visitor") return normalizeRequestOptions(value ?? [], "continue", "legacy");
  return [{ id: "accept", label: "同意", action: "complete" }, { id: "reject", label: "拒绝", action: "reject" }, { id: "other", label: "其他", action: "other" }];
}
export const preparedItemSchema = serviceRequestItemSchema.extend({ options: z.array(requestOptionSchema).max(12) });
export const clarificationChoiceSchema = z.object({ id: z.string().min(1).max(100), label: z.string().trim().min(1).max(500), requiresText: z.boolean().optional(), inputPlaceholder: z.string().trim().max(500).optional() }).strict();
export const preparationPayloadSchema = z.object({
  items: z.array(preparedItemSchema).min(1).max(100),
  question: z.string().trim().min(1).max(2000).optional(),
  choices: z.array(clarificationChoiceSchema).max(10).optional(),
  awaitingAgent: z.boolean().optional(),
  answerMessageId: z.string().optional(),
  answers: z.array(z.object({ question: z.string(), answer: z.string() })).max(30).optional(),
}).strict();
export type PreparationPayload = z.infer<typeof preparationPayloadSchema>;
export type RequestInteraction = {
  version: 1; type: "intake" | "clarification" | "draft" | "clarification_answer" | "confirmation" | "request" | "reply";
  preparationId?: string | undefined; revision?: number | undefined; requestId?: string | undefined; parentId?: string | null | undefined;
  question?: string | undefined; choices?: Array<z.infer<typeof clarificationChoiceSchema>> | undefined; text?: string | undefined;
};
export function readRequestInteraction(value: unknown): RequestInteraction | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const parsed = z.object({ version: z.literal(1), type: z.enum(["intake", "clarification", "draft", "clarification_answer", "confirmation", "request", "reply"]),
    preparationId: z.string().optional(), revision: z.number().int().positive().optional(), requestId: z.string().optional(), parentId: z.string().nullable().optional(),
    question: z.string().optional(), choices: z.array(clarificationChoiceSchema).optional(), text: z.string().optional(),
  }).strict().safeParse((value as Record<string, unknown>).serviceRequest);
  return parsed.success ? parsed.data : null;
}

export function requestInteractionDisplayText(text: string, interaction: RequestInteraction | null, preparation?: { status: string; revision: number }, request?: { direction: string; parentId: string | null }): string {
  if (interaction?.type === "draft" && preparation) {
    if (preparation.status === "published") return "这份申请草稿已确认并提交，无需再次确认。";
    if (preparation.status === "canceled") return "这份申请草稿已取消。";
    if (preparation.revision !== interaction.revision) return "这份草稿已更新，请查看最新版本。";
  }
  if (interaction?.type === "request" && request?.direction === "visitor_to_owner") return request.parentId
    ? "补充后的申请已提交给 owner，提交步骤已完成，无需再次确认。"
    : "申请已提交给 owner，提交步骤已完成，无需再次确认。";
  return text;
}
