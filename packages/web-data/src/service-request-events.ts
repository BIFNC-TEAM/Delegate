import type { Prisma } from "@prisma/client";
import { enqueueConversationMessageDeliveryInTransaction } from "./conversation-platform";
import type { RequestInteraction } from "./conversation-service-request-contract";

export async function writeInteractionMessage(tx: Prisma.TransactionClient, conversationId: string, text: string, interaction: RequestInteraction, senderType: "SYSTEM" | "REPRESENTATIVE" = "SYSTEM", clientMessageId?: string) {
  const conversation = await tx.conversation.findUniqueOrThrow({ where: { id: conversationId } });
  const key = clientMessageId ?? `service:${interaction.type}:${interaction.requestId ?? interaction.preparationId}:${interaction.revision ?? 0}`;
  const existing = await tx.message.findUnique({ where: { conversationId_clientMessageId: { conversationId, clientMessageId: key } } });
  if (existing) return existing;
  const message = await tx.message.create({ data: { conversationId, episodeId: conversation.activeEpisodeId, senderType, contentType: "TEXT", text,
    clientMessageId: key, content: { serviceRequest: interaction } as Prisma.InputJsonValue, deliveryStatus: "QUEUED" } });
  // Invalidate both the inbox list and thread revision for new requests and replies.
  await tx.conversation.update({ where: { id: conversationId }, data: { updatedAt: new Date() } });
  // The Web timeline is local business projection. Legacy private channels keep
  // their separately retried notification adapter; missing delivery bindings
  // must not roll back an otherwise valid application.
  if (conversation.sourceChannel === "web") await enqueueConversationMessageDeliveryInTransaction(tx, { conversationId, messageId: message.id, deliveryKind: "system_notification" });
  return message;
}
export function writeRequestEvent(tx: Prisma.TransactionClient, row: { id: string; parentId: string | null; conversationId: string; status: string }, text: string) {
  return writeInteractionMessage(tx, row.conversationId, text, { version: 1, type: row.status === "pending" ? "request" : "reply", requestId: row.id, parentId: row.parentId }, "SYSTEM", `request:${row.id}:${row.status}`);
}
