import { generationRequests } from "./workspace/generation";
import { Prisma } from "@prisma/client";
import { z } from "zod";

import { citationBodyHash } from "./citation-persistence";
import { runConversationWriteTransaction } from "./conversation-platform";
import { resolveMatrixApplicationServiceConnectionId } from "./matrix-provisioning";
import { prisma } from "./prisma";

export type GenerationDeliveryReconciliationLookup = { conversationId: string } & (
  | { runId: string; outputMessageId?: never }
  | { outputMessageId: string; runId?: never }
);

const matrixEventId = z.string().regex(/^\$[A-Za-z0-9_+./:=\-]{1,511}$/u);
const matrixProofSchema = z.object({
  generationDeliveryResult: z.object({
    version: z.literal(1),
    attemptNumber: z.number().int().positive(),
    bodyHash: z.string().regex(/^[0-9a-f]{64}$/u),
    matrixTarget: z.object({
      roomId: z.string().startsWith("!"),
      senderUserId: z.string().startsWith("@"),
    }),
  }),
});

async function loadOriginalDelivery(
  db: Pick<Prisma.TransactionClient, "generationRun" | "messageDeliveryAttempt" | "outboxEvent">,
  input: GenerationDeliveryReconciliationLookup,
) {
  const runs = await db.generationRun.findMany({
    where: {
      conversationId: input.conversationId,
      ...("runId" in input ? { id: input.runId } : { outputMessageId: input.outputMessageId }),
      status: "COMPLETED",
      conversation: { sourceChannel: { in: ["telegram", "matrix"] } },
    },
    take: 2,
    select: {
      id: true,
      conversation: {
        select: { id: true, sourceChannel: true, representativeId: true, contactId: true },
      },
      outputMessage: {
        select: {
          id: true, conversationId: true, deliveryStatus: true, externalMessageId: true,
          redactedAt: true, content: true,
        },
      },
    },
  });
  const run = runs.length === 1 ? runs[0] : undefined;
  const message = run?.outputMessage;
  if (!run || !message || message.conversationId !== input.conversationId) return null;
  const channel = run.conversation.sourceChannel === "matrix" ? "matrix" : "telegram";
  const provider = channel === "matrix" ? "MATRIX" : "TELEGRAM";
  const outbox = await db.outboxEvent.findUnique({
    where: { idempotencyKey: `generation.requested:${run.id}` },
    select: {
      id: true, conversationId: true, aggregateType: true, aggregateId: true, eventType: true,
      status: true, attemptCount: true, transport: true, sourceProvider: true, connectionId: true,
    },
  });
  if (!outbox || outbox.conversationId !== input.conversationId
    || outbox.aggregateType !== "generation_run" || outbox.aggregateId !== run.id
    || !generationRequests.in.includes(outbox.eventType)
    || (outbox.transport !== null && outbox.transport !== provider)
    || (outbox.sourceProvider !== null && outbox.sourceProvider !== provider)) return null;

  const attempt = await db.messageDeliveryAttempt.findUnique({
    where: { messageId_attemptNumber: { messageId: message.id, attemptNumber: outbox.attemptCount } },
    select: {
      id: true, conversationId: true, idempotencyKey: true, attemptNumber: true,
      status: true, attemptPhase: true, transport: true, sourceProvider: true,
      connectionId: true, deliveryOutboxId: true, deliveryLeaseAttempt: true, externalMessageId: true,
      failureCode: true, providerCallStartedAt: true, responseReceivedAt: true, completedAt: true,
    },
  });
  if (!attempt || attempt.conversationId !== input.conversationId
    || attempt.idempotencyKey !== `generation-message:${message.id}:attempt:${outbox.attemptCount}`
    || attempt.deliveryOutboxId !== outbox.id || attempt.deliveryLeaseAttempt !== outbox.attemptCount
    || (attempt.transport !== null && attempt.transport !== provider)
    || (attempt.sourceProvider !== null && attempt.sourceProvider !== provider)
    || (attempt.connectionId && outbox.connectionId && attempt.connectionId !== outbox.connectionId)) return null;

  const pending = attempt.status === "RECONCILIATION_REQUIRED" && outbox.status === "DEAD_LETTER";
  const confirmed = attempt.status === "CONFIRMED" && attempt.attemptPhase === "COMPLETED"
    && outbox.status === "PROCESSED" && attempt.externalMessageId !== null
    && attempt.externalMessageId === message.externalMessageId;
  if (!pending && !confirmed) return null;
  return { run, message, attempt, outbox, channel, pending };
}

