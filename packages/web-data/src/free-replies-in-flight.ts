import type { Prisma } from "@prisma/client";
import { generationRequests } from "./workspace/generation";

// The caller holds the conversation lock. Count runs, not attempts: a completed
// reply still occupies its slot until delivery settles or releases that slot.
export async function countFreeRepliesInFlight(
  tx: Prisma.TransactionClient,
  conversationId: string,
  excludeRunId?: string,
) {
  const retryable = await tx.outboxEvent.findMany({
    where: {
      conversationId,
      aggregateType: "generation_run",
      eventType: generationRequests,
      status: "FAILED",
      attemptCount: { lt: 5 },
    },
    select: { aggregateId: true },
  });
  return tx.generationRun.count({
    where: {
      conversationId,
      ...(excludeRunId ? { id: { not: excludeRunId } } : {}),
      runtimePolicySnapshot: { path: ["billingMode"], equals: "free" },
      OR: [
        { status: { in: ["QUEUED", "PROCESSING", "WAITING_APPROVAL"] } },
        { status: "FAILED", id: { in: retryable.map(event => event.aggregateId) } },
        {
          status: "COMPLETED",
          AND: [
            { contextSnapshot: { path: ["deliveryBilling", "version"], equals: 1 } },
            { contextSnapshot: { path: ["deliveryBilling", "status"], equals: "pending" } },
          ],
        },
      ],
    },
  });
}
