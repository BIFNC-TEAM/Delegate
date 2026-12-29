import { afterAll, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { AgentContextAuthorizationError } from "@delegate/runtime";
import * as ledger from "../src/memory-use-execution";
import { commitKnowledgeAnswer } from "../src/knowledge-completion";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, fauxToolCall, Type } from "../../model-runtime/node_modules/@earendil-works/pi-ai";
import { DelegateAgentV2 } from "../../model-runtime/src/v2/runtime";
import { prisma } from "../src/prisma";
import { createAgentContextAuthorization } from "../src/agent-context-authorization";
import { allocateEpisodeCitationSource, citationBodyHash } from "../src/citation-persistence";
import {
  admitGenerationMessageProviderDelivery,
  claimNextGenerationWorkItem,
  completeInlineGenerationRun,
  fenceGenerationWorkLease,
  GENERATION_WORK_MAX_ATTEMPTS,
  GenerationWorkLeaseLostError,
  markGenerationDeliveryComplete,
  prepareGenerationMessageChannelDelivery,
  recordGenerationMessageProviderAcceptance,
  retryGenerationDelivery,
  updateGenerationPiProgress,
  withGenerationMessageProviderDeliveryFence,
} from "../src/conversation-platform";
import { acknowledgePublicMemoryDisplay } from "../src/public-memory-display";
import { renderPrivateChannelGenerationDeliveryText } from "../src/private-channel-answer-source";
import { grantServiceEntitlement, reserveConversationEntitlement } from "../src/service-entitlements";
import { fixture, prepared } from "./citation-postgres-fixture";

