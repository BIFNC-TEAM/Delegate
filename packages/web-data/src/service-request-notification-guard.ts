import type { Prisma } from "@prisma/client";

// The request is immutable except for a one-way transition out of pending.
// Serialize this decision with answering, withdrawing and superseding it.
export async function lockNotificationRequest(tx: Prisma.TransactionClient, requestId: string, conversationId: string) {
  const [request] = await tx.$queryRaw<Array<{ direction: string; status: string }>>`
    SELECT direction, status FROM "ServiceRequest"
    WHERE id = ${requestId} AND "conversationId" = ${conversationId}
    FOR SHARE
  `;
  return request;
}

export function notificationKind(request: Awaited<ReturnType<typeof lockNotificationRequest>>) {
  if (request?.direction === "owner_to_visitor" && request.status === "pending") return "follow_up";
  if (request?.direction === "visitor_to_owner" && ["accepted", "rejected", "completed"].includes(request.status)) return "decision";
  return "canceled";
}
