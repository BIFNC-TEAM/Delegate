import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { Prisma } from "@prisma/client";
import { prisma } from "../src/prisma";
import * as memoryUse from "../src/memory-use-execution";
import { createAgentContextAuthorization, captureAgentExecutionSources, persistAgentExecutionSourceReceipt, isAgentContextArtifactAuthorized, readInterruptedV2Generation } from "../src/agent-context-authorization";
import {
  admitGenerationMessageProviderDelivery, completeInlineGenerationRun, editConversationMessage, markGenerationDeliveryComplete,
  prepareGenerationMessageChannelDelivery, recordGenerationMessageProviderAcceptance,
} from "../src/conversation-platform";
import { allocateEpisodeCitationSource } from "../src/citation-persistence";
import { loadSafeCitationHistory } from "../src/citation-history";
import { CITATION_HISTORY_UNAVAILABLE } from "../src/citation-history-types";
import { prepared, fixture, nextRun, addKnowledge, webObservation, digest } from "./citation-postgres-fixture";
import { DelegateAgentV2, createV2PairedConversationHistory } from "../../model-runtime/src/v2";
import { createModels, fauxAssistantMessage, fauxProvider } from "../../model-runtime/tests/faux-source-fixture";

const enabled = process.env.DELEGATE_CITATION_POSTGRES_E2E === "1";
if (enabled) { const url = new URL(process.env.DATABASE_URL ?? ""); if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/delegate_citation_test") throw new Error("isolated_citation_database_required"); }
const suite = enabled ? describe : describe.skip;

suite("safe citation conversation history on real PostgreSQL", () => {
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { await prisma.$disconnect(); });
  it.each([0, 1, 2])("registers and rechecks empty history with a %i byte budget", async (byteBudget) => {
    const { input } = await fixture();
    const guard = await createAgentContextAuthorization(input);
    const history = await loadSafeCitationHistory({ ...input, byteBudget });
    expect(history.messages).toEqual([]);
    await guard.registerDerivedHistory(history);
    await expect(loadSafeCitationHistory({ ...input, byteBudget })).resolves.toEqual(history);
    await guard.check("model");
    await guard.check("release");
    await expect(guard.registerDerivedHistory({
      ...history,
      proof: { ...history.proof, transcriptHash: "0".repeat(64) },
    })).rejects.toThrow("authorization_failed");
  });
  it.each(["web", "telegram", "matrix"] as const)("projects only complete delivered pairs on %s", async sourceChannel => {
    const first = await fixture(sourceChannel);
    await createAgentContextAuthorization(first.input);
    const complete = (input: typeof first.input, replyText: string) => completeInlineGenerationRun({
      ...input,
      replyText,
      senderDisplayName: "Synthetic",
      countUsage: false,
      completeOutbox: false,
    });
    const delivered = await complete(first.input, "Visible second option");
    await prisma.message.update({ where: { id: delivered.message.id }, data: { deliveryStatus: "SENT" } });
    const queued = await nextRun(first);
    await createAgentContextAuthorization(queued.input);
    await complete(queued.input, "Unsent internal answer");

    const followUp = await nextRun(first);
    const guard = await createAgentContextAuthorization(followUp.input);
    const history = await loadSafeCitationHistory({ ...followUp.input, byteBudget: 20_000 });
    expect(history.messages.map(message => [message.role, message.text])).toEqual([
      ["user", first.input.userText],
      ["assistant", "Visible second option"],
    ]);
    await guard.registerDerivedHistory(history);
    await guard.check("model");
  });
  it("excludes a legacy tool protocol reply and its paired question from subsequent model input", async () => {
    const first = await fixture();
    await createAgentContextAuthorization(first.input);
    const reply = await completeInlineGenerationRun({
      ...first.input, replyText: "Original", senderDisplayName: "Synthetic", countUsage: false, completeOutbox: false,
    });
    // Simulate an already delivered reply predating the protocol guard.
    await prisma.message.update({ where: { id: reply.message.id }, data: {
      deliveryStatus: "SENT", text: '<｜｜DSML｜｜ invoke name="read_authorized_knowledge">private-marker',
    } });
    const next = await nextRun(first);
    await createAgentContextAuthorization(next.input);
    const history = await loadSafeCitationHistory({ ...next.input, byteBudget: 20_000 });
    expect(history.messages).toEqual([]);
    expect(history.proof.pairs).toHaveLength(0);
  });

  it.each([0, 1])("rechecks revoked history when the first dispatch retained %i pairs", async historyPairCount => {
    const f = await prepared(true);
    await allocateEpisodeCitationSource({ ...f.input, source: f.source });
    await finish(f, "原事实", [{ start: 0, end: 3, sourceIds: ["1"] }]);
    const current = await nextRun(f);
    const guard = await createAgentContextAuthorization(current.input);
    const history = await loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 });
    expect(history.proof.pairs).toHaveLength(1);
    await guard.registerDerivedHistory(history, { trackDispatch: true });
    await guard.preparePublicKnowledgeDispatch([], () => ({ accepted: true, historyPairCount }));
    // A later trim cannot drop the first dispatch's authorization dependency.
    await guard.preparePublicKnowledgeDispatch([], () => ({ accepted: true, historyPairCount: 0 }));
    await prisma.knowledgeAssetRepresentative.updateMany({ where: { assetId: f.assetId, representativeId: f.repId }, data: { enabled: false } });
    if (historyPairCount === 0) {
      await expect(guard.check("release")).resolves.toBeUndefined();
    } else {
      await expect(guard.check("release")).rejects.toThrow("authorization_failed");
      await prisma.outboxEvent.update({ where: { id: current.input.outboxId }, data: { attemptCount: 2 } });
      await expect(readInterruptedV2Generation({ ...current.input, leaseAttempt: 2 })).resolves.toEqual({
        preparation: null, canUseRunEvidence: false,
      });
    }
  });
  it("does not admit a historical answer while its only source is being withdrawn", async () => {
    const first = await prepared(true);
    await allocateEpisodeCitationSource({ ...first.input, source: first.source });
    await finish(first, "原事实", [{ start: 0, end: 3, sourceIds: ["1"] }]);
    const current = await nextRun(first);
    const guard = await createAgentContextAuthorization(current.input);
    const history = await loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 });
    expect(history.proof.pairs).toHaveLength(1);
    await guard.registerDerivedHistory(history, { trackDispatch: true });
    const dispatch = () => guard.preparePublicKnowledgeDispatch([], () => ({ accepted: true, historyPairCount: 1 }));

    await prisma.$transaction(async tx => {
      await tx.knowledgeAssetRepresentative.updateMany({
        where: { assetId: first.assetId, representativeId: first.repId }, data: { enabled: false },
      });
      await expect(dispatch()).rejects.toThrow("agent_context_temporarily_unavailable");
    });
    await expect(dispatch()).rejects.toThrow("authorization_failed");
    const run = await prisma.generationRun.findUniqueOrThrow({ where: { id: current.runId } });
    expect(run.contextSnapshot).not.toHaveProperty("v2ModelDispatch");
  });
  it.each(["input", "output"] as const)("projects a decorated private delivery and then omits the pair when its original %s changes", async change => {
    const first = await fixture("telegram");
    await createAgentContextAuthorization(first.input);
    const replyText = "Visible answer";
    const deliveryText = `${replyText}\n\nChannel footer`;
    const reply = await completeInlineGenerationRun({
      ...first.input, replyText, senderDisplayName: "Synthetic", countUsage: false, completeOutbox: false,
    });
    const delivery = { ...first.input, outputMessageId: reply.message.id };
    const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(delivery);
    const admitted = { ...delivery, deliveryAdmission, externalMessageId: "111" };
    await admitGenerationMessageProviderDelivery({ ...admitted, deliveryText });
    await recordGenerationMessageProviderAcceptance(admitted);
    await markGenerationDeliveryComplete(admitted);
    const stored = await prisma.message.findUniqueOrThrow({ where: { id: reply.message.id } });
    expect(stored.content).toMatchObject({ generationDeliveryResult: { bodyHash: digest(deliveryText), originalBodyHash: digest(replyText) } });

    const beforeEdit = await nextRun(first);
    const history = await loadSafeCitationHistory({ ...beforeEdit.input, byteBudget: 20_000 });
    expect(history.messages.map(message => message.text)).toEqual([first.input.userText, replyText]);
    if (change === "input") {
      await editConversationMessage({ representativeSlug: first.slug, conversationId: first.conversationId,
        messageId: first.messageId, text: "Changed question", editedBy: "visitor" });
    } else {
      await prisma.message.update({ where: { id: reply.message.id }, data: { text: "Changed stored answer" } });
    }
    const afterEdit = await nextRun(first);
    expect((await loadSafeCitationHistory({ ...afterEdit.input, byteBudget: 20_000 })).messages).toEqual([]);
  });
  it("preserves acknowledged usage and refuses a second dispatch after the worker lease changes", async () => {
    const { input, outboxId, runId } = await fixture();
    const guard = await createAgentContextAuthorization(input);
    const history = await loadSafeCitationHistory({ ...input, byteBudget: 20_000 });
    await guard.registerDerivedHistory(history, { trackDispatch: true });
    await guard.preparePublicKnowledgeDispatch([], () => ({ accepted: true, historyPairCount: 0 }));
    await guard.recordModelUsage({ inputTokens: 50, outputTokens: 10, costUsd: 0.025 });
    await prisma.outboxEvent.update({ where: { id: outboxId }, data: { attemptCount: 2 } });
    const resumed = { ...input, leaseAttempt: 2 };
    expect(await readInterruptedV2Generation(resumed)).toEqual({ preparation: null, canUseRunEvidence: true });
    await expect(guard.recordModelUsage({ inputTokens: 0, outputTokens: 0, costUsd: 0 })).rejects.toThrow();
    await expect(createAgentContextAuthorization(resumed).then(next => next.preparePublicKnowledgeDispatch([], () => ({
      accepted: true, historyPairCount: 0,
    })))).rejects.toThrow("authorization_failed");
    const persisted = await prisma.generationRun.findUniqueOrThrow({ where: { id: runId } });
    expect(persisted).toMatchObject({ inputTokens: 50, outputTokens: 10, costCents: 3 });
  });
  it("waits on the same generation run row before preparing a model dispatch", async () => {
    const { input, runId } = await fixture();
    const guard = await createAgentContextAuthorization(input);
    const history = await loadSafeCitationHistory({ ...input, byteBudget: 0 });
    await guard.registerDerivedHistory(history, { trackDispatch: true });
    const prepare = vi.fn(() => ({ accepted: true, historyPairCount: 0 }));
    const dispatch = () => guard.preparePublicKnowledgeDispatch([], prepare);
    let settled: Promise<PromiseSettledResult<Awaited<ReturnType<typeof dispatch>>>[]> | undefined;
    try {
      await prisma.$transaction(async tx => {
        const [holder] = await tx.$queryRaw<Array<{ pid: number }>>`
          SELECT pg_backend_pid() AS pid FROM "GenerationRun" WHERE "id" = ${runId} FOR UPDATE
        `;
        expect(holder).toBeDefined();
        settled = Promise.allSettled([dispatch()]);
        const deadline = Date.now() + 4_000;
        let waiting: { pid: number } | undefined;
        do {
          [waiting] = await tx.$queryRaw<Array<{ pid: number }>>`
            SELECT pid FROM pg_locks
            WHERE NOT granted AND ${holder!.pid}::integer = ANY(pg_blocking_pids(pid))
          `;
          if (!waiting) await wait(15);
        } while (!waiting && Date.now() < deadline);
        expect(waiting?.pid, "dispatch must wait on the connection holding this run row").toBeDefined();
        expect(waiting?.pid).not.toBe(holder!.pid);
        expect(prepare).not.toHaveBeenCalled();
      }, { timeout: 8_000 });
      expect(await settled!).toEqual([{ status: "fulfilled", value: { eligible: [], prepared: { accepted: true, historyPairCount: 0 } } }]);
      expect(prepare).toHaveBeenCalledExactlyOnceWith([]);
      expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
        contextSnapshot: { v2ModelDispatch: { leaseAttempt: 1, calls: 1 } },
      });
    } finally {
      await settled;
    }
  }, 12_000);
  it.each(["P1017", "P2024"])("retries cumulative usage on %s and interruption reads on write conflict", async usageFailureCode => {
    const { input, outboxId, runId } = await fixture();
    const guard = await createAgentContextAuthorization(input);
    const history = await loadSafeCitationHistory({ ...input, byteBudget: 0 });
    await guard.registerDerivedHistory(history, { trackDispatch: true });
    await guard.preparePublicKnowledgeDispatch([], () => ({ accepted: true, historyPairCount: 0 }));
    const transaction = vi.spyOn(prisma, "$transaction");
    transaction.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("Synthetic connection interruption", {
      code: usageFailureCode, clientVersion: Prisma.prismaVersion.client,
    }));
    await guard.recordModelUsage({ inputTokens: 50, outputTokens: 10, costUsd: 0.025 });
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({
      inputTokens: 50, outputTokens: 10, costCents: 3,
    });

    await prisma.outboxEvent.update({ where: { id: outboxId }, data: { attemptCount: 2 } });
    transaction.mockClear();
    transaction.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError("Synthetic write conflict", {
      code: "P2034", clientVersion: Prisma.prismaVersion.client,
    }));
    await expect(readInterruptedV2Generation({ ...input, leaseAttempt: 2 })).resolves.toEqual({ preparation: null, canUseRunEvidence: true });
    expect(transaction).toHaveBeenCalledTimes(2);
  });
  it.each(["intake", "handoff", "compute", "other_input"])("limits interruption cautions to effects associated with this input (%s)", async effect => {
    const f = await fixture();
    const guard = await createAgentContextAuthorization(f.input);
    const history = await loadSafeCitationHistory({ ...f.input, byteBudget: 0 });
    await guard.registerDerivedHistory(history, { trackDispatch: true });
    await guard.preparePublicKnowledgeDispatch([], () => ({ accepted: true, historyPairCount: 0 }));
    if (effect === "intake") {
      await prisma.message.update({ where: { id: f.messageId }, data: { content: { serviceRequest: { version: 1, type: "intake" } } } });
    } else if (effect === "compute") {
      await prisma.computeSession.create({ data: { representativeId: f.repId, conversationId: f.conversationId, generationRunId: f.runId,
        requestedBy: "AUDIENCE", baseImage: "synthetic", leaseTokenHash: digest(randomUUID()) } });
    } else {
      await prisma.message.create({ data: { conversationId: f.conversationId, senderType: "SYSTEM",
        clientMessageId: `service-handoff:${effect === "handoff" ? f.messageId : randomUUID()}` } });
    }
    await prisma.outboxEvent.update({ where: { id: f.outboxId }, data: { attemptCount: 2 } });
    const recovery = await readInterruptedV2Generation({ ...f.input, leaseAttempt: 2 });
    expect(recovery).toEqual({ preparation: null, canUseRunEvidence: true, ...(effect === "other_input" ? {} : { checkOperation: true }) });
  });
  it.each(["draft", "published"])("recovers an existing %s by its original business ID after the lease expires", async status => {
    const f = await fixture();
    const scope = await prisma.representative.findUniqueOrThrow({ where: { id: f.repId }, select: { ownerId: true } });
    const guard = await createAgentContextAuthorization(f.input);
    const history = await loadSafeCitationHistory({ ...f.input, byteBudget: 0 });
    await guard.registerDerivedHistory(history, { trackDispatch: true });
    await guard.preparePublicKnowledgeDispatch([], () => ({ accepted: true, historyPairCount: 0 }));
    const saved = await prisma.serviceRequestPreparation.create({ data: {
      ownerId: scope.ownerId, representativeId: f.repId, representativeVersionId: f.versionId, conversationId: f.conversationId,
      contactId: f.contactId, audienceIdentityId: f.audienceId, sourceMessageId: f.messageId, actorRole: "visitor", mode: "initial",
      idempotencyKey: `recovery-${f.messageId}`, payloadHash: digest("synthetic"), payload: {}, revision: 3, status,
    } });
    await prisma.outboxEvent.update({ where: { id: f.outboxId }, data: { attemptCount: 2 } });
    const recovery = await readInterruptedV2Generation({ ...f.input, leaseAttempt: 2 });
    expect(recovery).toEqual({ preparation: { id: saved.id, revision: 3, status }, canUseRunEvidence: true });
    expect(await prisma.serviceRequestPreparation.count({ where: { conversationId: f.conversationId } })).toBe(1);
  });
  it("keeps paired roles, masks only a revoked explicit range and proves the actual model input", async () => {
    const f = await prepared(true);
    await allocateEpisodeCitationSource({ ...f.input, source: f.source });
    const original = "资料事实；通用建议";
    const result = await finish(f, original, [{ start: 0, end: 4, sourceIds: ["1"] }]);
    const current = await nextRun(f);
    const guard = await createAgentContextAuthorization(current.input);
    const safe = await loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 });
    expect(safe.messages.map(message => message.role)).toEqual(["user", "assistant"]);
    expect(safe.messages[1]!.text).toBe(original);
    await guard.registerDerivedHistory(safe);
    const retry = await loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 });
    expect(retry.proof).toEqual(safe.proof);
    await guard.registerDerivedHistory(retry);
    await guard.check("model"); await guard.check("release");
    await prisma.knowledgeAssetRepresentative.updateMany({ where: { assetId: f.assetId, representativeId: f.repId }, data: { enabled: false } });
    await expect(guard.check("model")).rejects.toThrow("authorization_failed");
    const next = await nextRun(f);
    const nextGuard = await createAgentContextAuthorization(next.input);
    const sanitized = await loadSafeCitationHistory({ ...next.input, byteBudget: 20_000 });
    expect(sanitized.messages[1]!.text).toBe(`${CITATION_HISTORY_UNAVAILABLE}；通用建议`);
    await nextGuard.registerDerivedHistory(sanitized);
    const faux = fauxProvider({ tokensPerSecond: 1000000 });
    faux.setResponses([context => {
      expect(context.messages[0]?.role).toBe("user"); expect(context.messages[1]?.role).toBe("assistant");
      expect(JSON.stringify(context.messages)).not.toContain("资料事实");
      expect(JSON.stringify(context.messages)).toContain("通用建议");
      expect(context.messages.at(-1)).toMatchObject({ role: "user", content: "next" });
      return fauxAssistantMessage("已理解历史限制。");
    }]);
    const models = createModels(); models.setProvider(faux.provider);
    const binding = { model: faux.getModel(), provider: "faux", modelId: "faux", streamFn: models.streamSimple.bind(models) };
    await new DelegateAgentV2().run({ requestId: next.runId, sessionId: f.conversationId, scope: f.conversationId, userText: "next", timezone: "UTC",
      model: binding, tools: [], citationSourceNumber: async () => "1", history: createV2PairedConversationHistory(sanitized.messages, binding),
      context: { traceId: next.runId, runId: next.runId, sessionId: f.conversationId, timezone: "UTC", attachments: [], idempotencyKey: next.runId },
      authorize: boundary => nextGuard.check(boundary) });
    expect((await prisma.message.findUniqueOrThrow({ where: { id: result.message.id } })).text).toBe(original);
    expect(JSON.stringify(sanitized.proof)).not.toContain("资料事实");
  });
  it("checks repeated public acquisitions once per origin and masks only affected ranges after revocation", async () => {
    const f = await prepared(true);
    await allocateEpisodeCitationSource({ ...f.input, source: f.source });
    const second = await addKnowledge(f);
    await f.guard.registerKnowledge(second.runId, [second.itemId]);
    await allocateEpisodeCitationSource({ ...f.input, source: { id: second.itemId, channel: "knowledge", title: "second" } });
    const parts = Array.from({ length: 12 }, (_, i) => String(i).padStart(2, "0"));
    await finish(f, parts.join("/"), parts.map((_, i) => ({
      start: i * 3, end: i * 3 + 2, sourceIds: i % 3 === 0 ? ["1", "2"] : i % 3 === 1 ? ["1"] : ["2"],
    })), [f.source.id, second.itemId]);
    const current = await nextRun(f);
    const checks = vi.spyOn(memoryUse, "revalidateMemoryUseContextSourcesInTransaction");
    const read = () => loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 });
    expect((await read()).messages[1]!.text).toBe(parts.join("/"));
    expect(checks).toHaveBeenCalledOnce();
    expect(new Set(checks.mock.calls[0]![1].itemIds)).toEqual(new Set([f.source.id, second.itemId]));
    checks.mockClear();
    await prisma.knowledgeAssetRepresentative.updateMany({ where: { assetId: f.assetId, representativeId: f.repId }, data: { enabled: false } });
    expect((await read()).messages[1]!.text).toBe(parts.map((part, i) => i % 3 === 2 ? part : CITATION_HISTORY_UNAVAILABLE).join("/"));
    expect(checks.mock.calls.length).toBeLessThanOrEqual(3);
  });
  it("masks the whole multi-source range if just one source is revoked", async () => {
    const f = await prepared(true);
    await allocateEpisodeCitationSource({ ...f.input, source: f.source });
    const second = await addKnowledge(f);
    await f.guard.registerKnowledge(second.runId, [second.itemId]);
    expect(await allocateEpisodeCitationSource({ ...f.input, source: { id: second.itemId, channel: "knowledge", title: "second" } })).toBe("2");
    await finish(f, "组合事实；其他文字", [{ start: 0, end: 4, sourceIds: ["1", "2"] }], [f.source.id, second.itemId]);
    await prisma.knowledgeAssetRepresentative.updateMany({ where: { assetId: f.assetId, representativeId: f.repId }, data: { enabled: false } });
    const current = await nextRun(f);
    const safe = await loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 });
    expect(safe.messages[1]!.text).toBe(`${CITATION_HISTORY_UNAVAILABLE}；其他文字`);
  });
  it("handles old dependent answers conservatively without inventing ranges", async () => {
    const f = await prepared(true);
    await finish(f, "旧依赖回答 [S:0123456789abcdef01234567]");
    const current = await nextRun(f);
    expect((await loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 })).messages[1]!.text).toContain("旧依赖回答");
    await prisma.knowledgeAssetRepresentative.updateMany({ where: { assetId: f.assetId, representativeId: f.repId }, data: { enabled: false } });
    expect((await loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 })).messages[1]!.text).toBe(CITATION_HISTORY_UNAVAILABLE);
  });
  it("keeps source-free legacy answers and masks known dependencies that cannot be verified", async () => {
    const f = await fixture(); await createAgentContextAuthorization(f.input);
    const old = await completeInlineGenerationRun({ ...f.input, conversationId: f.conversationId, replyText: "旧通用回答", senderDisplayName: "Synthetic", countUsage: false, completeOutbox: true });
    const current = await nextRun(f);
    expect((await loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 })).messages[1]!.text).toBe("旧通用回答");
    await prisma.message.update({ where: { id: old.message.id }, data: { content: { publicSources: [{ title: "unverifiable legacy source", channel: "knowledge" }] } } });
    expect((await loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 })).messages[1]!.text).toBe(CITATION_HISTORY_UNAVAILABLE);
  });
  it("preserves legacy history when the account merged another Web thread", async () => {
    const f = await fixture();
    const thread = `web:${randomUUID()}`;
    await prisma.conversation.update({ where: { id: f.conversationId }, data: { channelThreadId: thread } });
    await completeInlineGenerationRun({ ...f.input, replyText: "届时请选择第二个方案。", senderDisplayName: "Synthetic", countUsage: false });
    await prisma.audienceIdentity.create({ data: {
      audienceKey: `web:${randomUUID()}`, status: "MERGED", mergedIntoId: f.audienceId,
    } });
    const current = await nextRun(f);
    expect((await loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 })).messages[1]?.text).toBe("届时请选择第二个方案。");

    await prisma.audienceIdentity.create({ data: { audienceKey: thread, status: "MERGED", mergedIntoId: f.audienceId } });
    expect((await loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 })).messages).toEqual([]);
  });
  it("loads at most eight recent complete pairs and removes oldest whole pairs for bytes", async () => {
    const f = await fixture(); let input = f.input;
    for (let index = 0; index < 10; index++) {
      await createAgentContextAuthorization(input);
      await completeInlineGenerationRun({ ...input, conversationId: f.conversationId, replyText: `answer-${index}`, senderDisplayName: "Synthetic", countUsage: false, completeOutbox: true, citationRanges: [] });
      input = (await nextRun(f)).input;
    }
    const full = await loadSafeCitationHistory({ ...input, byteBudget: 20_000 });
    expect(full.proof.pairs).toHaveLength(8);
    expect(full.messages.filter(message => message.role === "assistant").map(message => message.text)).toEqual(Array.from({ length: 8 }, (_, i) => `answer-${i + 2}`));
    const bytes = Buffer.byteLength(JSON.stringify(full.messages.slice(-4)), "utf8");
    const cropped = await loadSafeCitationHistory({ ...input, byteBudget: bytes });
    expect(cropped.messages).toEqual(full.messages.slice(-4));
    expect(cropped.proof.pairs).toHaveLength(2);
    expect((await loadSafeCitationHistory({ ...input, byteBudget: 0 })).messages).toEqual([]);
  });
  it("enforces the strict one-hour model boundary while retaining historical file access", async () => {
    const f = await fixture(); const guard = await createAgentContextAuthorization(f.input);
    const web = await webObservation(f, guard);
    await allocateEpisodeCitationSource({ ...f.input, source: web.source, receiptReference: web.reference });
    await completeInlineGenerationRun({ ...f.input, conversationId: f.conversationId, replyText: "网页事实；其他文字", senderDisplayName: "Synthetic", countUsage: false, completeOutbox: true,
      citationRanges: [{ start: 0, end: 4, sourceIds: ["1"] }] });
    const current = await nextRun(f); const nextGuard = await createAgentContextAuthorization(current.input);
    const source = await prisma.episodeCitationSource.findFirstOrThrow({ where: { episodeId: f.episodeId } });
    const time = Date.parse((source.metadata as { observedAt: string }).observedAt);
    const now = vi.spyOn(Date, "now").mockReturnValue(time + 3600_000);
    const exact = await loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 });
    expect(exact.messages[1]!.text).toBe("网页事实；其他文字");
    await nextGuard.registerDerivedHistory(exact);
    const captured = await captureAgentExecutionSources({ runId: current.runId, kind: "derived_python" });
    const artifactScope = { representativeId: f.repId, conversationId: f.conversationId, contactId: f.contactId };
    const session = await prisma.computeSession.create({ data: { ...artifactScope, representativeVersionId: f.versionId, generationRunId: current.runId,
      requestedBy: "AUDIENCE", baseImage: "synthetic", leaseTokenHash: digest(randomUUID()) } });
    const execution = await prisma.toolExecution.create({ data: { sessionId: session.id, capability: "EXEC", status: "SUCCEEDED", finishedAt: new Date() } });
    const artifact = await prisma.artifact.create({ data: { ...artifactScope, sessionId: session.id, toolExecutionId: execution.id,
      kind: "JSON", bucket: "synthetic", objectKey: randomUUID(), mimeType: "application/json", sizeBytes: 2, sha256: digest("{}") } });
    await prisma.$transaction(tx => persistAgentExecutionSourceReceipt(tx, execution.id, captured!));
    now.mockReturnValue(time + 3600_001);
    await expect(nextGuard.check("model")).rejects.toThrow("authorization_failed");
    expect(await isAgentContextArtifactAuthorized({ runId: current.runId, representativeId: f.repId, conversationId: f.conversationId,
      audienceIdentityId: f.audienceId, toolExecutionId: execution.id, artifactId: artifact.id })).toBe(true);
    await expect(loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 })).rejects.toThrow("authorization_failed");
    const later = await nextRun(f);
    const expired = await loadSafeCitationHistory({ ...later.input, byteBudget: 20_000 });
    expect(expired.messages[1]!.text).toBe(`${CITATION_HISTORY_UNAVAILABLE}；其他文字`);
  });
  it("rejects corrupted Web observations even while they remain inside the model window", async () => {
    const f = await fixture(); const guard = await createAgentContextAuthorization(f.input);
    const web = await webObservation(f, guard);
    await expect(guard.check("model")).resolves.toBeUndefined();
    await prisma.artifact.update({ where: { id: web.source.id }, data: { sha256: digest("changed") } });
    await expect(guard.check("model")).rejects.toThrow("authorization_failed");
  });
  it("rejects copied proofs across identities or episodes", async () => {
    const a = await prepared(); await allocateEpisodeCitationSource({ ...a.input, source: a.source });
    await finish(a, "事实", [{ start: 0, end: 2, sourceIds: ["1"] }]);
    const current = await nextRun(a);
    const safe = await loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 });
    const b = await fixture(); const other = await createAgentContextAuthorization(b.input);
    await expect(other.registerDerivedHistory(safe)).rejects.toThrow();
    const episode = await prisma.conversationEpisode.create({ data: { conversationId: a.conversationId, representativeVersionId: a.versionId, sequence: 2 } });
    await prisma.conversation.update({ where: { id: a.conversationId }, data: { activeEpisodeId: episode.id } });
    const next = await nextRun({ ...a, episodeId: episode.id }); const otherEpisode = await createAgentContextAuthorization(next.input);
    await expect(otherEpisode.registerDerivedHistory(safe)).rejects.toThrow();
    expect((await loadSafeCitationHistory({ ...next.input, byteBudget: 20_000 })).messages).toEqual([]);
  });
  it.each(["redaction", "retention", "memory_disabled"])("rejects a signed history after %s and does not load invalid pairs", async change => {
    const f = await prepared(true); await allocateEpisodeCitationSource({ ...f.input, source: f.source });
    const old = await finish(f, "原事实", [{ start: 0, end: 3, sourceIds: ["1"] }]);
    const current = await nextRun(f); const guard = await createAgentContextAuthorization(current.input);
    const safe = await loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 }); await guard.registerDerivedHistory(safe);
    if (change === "redaction") await prisma.message.update({ where: { id: old.message.id }, data: { redactedAt: new Date() } });
    if (change === "retention") await prisma.message.update({ where: { id: old.message.id }, data: { retentionExpiresAt: new Date(Date.now() - 1) } });
    if (change === "memory_disabled") await prisma.representativeMemoryPolicy.upsert({ where: { representativeId: f.repId }, create: { representativeId: f.repId, namespaceKey: `citation-test-${f.repId}`, contactMemoryCrossChannelEnabled: false, shortTermMemoryEnabled: false }, update: { shortTermMemoryEnabled: false } });
    await expect(guard.check("model")).rejects.toThrow(); await expect(guard.check("release")).rejects.toThrow();
    await expect(loadSafeCitationHistory({ ...current.input, byteBudget: 20_000 })).rejects.toThrow();
    const later = await nextRun(f);
    expect((await loadSafeCitationHistory({ ...later.input, byteBudget: 20_000 })).messages).toEqual([]);
  });
});

function finish(f: Awaited<ReturnType<typeof prepared>>, text: string, ranges?: Array<{ start: number; end: number; sourceIds: string[] }>, items = [f.source.id]) {
  return completeInlineGenerationRun({ ...f.input, conversationId: f.conversationId, replyText: text, senderDisplayName: "Synthetic", countUsage: false, completeOutbox: true,
    ...(ranges ? { citationRanges: ranges } : {}), memoryUse: { runId: f.knowledge.runId, outcome: "completed", injectedItemIds: items, citedItemIds: items } });
}
