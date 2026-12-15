import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { parseGenerationDeliveryReconcileArgs } from "../../../scripts/generation-delivery-reconcile";
import { citationBodyHash } from "../src/citation-persistence";
import {
  admitGenerationMessageProviderDelivery,
  prepareGenerationMessageChannelDelivery,
  retryGenerationDelivery,
  withGenerationMessageProviderDeliveryFence,
} from "../src/conversation-platform";
import {
  getGenerationDeliveryReconciliation,
  reconcileGenerationDelivery,
} from "../src/generation-delivery-reconciliation";
import { resolveMatrixApplicationServiceConnectionId } from "../src/matrix-provisioning";
import { prisma } from "../src/prisma";
import { fixture } from "./citation-postgres-fixture";

const enabled = process.env.DELEGATE_CITATION_POSTGRES_E2E === "1";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/delegate_citation_test") {
    throw new Error("isolated_citation_database_required");
  }
}
const dbSuite = enabled ? describe : describe.skip;

const text = "Synthetic original reply";
const roomId = "!original:matrix.invalid";
const senderUserId = "@original:matrix.invalid";
const eventId = "$synthetic-event";
const actor = "synthetic_operator";

async function preparePrivateDelivery(channel: "telegram" | "matrix", billing: "pending" | "released" | "settled" = "pending") {
  const f = await fixture();
  const transport = channel === "matrix" ? "MATRIX" : "TELEGRAM";
  const output = await prisma.message.create({
    data: {
      conversationId: f.conversationId,
      episodeId: f.episodeId,
      senderType: "REPRESENTATIVE",
      deliveryStatus: "QUEUED",
      text,
      content: {
        deliveryControl: {
          sourceIndependentDelivery: true,
          evidenceIndependentSystemFailure: true,
          generationRunId: f.runId,
        },
      },
    },
  });
  await prisma.conversation.update({
    where: { id: f.conversationId },
    data: { sourceChannel: channel, freeRepliesUsed: billing === "settled" ? 1 : 0 },
  });
  await prisma.generationRun.update({
    where: { id: f.runId },
    data: {
      status: "COMPLETED", outputMessageId: output.id,
      contextSnapshot: { deliveryBilling: { version: 1, status: billing } },
    },
  });
  await prisma.outboxEvent.update({
    where: { id: f.outboxId },
    data: {
      idempotencyKey: `generation.requested:${f.runId}`,
      conversationId: f.conversationId,
      transport,
      sourceProvider: transport,
      connectionId: channel === "matrix" ? resolveMatrixApplicationServiceConnectionId() : "synthetic-bot",
    },
  });
  const coords = { ...f.input, outputMessageId: output.id };
  const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(coords);
  const delivery = { ...coords, deliveryAdmission };
  await admitGenerationMessageProviderDelivery({
    ...delivery,
    deliveryText: text,
    ...(channel === "matrix" ? { providerTarget: { roomId, senderUserId } } : {}),
  });
  return {
    ...f,
    delivery,
    outputMessageId: output.id,
    lookup: { conversationId: f.conversationId, runId: f.runId },
    holdForReconciliation: () => retryGenerationDelivery({ ...coords, errorMessage: "Synthetic provider outcome unknown" }),
  };
}

describe("operations delivery reconciliation CLI arguments", () => {
  it("requires an exact conversation and one original run or message, and takes no asserted actor or Telegram ID", () => {
    expect(parseGenerationDeliveryReconcileArgs(["status", "--conversation", "c", "--run", "r"]))
      .toMatchObject({ action: "status", lookup: { conversationId: "c", runId: "r" } });
    expect(parseGenerationDeliveryReconcileArgs(["confirm", "--conversation", "c", "--message", "m", "--matrix-event", "$x"]))
      .toMatchObject({ action: "confirm", lookup: { conversationId: "c", outputMessageId: "m" }, matrixEventId: "$x" });
    expect(() => parseGenerationDeliveryReconcileArgs(["status", "--run", "r"])).toThrow();
    expect(() => parseGenerationDeliveryReconcileArgs(["status", "--conversation", "c", "--run", "r", "--message", "m"])).toThrow();
    expect(() => parseGenerationDeliveryReconcileArgs(["confirm", "--conversation", "c", "--run", "r", "--actor", "fake"])).toThrow();
    expect(() => parseGenerationDeliveryReconcileArgs(["confirm", "--conversation", "c", "--run", "r", "--telegram-message", "21"])).toThrow();
  });
});