type OriginalDelivery = NonNullable<Awaited<ReturnType<typeof loadOriginalDelivery>>>;

function readOriginalDelivery(input: GenerationDeliveryReconciliationLookup) {
  // A concurrent confirmation changes the message, attempt and outbox together.
  return prisma.$transaction((tx) => loadOriginalDelivery(tx, input), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
}

function summarize({ run, message, attempt, channel, pending }: OriginalDelivery) {
  return {
    conversationId: run.conversation.id,
    runId: run.id,
    outputMessageId: message.id,
    channel,
    attemptId: attempt.id,
    attemptNumber: attempt.attemptNumber,
    status: pending ? "reconciliation_required" as const : "confirmed" as const,
    failureCode: attempt.failureCode,
    providerCallStartedAt: attempt.providerCallStartedAt,
    responseReceivedAt: attempt.responseReceivedAt,
    completedAt: attempt.completedAt,
    externalMessageId: attempt.externalMessageId,
  };
}

/** Operations only. The CLI runs under the deployment's restricted database access. */
export async function getGenerationDeliveryReconciliation(input: GenerationDeliveryReconciliationLookup) {
  const original = await readOriginalDelivery(input);
  return original ? summarize(original) : null;
}

type Evidence = { kind: "recorded_provider_response" | "matrix_room_event"; externalMessageId: string };

function readRecordedReceipt(original: OriginalDelivery): Evidence | null {
  const { attempt, channel } = original;
  if (!attempt.providerCallStartedAt || !attempt.responseReceivedAt || !attempt.externalMessageId
    || attempt.responseReceivedAt < attempt.providerCallStartedAt) return null;
  const validId = channel === "telegram"
    ? /^[1-9]\d*$/u.test(attempt.externalMessageId)
    : matrixEventId.safeParse(attempt.externalMessageId).success;
  return validId ? { kind: "recorded_provider_response", externalMessageId: attempt.externalMessageId } : null;
}

const matrixEventSchema = z.object({
  event_id: z.string(),
  room_id: z.string().optional(),
  sender: z.string(),
  type: z.literal("m.room.message"),
  content: z.object({
    msgtype: z.literal("m.text"),
    body: z.string(),
    "com.delegate.sender_mode": z.literal("ai"),
    "com.delegate.generation_run_id": z.string(),
    "com.delegate.generation_delivery_attempt": z.number().int().positive(),
  }),
});

async function verifyMatrixRoomEvent(original: OriginalDelivery, eventId: string) {
  const proof = matrixProofSchema.safeParse(original.message.content).data?.generationDeliveryResult;
  const homeserverUrl = process.env.MATRIX_HOMESERVER_URL?.trim();
  const token = process.env.MATRIX_AS_TOKEN?.trim();
  if (!proof || proof.attemptNumber !== original.attempt.attemptNumber
    || !original.attempt.providerCallStartedAt
    || original.outbox.connectionId !== resolveMatrixApplicationServiceConnectionId()
    || !homeserverUrl || !token) return "evidence_unavailable" as const;

  const { roomId, senderUserId } = proof.matrixTarget;
  try {
    // A room-scoped GET resolves a candidate from the configured provider. It performs no send.
    const url = new URL(
      `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}`,
      homeserverUrl,
    );
    url.searchParams.set("user_id", senderUserId);
    const response = await fetch(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return "evidence_unavailable" as const;
    const event = matrixEventSchema.safeParse(await response.json()).data;
    if (!event || event.event_id !== eventId || (event.room_id !== undefined && event.room_id !== roomId)
      || event.sender !== senderUserId || event.content["com.delegate.generation_run_id"] !== original.run.id
      || event.content["com.delegate.generation_delivery_attempt"] !== original.attempt.attemptNumber
      || citationBodyHash(event.content.body) !== proof.bodyHash) return "evidence_mismatch" as const;
    return { kind: "matrix_room_event", externalMessageId: eventId } as const;
  } catch {
    return "evidence_unavailable" as const;
  }
}

export async function reconcileGenerationDelivery(input: GenerationDeliveryReconciliationLookup & {
  /** Authenticated OS principal, determined by the deployment CLI. */
  actor: string;
  matrixEventId?: string;
}) {
  if (!input.actor.trim()) throw new Error("An authenticated reconciliation actor is required.");
  const original = await readOriginalDelivery(input);
  if (!original) return { outcome: "not_found" as const };
  const candidate = input.matrixEventId;
  if (candidate !== undefined && (original.channel !== "matrix" || !matrixEventId.safeParse(candidate).success)) {
    return { outcome: "evidence_mismatch" as const };
  }
  if (!original.pending) {
    return candidate && candidate !== original.attempt.externalMessageId
      ? { outcome: "evidence_mismatch" as const }
      : { outcome: "already_confirmed" as const, delivery: summarize(original) };
  }
  const receipt = readRecordedReceipt(original);
  if (receipt && candidate && receipt.externalMessageId !== candidate) return { outcome: "evidence_mismatch" as const };
  const evidence = receipt ?? (candidate ? await verifyMatrixRoomEvent(original, candidate) : "evidence_unavailable");
  if (typeof evidence === "string") return { outcome: evidence };

  return runConversationWriteTransaction(async (tx) => {
    const current = await loadOriginalDelivery(tx, input);
    if (!current || current.attempt.id !== original.attempt.id || current.outbox.id !== original.outbox.id) {
      return { outcome: "not_found" as const };
    }
    const { attempt, outbox, message, run } = current;
    if (!current.pending) {
      return attempt.externalMessageId === evidence.externalMessageId
        ? { outcome: "already_confirmed" as const, delivery: summarize(current) }
        : { outcome: "evidence_mismatch" as const };
    }
    if (current.channel !== original.channel || outbox.connectionId !== original.outbox.connectionId
      || attempt.providerCallStartedAt?.getTime() !== original.attempt.providerCallStartedAt?.getTime()
      || (attempt.externalMessageId && attempt.externalMessageId !== evidence.externalMessageId)
      || (message.externalMessageId && message.externalMessageId !== evidence.externalMessageId)
      || (evidence.kind === "recorded_provider_response" && !readRecordedReceipt(current))
      || (evidence.kind === "matrix_room_event" && JSON.stringify(matrixProofSchema.safeParse(message.content).data)
        !== JSON.stringify(matrixProofSchema.safeParse(original.message.content).data))) {
      return { outcome: "evidence_mismatch" as const };
    }
    const now = new Date();
    // Close the terminal outbox and original attempt atomically. Reconciliation has no billing or send operation.
    const closed = await tx.outboxEvent.updateMany({
      where: { id: outbox.id, status: "DEAD_LETTER", attemptCount: attempt.attemptNumber },
      data: { status: "PROCESSED", processedAt: now, lastError: null },
    });
    const confirmed = await tx.messageDeliveryAttempt.updateMany({
      where: { id: attempt.id, status: "RECONCILIATION_REQUIRED", externalMessageId: attempt.externalMessageId },
      data: {
        status: "CONFIRMED", attemptPhase: "COMPLETED", externalMessageId: evidence.externalMessageId,
        completedAt: now, leaseToken: null, leaseExpiresAt: null, failureCode: null, failureReason: null,
      },
    });
    const messageUpdate = await tx.message.updateMany({
      where: {
        id: message.id, conversationId: run.conversation.id, deliveryStatus: message.deliveryStatus,
        redactedAt: message.redactedAt, externalMessageId: message.externalMessageId,
      },
      data: {
        externalMessageId: evidence.externalMessageId,
        ...(message.deliveryStatus === "FAILED" && !message.redactedAt
          ? { deliveryStatus: "SENT", failureCode: null, failureReason: null }
          : {}),
      },
    });
    if (closed.count !== 1 || confirmed.count !== 1 || messageUpdate.count !== 1) {
      throw new Error("Generation delivery reconciliation lost its original state.");
    }
    await tx.eventAudit.create({
      data: {
        type: "MESSAGE_ANSWERED",
        representativeId: run.conversation.representativeId,
        contactId: run.conversation.contactId,
        conversationId: run.conversation.id,
        payload: {
          operation: "generation_delivery_reconciliation",
          actor: input.actor,
          generationRunId: run.id,
          outputMessageId: message.id,
          attemptId: attempt.id,
          attemptNumber: attempt.attemptNumber,
          channel: current.channel,
          result: "provider_accepted",
          reconciledAt: now.toISOString(),
          evidence,
        },
      },
    });
    return {
      outcome: "confirmed" as const,
      delivery: summarize({
        ...current,
        pending: false,
        attempt: { ...attempt, completedAt: now, externalMessageId: evidence.externalMessageId, failureCode: null },
      }),
    };
  });
}