const enabled = process.env.DELEGATE_CITATION_POSTGRES_E2E === "1";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/delegate_citation_test") throw Error("isolated_citation_database_required");
}
const suite = enabled ? describe : describe.skip;
suite("r003 correction, persistence and delivery on isolated PostgreSQL", () => {
  afterAll(async () => { await prisma.$disconnect(); });
  it("serializes progress without rewriting the lease or losing other snapshot fields", async () => {
    const f = await fixture();
    const version = () => prisma.$queryRaw<{ version: string }[]>`SELECT xmin::text AS version FROM "OutboxEvent" WHERE id = ${f.outboxId}`;
    const before = await version();
    const progress = (sequence: number) => updateGenerationPiProgress({ ...f.input, sequence, stage: "knowledge" });
    await Promise.all([
      prisma.$executeRaw`UPDATE "GenerationRun" SET "contextSnapshot" = "contextSnapshot" || '{"concurrent":"retained"}'::jsonb WHERE id = ${f.runId}`,
      progress(3), progress(4), progress(1), progress(2),
    ]);
    expect(await version()).toEqual(before);
    const run = await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId } });
    expect(run.contextSnapshot).toMatchObject({ concurrent: "retained", piProgress: { sequence: 4, leaseAttempt: 1 } });
  });
  it("rejects a stale worker and lets the current lease restart progress at one", async () => {
    const f = await fixture();
    const write = (leaseAttempt: number, sequence: number) =>
      updateGenerationPiProgress({ ...f.input, leaseAttempt, sequence, stage: "verifying" });
    await write(1, 5);
    await prisma.outboxEvent.update({ where: { id: f.outboxId }, data: { attemptCount: 2 } });
    await expect(write(1, 6)).rejects.toBeInstanceOf(GenerationWorkLeaseLostError);
    await write(2, 1);
    try {
      await prisma.outboxEvent.update({ where: { id: f.outboxId }, data: { availableAt: new Date(0) } });
      await expect(write(2, 2)).rejects.toBeInstanceOf(GenerationWorkLeaseLostError);
    } finally {
      // Later tests claim the next eligible event across the entire isolated DB.
      await prisma.outboxEvent.update({ where: { id: f.outboxId }, data: { status: "PROCESSED" } });
    }
    await expect(write(2, 3)).rejects.toBeInstanceOf(GenerationWorkLeaseLostError);
    const run = await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId } });
    expect(run.contextSnapshot).toMatchObject({ piProgress: { sequence: 1, leaseAttempt: 2 } });
  });

  it("cannot reuse the previous attempt's generation lease after rollback", async () => {
    const f = await prepared(true);
    let attempts = 0;
    await expect(commitKnowledgeAnswer(async (tx, markWeb) => {
      if (++attempts === 2) {
        await prisma.outboxEvent.update({ where: { id: f.outboxId }, data: { attemptCount: 2 } });
      }
      await fenceGenerationWorkLease(tx, f.input);
      markWeb();
      throw new Prisma.PrismaClientKnownRequestError("expired", {
        code: "P2028", clientVersion: Prisma.prismaVersion.client, meta: { error: "Transaction not found. Transaction ID is invalid" },
      });
    })).rejects.toBeInstanceOf(GenerationWorkLeaseLostError);
    expect(attempts).toBe(2);
  });

  it.each(["recover", "revoke"] as const)("rechecks Web knowledge after a failed commit callback: %s", async mode => {
    const f = await prepared(true);
    const number = await allocateEpisodeCitationSource({ ...f.input, source: f.source });
    const finalize = ledger.finalizeMemoryUseGenerationInTransaction;
    // Real serializable writes and rollback. Only the query failure is injected.
    const spy = vi.spyOn(ledger, "finalizeMemoryUseGenerationInTransaction").mockImplementationOnce(async (...args) => {
      if (mode === "recover") await finalize(...args);
      if (mode === "revoke") await prisma.knowledgeAssetRepresentative.updateMany({
        where: { assetId: f.assetId, representativeId: f.repId }, data: { enabled: false },
      });
      throw new Prisma.PrismaClientKnownRequestError("transaction expired", {
        code: "P2028", clientVersion: Prisma.prismaVersion.client, meta: { error: "Transaction not found. Transaction ID is invalid" },
      });
    });
    const complete = () => completeInlineGenerationRun({
      ...f.input, intent: "agent_v2", countUsage: true, completeOutbox: false,
      replyText: "answer", senderDisplayName: "Synthetic",
      citationRanges: [{ start: 0, end: 6, sourceIds: [number] }],
      memoryUse: { runId: f.knowledge.runId, outcome: "completed", injectedItemIds: [f.source.id], citedItemIds: [f.source.id] },
    });
    try {
      if (mode === "recover") {
        const first = await complete();
        expect((await complete()).message.id).toBe(first.message.id);
        expect(spy).toHaveBeenCalledTimes(2);
        const coordinates = { ...f.input, outputMessageId: first.message.id };
        const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(coordinates);
        await markGenerationDeliveryComplete({ ...coordinates, deliveryAdmission });
      } else {
        await expect(complete()).rejects.toBeInstanceOf(AgentContextAuthorizationError);
      }
      const count = mode === "recover" ? 1 : 0;
      expect(await prisma.message.count({ where: { conversationId: f.conversationId, senderType: "REPRESENTATIVE" } })).toBe(count);
      expect(await prisma.messageCitationRange.count({ where: { episodeId: f.episodeId } })).toBe(count);
      expect((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).freeRepliesUsed).toBe(count);
    } finally { spy.mockRestore(); }
  });
  it("replaces protocol output at commit and drops citations, handoff and successful billing", async () => {
    const f = await fixture();
    await createAgentContextAuthorization(f.input);
    const reply = await completeInlineGenerationRun({
      ...f.input, senderDisplayName: "Synthetic", countUsage: true, completeOutbox: false,
      replyText: 'prefix <｜｜DSML｜｜ invoke name="read_authorized_knowledge">private-marker',
      humanHandoff: { reason: "visitor_request", summary: "private-marker" },
      citationRanges: [{ start: 0, end: 6, sourceIds: ["1"] }],
    });
    expect(reply.message.text).toBe("本次未能生成有效回答，请重试。");
    expect(JSON.stringify(reply.message.content)).not.toContain("private-marker");
    expect(reply.message.content).not.toHaveProperty("citationProtocol");
    const coordinates = { ...f.input, outputMessageId: reply.message.id };
    const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(coordinates);
    await markGenerationDeliveryComplete({ ...coordinates, deliveryAdmission });
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).freeRepliesUsed).toBe(0);
  });

  it("does not retry or settle a legacy unsafe delivery before provider admission", async () => {
    const f = await fixture();
    await createAgentContextAuthorization(f.input);
    const reply = await completeInlineGenerationRun({ ...f.input, senderDisplayName: "Synthetic",
      replyText: "Initially safe", countUsage: true, completeOutbox: false });
    await prisma.message.update({ where: { id: reply.message.id }, data: { text: "<｜｜DSML｜｜ calls>" } });
    const coordinates = { ...f.input, outputMessageId: reply.message.id };
    await retryGenerationDelivery({ ...coordinates, blockedToolProtocol: true, errorMessage: "tool_protocol_output_blocked" });
    expect(await prisma.outboxEvent.findUniqueOrThrow({ where: { id: f.outboxId } })).toMatchObject({
      status: "DEAD_LETTER", lastError: "tool_protocol_output_blocked",
    });
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).freeRepliesUsed).toBe(0);
    expect((await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId } })).contextSnapshot)
      .toMatchObject({ deliveryBilling: { status: "released" } });
  });

  it("clears old ranges when a skipped handoff replaces the answer", async () => {
    const f = await prepared();
    await prisma.audienceIdentity.update({ where: { id: f.audienceId }, data: {
      account: { create: { authIdentities: { create: {
        provider: "LOGTO", issuer: "https://synthetic.invalid", subject: f.audienceId,
        verifiedAt: new Date(), lastAuthenticatedAt: new Date(),
      } } } },
    } });
    await prisma.representative.update({ where: { id: f.repId }, data: { humanInLoop: false } });
    await allocateEpisodeCitationSource({ ...f.input, source: f.source });
    const completed = await completeInlineGenerationRun({ ...f.input, conversationId: f.conversationId,
      replyText: "Original answer", senderDisplayName: "Synthetic", countUsage: false, completeOutbox: false,
      humanHandoff: { reason: "visitor_request", summary: "Synthetic handoff request" },
      citationRanges: [{ start: 0, end: 8, sourceIds: ["1"] }] });
    expect(completed.message.text).not.toBe("Original answer");
    expect(completed.message.content).toMatchObject({ citationProtocol: "reference-v1", citationManifest: { count: 0 } });
    expect(await prisma.messageCitationRange.count({ where: { messageId: completed.message.id } })).toBe(0);
    expect((await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId } })).status).toBe("COMPLETED");
  });
  it("counts one delivery for a corrected answer and keeps all usage in the original run", async () => {
    const f = await prepared();
    const visitor = `citation-delivery-${f.runId}`;
    await prisma.conversation.update({ where: { id: f.conversationId }, data: { channelThreadId: `web:${visitor}` } });
    const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
    const responses = [
      fauxAssistantMessage(fauxToolCall("lookup", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage('<reference source="99">bad draft</reference>'),
      fauxAssistantMessage('<reference source="1">corrected answer</reference>'),
    ];
    for (const r of responses) r.usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110,
      cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 } };
    let responseIndex = 0;
    const result = await new DelegateAgentV2().run({ requestId: f.runId, sessionId: f.conversationId, scope: f.episodeId,
      userText: f.input.userText, timezone: "Asia/Shanghai", authorize: boundary => f.guard.check(boundary),
      model: { provider: "faux", modelId: "faux", model: faux.getModel(), streamFn: () => {
        const stream = createAssistantMessageEventStream(); const message = responses[responseIndex++]!;
        queueMicrotask(() => { stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message }); stream.end(); });
        return stream;
      } },
      context: { traceId: f.runId, runId: f.runId, sessionId: f.conversationId, timezone: "Asia/Shanghai", attachments: [], idempotencyKey: f.runId },
      citationSourceNumber: source => allocateEpisodeCitationSource({ ...f.input, source }),
      tools: [{ name: "lookup", label: "lookup", description: "Read synthetic authorized evidence", category: "knowledge", effect: "read", parameters: Type.Object({}),
        execute: async () => ({ text: "synthetic evidence", sources: [f.source],
          sourceContents: [{ sourceId: f.source.id, text: "synthetic evidence" }] }) }] });
    expect(result).toMatchObject({ status: "completed", requestId: f.runId, modelCalls: 3, toolCalls: 1, citationStatus: "valid" });
    expect(result.citationDiagnostics?.recoveryCount).toBe(1);
    expect(result.usage).toMatchObject({ inputTokens: 300, outputTokens: 30, tokens: 330 });
    expect(result.usage.costUsd).toBeCloseTo(0.009);
    const completion = { conversationId: f.conversationId, runId: f.runId, outboxId: f.outboxId, leaseAttempt: 1,
      replyText: result.text, senderDisplayName: "Synthetic", countUsage: true, completeOutbox: false,
      inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, costCents: 1,
      citationRanges: result.citationRanges!,
      memoryUse: { runId: f.knowledge.runId, outcome: "completed" as const, injectedItemIds: [f.source.id], citedItemIds: [f.source.id] } };
    const first = await completeInlineGenerationRun(completion);
    const repeated = await completeInlineGenerationRun(completion);
    expect(repeated.message.id).toBe(first.message.id);
    expect(await prisma.message.count({ where: { conversationId: f.conversationId, senderType: "REPRESENTATIVE" } })).toBe(1);
    expect(await prisma.generationRun.count({ where: { conversationId: f.conversationId } })).toBe(1);
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).freeRepliesUsed).toBe(0);
    const coordinates = { conversationId: f.conversationId, runId: f.runId, outboxId: f.outboxId, leaseAttempt: 1, outputMessageId: first.message.id };
    const prep = await prepareGenerationMessageChannelDelivery(coordinates);
    const delivery = { ...coordinates, deliveryAdmission: prep.deliveryAdmission };
    await markGenerationDeliveryComplete(delivery);
    // Duplicate completion may return a no-op or reject a consumed lease; in
    // both cases the durable count and original output must remain unchanged.
    await markGenerationDeliveryComplete(delivery).catch(error => { expect(error).toBeInstanceOf(GenerationWorkLeaseLostError); });
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).freeRepliesUsed).toBe(1);
    const run = await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId } });
    expect(run).toMatchObject({ inputTokens: 300, outputTokens: 30, costCents: 1, outputMessageId: first.message.id });
    const ack = { representativeSlug: f.slug, generationRunId: f.runId, outputMessageId: first.message.id, audienceIdentityId: f.audienceId, audienceId: visitor };
    expect(await acknowledgePublicMemoryDisplay(ack)).toEqual({ acknowledged: true, displayedCount: 1 });
    expect(await acknowledgePublicMemoryDisplay(ack)).toEqual({ acknowledged: true, displayedCount: 1 });
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).freeRepliesUsed).toBe(1);
  });

  it.each(["free", "service-credit"] as const)("records a pure context notice and releases its pending %s charge", async (billing) => {
    const f = await fixture();
    await createAgentContextAuthorization(f.input);
    const text = "本次输入内容过长，请缩小问题范围后再试。";
    const entitlement = {
      audienceIdentityId: f.audienceId,
      representativeId: f.repId,
      productCode: "plan:pass",
    };
    let reservation = null;
    if (billing === "service-credit") {
      await grantServiceEntitlement({ ...entitlement, units: 1, operationKey: `delivery-context:${f.runId}` });
      reservation = await reserveConversationEntitlement({
        ...entitlement,
        generationRunId: f.runId,
        productCodes: [entitlement.productCode],
      });
      expect(reservation).not.toBeNull();
    }
    const reply = await completeInlineGenerationRun({
      ...f.input,
      replyText: text,
      senderDisplayName: "Synthetic",
      // Set a pending charge to verify that actual delivery makes the final decision.
      countUsage: true,
      completeOutbox: false,
      deliveryKind: "context_limit_notice",
      ...(reservation ? { entitlementReservation: reservation } : {}),
    });
    const coordinates = { ...f.input, outputMessageId: reply.message.id };
    const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(coordinates);
    await markGenerationDeliveryComplete({ ...coordinates, deliveryAdmission });

    expect(await prisma.message.findUniqueOrThrow({ where: { id: reply.message.id } })).toMatchObject({
      deliveryStatus: "SENT",
      content: {
        generationDeliveryResult: {
          kind: "context_limit_notice",
          bodyHash: citationBodyHash(text),
          attemptNumber: 1,
        },
      },
    });
    expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId } })).toMatchObject({
      contextSnapshot: { deliveryBilling: { status: "released", reason: "context_limit_notice" } },
    });
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).freeRepliesUsed).toBe(0);
    if (reservation) {
      expect(await prisma.serviceEntitlementAccount.findUniqueOrThrow({ where: { id: reservation.accountId } }))
        .toMatchObject({ remainingUnits: 1, reservedUnits: 0 });
    }
  });

  it.each(["telegram", "matrix"] as const)("preserves a deterministic interruption notice in the %s transport", async channel => {
    const f = await fixture(channel);
    const text = "本次处理中断，请先查看已有草稿或申请状态。";
    const reply = await completeInlineGenerationRun({
      ...f.input, replyText: text, senderDisplayName: "Synthetic", countUsage: false, completeOutbox: false,
      deliveryKind: "other_notice", sourceIndependentPublicRecovery: { reasonCode: "worker_interrupted" },
      runtimeOutcome: { mode: "fallback", fallbackStrategy: "deterministic_preview", modelRuntimeState: "ready", fallbackReason: "policy_fallback" },
    });
    const delivery = { ...f.input, outputMessageId: reply.message.id };
    const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(delivery);
    const admitted = { ...delivery, deliveryAdmission };
    const rendered = await renderPrivateChannelGenerationDeliveryText({ generationRunId: f.runId, outputMessageId: reply.message.id, text });
    expect(rendered).toBe(text);
    await admitGenerationMessageProviderDelivery({ ...admitted, deliveryText: rendered });
    const send = vi.fn(async () => channel === "matrix" ? "$notice" : "123");
    const result = await prisma.$transaction(tx => withGenerationMessageProviderDeliveryFence(tx, admitted, send, id => id));
    expect(result.executed).toBe(true);
    if (!result.executed) throw new Error("Recovery notice was not admitted.");
    await recordGenerationMessageProviderAcceptance({ ...admitted, externalMessageId: result.value });
    await markGenerationDeliveryComplete({ ...admitted, externalMessageId: result.value });
    expect(send).toHaveBeenCalledOnce();
    expect(await prisma.message.findUniqueOrThrow({ where: { id: reply.message.id } })).toMatchObject({
      text, deliveryStatus: "SENT", content: { generationDeliveryResult: { kind: "other_notice", bodyHash: citationBodyHash(text) } },
    });
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).freeRepliesUsed).toBe(0);
  });

  it("holds an interrupted provider send for reconciliation after an unclassified failure", async () => {
    const f = await fixture();
    await createAgentContextAuthorization(f.input);
    const reply = await completeInlineGenerationRun({
      ...f.input,
      replyText: "Synthetic response",
      senderDisplayName: "Synthetic",
      countUsage: false,
      completeOutbox: false,
    });
    const coordinates = { ...f.input, outputMessageId: reply.message.id };
    const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(coordinates);
    await admitGenerationMessageProviderDelivery({ ...coordinates, deliveryAdmission, deliveryText: "Synthetic response" });
    await retryGenerationDelivery({ ...coordinates, errorMessage: "Database failed after starting the channel send" });

    expect(await prisma.messageDeliveryAttempt.findUniqueOrThrow({
      where: { messageId_attemptNumber: { messageId: reply.message.id, attemptNumber: 1 } },
    })).toMatchObject({ status: "RECONCILIATION_REQUIRED", attemptPhase: "OUTCOME_UNKNOWN" });
    expect(await prisma.outboxEvent.findUniqueOrThrow({ where: { id: f.outboxId } })).toMatchObject({
      status: "DEAD_LETTER",
      lastError: "provider_outcome_unknown_after_dispatch",
    });
  });

  it.each([
    { failure: "confirmed 429", retry: { providerRejected: true, providerRetryAfterMs: 90_000 }, delay: 90_000 },
    { failure: "confirmed pre-send failure", retry: { providerRequestNotSent: true }, delay: 2_000 },
  ])("reclaims only the original delivery after the scheduled $failure backoff", async ({ failure, retry, delay }) => {
    const f = await fixture();
    await prisma.representative.update({
      where: { id: f.repId }, data: { lifecycleState: "PUBLISHED" },
    });
    // Legacy conversations can lack a binding FK. Delivery still needs the
    // representative's current Web channel, independently of the retry clock.
    const web = { representativeId: f.repId, kind: "WEB", healthStatus: "HEALTHY" } as const;
    const binding = await prisma.representativeChannelBinding.create({ data: web });
    await prisma.conversationChannelBinding.create({
      data: { conversationId: f.conversationId, kind: "WEB", externalConversationId: `web:${f.conversationId}` },
    });
    await createAgentContextAuthorization(f.input);
    const text = "Synthetic original reply";
    const reply = await completeInlineGenerationRun({
      ...f.input, replyText: text, senderDisplayName: "Synthetic", countUsage: false, completeOutbox: false,
    });
    const coordinates = { ...f.input, outputMessageId: reply.message.id };
    const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(coordinates);
    await admitGenerationMessageProviderDelivery({ ...coordinates, deliveryAdmission, deliveryText: text });

    const failedAt = Date.now();
    await retryGenerationDelivery({ ...coordinates, errorMessage: failure, ...retry });
    const outbox = await prisma.outboxEvent.findUniqueOrThrow({ where: { id: f.outboxId } });
    expect(outbox.status).toBe("FAILED");
    expect(outbox.availableAt.getTime()).toBeGreaterThanOrEqual(failedAt + delay);
    expect(await prisma.messageDeliveryAttempt.findUniqueOrThrow({
      where: { messageId_attemptNumber: { messageId: reply.message.id, attemptNumber: 1 } },
    })).toMatchObject({ status: "FAILED", attemptPhase: "FAILED_CONFIRMED" });
    await expect(claimNextGenerationWorkItem()).resolves.toBeNull();

    const due = () => prisma.outboxEvent.update({ where: { id: f.outboxId }, data: { availableAt: new Date(0) } });
    const where = { id: binding.id };
    // While the answer is waiting, the channel can pause or disappear. A
    // blocked claim must not consume the next delivery attempt.
    await prisma.representativeChannelBinding.update({ where, data: { desiredState: "PAUSED" } });
    await due();
    await expect(claimNextGenerationWorkItem()).resolves.toBeNull();
    await expect(prisma.outboxEvent.findUniqueOrThrow({ where: { id: f.outboxId } }))
      .resolves.toMatchObject({ status: "FAILED", lastError: "channel_paused", attemptCount: 1 });
    await prisma.representativeChannelBinding.delete({ where });
    await due();
    await expect(claimNextGenerationWorkItem()).resolves.toBeNull();
    await expect(prisma.outboxEvent.findUniqueOrThrow({ where: { id: f.outboxId } }))
      .resolves.toMatchObject({ status: "FAILED", lastError: "channel_not_connected", attemptCount: 1 });

    await prisma.representativeChannelBinding.create({ data: web });
    await due();
    const claimed = await claimNextGenerationWorkItem();
    expect(claimed).toMatchObject({
      outboxId: f.outboxId, leaseAttempt: 2, runId: f.runId,
      deliveryOnly: true, outputMessageId: reply.message.id, outputText: text,
    });
  });

  it.each([
    { leaseAttempt: 1, recordedResponseOnly: false },
    { leaseAttempt: GENERATION_WORK_MAX_ATTEMPTS, recordedResponseOnly: false },
    { leaseAttempt: GENERATION_WORK_MAX_ATTEMPTS, recordedResponseOnly: true },
  ])("finalizes the original accepted message when attempt $leaseAttempt expires (response only: $recordedResponseOnly)", async ({ leaseAttempt, recordedResponseOnly }) => {
    const f = await fixture();
    const input = { ...f.input, leaseAttempt };
    await prisma.outboxEvent.update({ where: { id: f.outboxId }, data: { attemptCount: leaseAttempt } });
    await createAgentContextAuthorization(input);
    const text = "Synthetic provider acceptance";
    const reply = await completeInlineGenerationRun({
      ...input,
      replyText: text,
      senderDisplayName: "Synthetic",
      countUsage: true,
      completeOutbox: false,
      deliveryKind: "answer",
    });
    const coordinates = { ...input, outputMessageId: reply.message.id };
    const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(coordinates);
    await admitGenerationMessageProviderDelivery({ ...coordinates, deliveryAdmission, deliveryText: text });
    if (recordedResponseOnly) {
      await prisma.$transaction(tx => withGenerationMessageProviderDeliveryFence(tx, { ...coordinates, deliveryAdmission },
        async () => "synthetic-provider-message-id", id => id));
      await retryGenerationDelivery({ ...coordinates, errorMessage: "Worker lost the receipt transaction acknowledgement" });
    } else {
      await recordGenerationMessageProviderAcceptance({
        ...coordinates, deliveryAdmission, externalMessageId: "synthetic-provider-message-id",
      });
    }
    await prisma.outboxEvent.update({ where: { id: f.outboxId }, data: { availableAt: new Date(0) } });

    await expect(claimNextGenerationWorkItem()).resolves.toBeNull();
    const confirmed = await prisma.message.findUniqueOrThrow({ where: { id: reply.message.id } });
    expect(confirmed).toMatchObject({
      deliveryStatus: "SENT",
      externalMessageId: "synthetic-provider-message-id",
      content: { generationDeliveryResult: { kind: "answer", bodyHash: citationBodyHash(text) } },
    });
    expect(await prisma.outboxEvent.findUniqueOrThrow({ where: { id: f.outboxId } }))
      .toMatchObject({ status: "PROCESSED", attemptCount: leaseAttempt });
    expect(await prisma.messageDeliveryAttempt.findUniqueOrThrow({
      where: { messageId_attemptNumber: { messageId: reply.message.id, attemptNumber: leaseAttempt } },
    })).toMatchObject({ status: "CONFIRMED", attemptPhase: "COMPLETED", externalMessageId: "synthetic-provider-message-id" });
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).freeRepliesUsed).toBe(1);
    await expect(claimNextGenerationWorkItem()).resolves.toBeNull();
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: f.conversationId } })).freeRepliesUsed).toBe(1);
  });
});
