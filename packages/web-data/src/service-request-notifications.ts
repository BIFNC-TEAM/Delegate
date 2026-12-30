import { prisma } from "./prisma";
import { enqueueConversationMessageDeliveryInTransaction } from "./conversation-platform";
import { lockNotificationRequest, notificationKind } from "./service-request-notification-guard";

/** Retries preparation separately from the committed business decision. */
export async function flushServiceRequestNotification(notificationId?: string): Promise<
  { processed: false; status?: never } | { processed: true; status: string }
> {
  const item = await prisma.serviceRequestNotification.findFirst({
    where: { status: "pending", ...(notificationId ? { id: notificationId } : {}), availableAt: { lte: new Date() } },
    orderBy: { createdAt: "asc" },
  });
  if (!item) return { processed: false as const };
  try {
    return await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "ServiceRequestNotification" WHERE id = ${item.id} FOR UPDATE`;
      const current = await tx.serviceRequestNotification.findUniqueOrThrow({ where: { id: item.id } });
      if (current.status !== "pending" || current.availableAt > new Date()) return { processed: false as const };
      const { conversationId, requestId } = current;
      const request = await lockNotificationRequest(tx, requestId, conversationId);
      const conversation = await tx.conversation.findUniqueOrThrow({ where: { id: conversationId } });
      // Web events are already enqueued by writeRequestEvent. Never reset a
      // claimed delivery or bind a late reminder to the visitor's later reply.
      const event = request && conversation.sourceChannel === "web"
        ? await tx.message.findUnique({
            where: { conversationId_clientMessageId: { conversationId,
              clientMessageId: `request:${requestId}:${request.direction === "owner_to_visitor" ? "pending" : request.status}` } },
            select: { id: true, senderType: true, deliveryStatus: true },
          }) : null;
      const existing = event?.senderType === "SYSTEM" ? event : null;
      if (notificationKind(request) === "canceled" && existing?.deliveryStatus !== "SENT") {
        await tx.serviceRequestNotification.update({
          where: { id: current.id }, data: { status: "canceled", attempts: { increment: 1 } },
        });
        return { processed: true as const, status: "canceled" };
      }
      const message = existing ?? await tx.message.create({ data: {
        conversationId, episodeId: conversation.activeEpisodeId,
        senderType: "SYSTEM", contentType: "TEXT", text: current.text, deliveryStatus: "QUEUED",
      } });
      if (!existing) await enqueueConversationMessageDeliveryInTransaction(tx, {
        conversationId, messageId: message.id, deliveryKind: "system_notification",
      });
      await tx.serviceRequestNotification.update({
        where: { id: current.id }, data: { status: "queued", messageId: message.id, attempts: { increment: 1 } },
      });
      return { processed: true as const, status: "queued" };
    });
  } catch {
    const retried = await prisma.serviceRequestNotification.updateMany({
      where: { id: item.id, status: "pending", attempts: item.attempts },
      data: { attempts: { increment: 1 }, availableAt: new Date(Date.now() + Math.min(300000, 1000 * 2 ** Math.min(item.attempts, 8))) },
    });
    return retried.count ? { processed: true as const, status: "retrying" } : { processed: false as const };
  }
}