dbSuite("operations delivery reconciliation on isolated PostgreSQL", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  afterAll(async () => { await prisma.$disconnect(); });

  it("supplements a parked Telegram delivery with a durable response only once", async () => {
    const f = await preparePrivateDelivery("telegram", "released");
    const provider = vi.fn(async () => "91234");
    await prisma.$transaction((tx) => withGenerationMessageProviderDeliveryFence(tx, f.delivery, provider, (id) => id));
    // Some terminal rows were already parked before their durable receipt was recognized.
    await prisma.$transaction([
      prisma.outboxEvent.update({ where: { id: f.outboxId }, data: { status: "DEAD_LETTER" } }),
      prisma.message.update({ where: { id: f.outputMessageId }, data: { deliveryStatus: "FAILED" } }),
      prisma.messageDeliveryAttempt.update({ where: { messageId_attemptNumber: { messageId: f.outputMessageId, attemptNumber: 1 } },
        data: { status: "RECONCILIATION_REQUIRED", attemptPhase: "OUTCOME_UNKNOWN" } }),
    ]);
    await expect(getGenerationDeliveryReconciliation({ ...f.lookup, conversationId: "wrong-conversation" })).resolves.toBeNull();
    await expect(reconcileGenerationDelivery({ ...f.lookup, actor, conversationId: "wrong-conversation" }))
      .resolves.toEqual({ outcome: "not_found" });
    await expect(getGenerationDeliveryReconciliation({ conversationId: f.conversationId, outputMessageId: f.outputMessageId }))
      .resolves.toMatchObject({ status: "reconciliation_required", externalMessageId: "91234" });

    const results = await Promise.all([
      reconcileGenerationDelivery({ ...f.lookup, actor }),
      reconcileGenerationDelivery({ ...f.lookup, actor }),
    ]);
    expect(results.map(({ outcome }) => outcome).sort()).toEqual(["already_confirmed", "confirmed"]);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(await prisma.message.findUniqueOrThrow({ where: { id: f.outputMessageId } }))
      .toMatchObject({ deliveryStatus: "SENT", externalMessageId: "91234", text });
    expect(await prisma.messageDeliveryAttempt.findUniqueOrThrow({
      where: { messageId_attemptNumber: { messageId: f.outputMessageId, attemptNumber: 1 } },
    })).toMatchObject({ status: "CONFIRMED", externalMessageId: "91234" });
    const audit = await prisma.eventAudit.findMany({ where: { type: "MESSAGE_ANSWERED", conversationId: f.conversationId } });
    expect(audit).toHaveLength(1);
    expect(audit[0]?.payload).toMatchObject({
      actor, operation: "generation_delivery_reconciliation", result: "provider_accepted",
      evidence: { kind: "recorded_provider_response", externalMessageId: "91234" },
    });
    expect(await prisma.outboxEvent.findUniqueOrThrow({ where: { id: f.outboxId } })).toMatchObject({ status: "PROCESSED", attemptCount: 1 });
    expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId } }))
      .toMatchObject({ contextSnapshot: { deliveryBilling: { status: "released" } } });
    expect(await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).toMatchObject({ freeRepliesUsed: 0 });
  });

  it("keeps Telegram pending after a real response gap and refuses an external ID as proof", async () => {
    const f = await preparePrivateDelivery("telegram");
    await f.holdForReconciliation();
    await expect(reconcileGenerationDelivery({ ...f.lookup, actor, matrixEventId: "$asserted" })).resolves.toEqual({ outcome: "evidence_mismatch" });
    await expect(reconcileGenerationDelivery({ ...f.lookup, actor })).resolves.toEqual({ outcome: "evidence_unavailable" });
    await expect(getGenerationDeliveryReconciliation(f.lookup)).resolves.toMatchObject({ status: "reconciliation_required", externalMessageId: null });
    expect(await prisma.outboxEvent.findUniqueOrThrow({ where: { id: f.outboxId } })).toMatchObject({ status: "DEAD_LETTER", attemptCount: 1 });
    expect(await prisma.eventAudit.count({ where: { conversationId: f.conversationId } })).toBe(0);
  });

  it("validates the original Matrix room, provider sender, attempt, and body from a read-only request", async () => {
    const f = await preparePrivateDelivery("matrix", "settled");
    await f.holdForReconciliation();
    vi.stubEnv("MATRIX_HOMESERVER_URL", "https://matrix.invalid");
    vi.stubEnv("MATRIX_AS_TOKEN", "synthetic-token");
    const event = {
      event_id: eventId, room_id: roomId, sender: senderUserId, type: "m.room.message",
      content: {
        msgtype: "m.text", body: text,
        "com.delegate.sender_mode": "ai",
        "com.delegate.generation_run_id": f.runId,
        "com.delegate.generation_delivery_attempt": 1,
      },
    };
    const fetchEvent = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...event, room_id: "!other:matrix.invalid" }))
      .mockResolvedValueOnce(Response.json({ ...event, sender: "@visitor:matrix.invalid" }))
      .mockResolvedValueOnce(Response.json({ ...event, content: { ...event.content, "com.delegate.generation_delivery_attempt": 2 } }))
      .mockResolvedValueOnce(Response.json({ ...event, content: { ...event.content, body: "Different message" } }))
      .mockResolvedValueOnce(Response.json(event));
    vi.stubGlobal("fetch", fetchEvent);
    for (let i = 0; i < 4; i += 1) {
      await expect(reconcileGenerationDelivery({ ...f.lookup, actor, matrixEventId: eventId })).resolves.toEqual({ outcome: "evidence_mismatch" });
      await expect(getGenerationDeliveryReconciliation(f.lookup)).resolves.toMatchObject({ status: "reconciliation_required" });
    }
    await expect(reconcileGenerationDelivery({ ...f.lookup, actor, matrixEventId: eventId })).resolves.toMatchObject({
      outcome: "confirmed", delivery: { externalMessageId: eventId },
    });
    await expect(reconcileGenerationDelivery({ ...f.lookup, actor, matrixEventId: eventId })).resolves.toMatchObject({ outcome: "already_confirmed" });
    expect(fetchEvent).toHaveBeenCalledTimes(5);
    for (const [url, options] of fetchEvent.mock.calls) {
      expect(url.toString()).toBe(`https://matrix.invalid/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}?user_id=${encodeURIComponent(senderUserId)}`);
      expect(options).toMatchObject({ method: "GET", redirect: "error" });
    }
    expect(await prisma.message.findUniqueOrThrow({ where: { id: f.outputMessageId } })).toMatchObject({
      deliveryStatus: "SENT", text,
      content: { generationDeliveryResult: { bodyHash: citationBodyHash(text) } },
    });
    expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId } }))
      .toMatchObject({ contextSnapshot: { deliveryBilling: { status: "settled" } } });
    expect(await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).toMatchObject({ freeRepliesUsed: 1 });
  });
});
