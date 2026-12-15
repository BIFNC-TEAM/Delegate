import { z } from "zod";
import { readRequestInteraction } from "./conversation-service-request-contract";

const bindingSchema = z.object({
  preparationId: z.string().min(1),
  revision: z.number().int().positive(),
  answerMessageId: z.string().min(1),
}).strict();
export type ClarificationRetryBinding = z.infer<typeof bindingSchema>;

export function clarificationRetryRunKey(conversationId: string, preparationId: string, previousRevision: number) {
  return `service-request:clarification-retry:${conversationId}:${preparationId}:${previousRevision}`;
}

export function readClarificationRetryBinding(
  run: { conversationId: string; inputMessageId: string; idempotencyKey: string; contextSnapshot: unknown },
  message: { conversationId: string; senderType: string; content: unknown },
) {
  const snapshot = run.contextSnapshot as { clarificationRetry?: unknown } | null;
  const parsed = bindingSchema.safeParse(snapshot?.clarificationRetry);
  if (!parsed.success) return null;
  const binding = parsed.data;
  const original = readRequestInteraction(message.content);
  if (message.conversationId !== run.conversationId || message.senderType !== "AUDIENCE"
    || binding.answerMessageId !== run.inputMessageId
    || run.idempotencyKey !== clarificationRetryRunKey(run.conversationId, binding.preparationId, binding.revision - 1)
    || original?.type !== "clarification_answer" || original.preparationId !== binding.preparationId
    || !original.revision || original.revision >= binding.revision) return null;
  return binding;
}
