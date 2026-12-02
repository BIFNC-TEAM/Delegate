import { setTimeout as wait } from "node:timers/promises";
import type { Prisma } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";
import { AgentContextAuthorizationError, AgentContextTemporaryError } from "@delegate/runtime";
import { createAgentContextAuthorization } from "../src/agent-context-authorization";
import { allocateEpisodeCitationSource } from "../src/citation-persistence";
import {
  completeInlineGenerationRun, failGenerationRun, getPublicConversationHistory, getPublicGenerationRunSnapshot,
  markGenerationDeliveryComplete, prepareGenerationMessageChannelDelivery, GenerationMemoryDeliveryBlockedError,
} from "../src/conversation-platform";
import { failMemoryUseRunInTransaction, recordMemoryUseSearchHitsInTransaction } from "../src/memory-use-execution";
import { getPublicCitationSources } from "../src/public-citation-sources";
import { prisma } from "../src/prisma";
import { canary, digest, fixture, prepared, webObservation } from "./citation-postgres-fixture";

const enabled = process.env.DELEGATE_R009_POSTGRES_E2E === "1";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (!["localhost", "127.0.0.1", "postgres"].includes(url.hostname) || url.pathname !== "/delegate_r009_lock_test") {
    throw new Error("An isolated delegate_r009_lock_test database is required");
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function pauseOnAdvisoryLock<T>(
  takeLock: (tx: Prisma.TransactionClient) => Promise<unknown>,
  operation: () => Promise<T>,
  whileBlocked: () => Promise<unknown>,
) {
  const locked = deferred();
  const proceed = deferred();
  let backendPid = 0;
  const blocker = prisma.$transaction(async tx => {
    const [backend] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    backendPid = backend!.pid;
    await takeLock(tx);
    locked.resolve();
    await proceed.promise;
  }, { timeout: 12_000 });
  let settled: Promise<[PromiseSettledResult<T>]> | undefined;
  try {
    await Promise.race([locked.promise, blocker.then(() => { throw new Error("Expected to hold the test advisory lock"); })]);
    settled = Promise.allSettled([operation()]);
    await waitForBlockedTransaction(backendPid);
    await whileBlocked();
  } finally {
    proceed.resolve();
    await Promise.all([blocker, settled]);
  }
  return (await settled!)[0];
}

async function waitForBlockedTransaction(backendPid: number) {
  const deadline = Date.now() + 5_000;
  do {
    const [row] = await prisma.$queryRaw<Array<{ blocked: boolean }>>`
      SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database()
          AND wait_event_type = 'Lock'
          AND ${backendPid}::integer = ANY(pg_blocking_pids(pg_stat_activity.pid))
      ) AS blocked
    `;
    if (row?.blocked) return;
    await wait(15);
  } while (Date.now() < deadline);
  throw new Error("The competing transaction did not wait on the expected backend");
}

function pauseBeforeWrite(tx: Prisma.TransactionClient, model: "memoryUseItem" | "memoryUseRun", method: "create" | "update", pause: () => Promise<void>) {
  const delegate = new Proxy(tx[model], {
    get(target, key, receiver) {
      const operation = Reflect.get(target, key, receiver);
      if (key !== method) return operation;
      return async (args: unknown) => {
        await pause();
        return operation.call(target, args);
      };
    },
  });
  return new Proxy(tx, { get: (target, key, receiver) => key === model ? delegate : Reflect.get(target, key, receiver) });
}

async function overlap<T, U>(
  model: "memoryUseItem" | "memoryUseRun",
  method: "create" | "update",
  first: (tx: Prisma.TransactionClient) => Promise<T>,
  second: () => Promise<U>,
) {
  const paused = deferred();
  const proceed = deferred();
  let backendPid = 0;
  const firstResult = prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL deadlock_timeout = '150ms'`;
    const [backend] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    backendPid = backend!.pid;
    return first(pauseBeforeWrite(tx, model, method, async () => {
      paused.resolve();
      await proceed.promise;
    }));
  }, { timeout: 12_000 });
  const firstSettled = Promise.allSettled([firstResult]);
  let secondSettled: Promise<[PromiseSettledResult<U>]> | undefined;
  try {
    await Promise.race([paused.promise, firstResult.then(() => { throw new Error("Expected a database write"); })]);
    secondSettled = Promise.allSettled([second()]);
    await waitForBlockedTransaction(backendPid);
  } finally {
    proceed.resolve();
    await Promise.all([firstSettled, secondSettled]);
  }
  return Promise.all([firstResult, secondSettled!.then(([result]) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  })]);
}

const suite = enabled ? describe : describe.skip;

async function addPublicProjection(f: Awaited<ReturnType<typeof fixture>>, resourceKey: string, asset = false) {
  const resource = {
    representativeId: f.repId,
    publishedVersionId: f.versionId,
    sourceKind: asset ? "KNOWLEDGE_ASSET" as const : "REPRESENTATIVE_VERSION_RESOURCE" as const,
    resourceKey,
    knowledgeAssetId: asset ? f.assetId : null,
    contentHash: digest(canary),
  };
  if (!asset) await prisma.representativeVersionResource.create({ data: { ...resource, safeText: canary } });
  const projection = await prisma.publicKnowledgeProjectionItem.create({ data: {
    ...resource,
    remoteUri: `viking://resources/delegate/reps/${f.slug}/versions/${f.versionId}/${resourceKey}`,
    projectedAt: new Date(),
  } });
  return { sourceKind: "PUBLIC_KNOWLEDGE" as const, publicKnowledgeProjectionId: projection.id };
}

// The first two cases fail with 40P01 against the be90f23 implementation.
// The barrier above verifies the competing backend actually waits on the first.
suite("r009 concurrent knowledge ledger operations on PostgreSQL", () => {
  afterAll(async () => { await prisma.$disconnect(); });

  it("retains both sources when a search overlaps source authorization", async () => {
    const f = await prepared(true);
    const hit = await addPublicProjection(f, "identity/profile.md");

    const [result] = await overlap("memoryUseItem", "create",
      (tx) => recordMemoryUseSearchHitsInTransaction(tx, {
        useRunId: f.knowledge.runId,
        hits: [hit],
      }),
      () => f.guard.registerKnowledge(f.knowledge.runId, [f.knowledge.itemId]),
    );
    expect(result.eligibleItems).toHaveLength(1);
    const newItemId = result.eligibleItems[0]!.memoryUseItemId;
    await f.guard.registerKnowledge(f.knowledge.runId, [newItemId]);
    expect(f.guard.memorySources().itemIds).toEqual([f.knowledge.itemId, newItemId].sort());
  }, 16_000);

  it("finishes both generation and ledger failure without a deadlock", async () => {
    const f = await prepared(true);
    await overlap("memoryUseRun", "update",
      (tx) => failMemoryUseRunInTransaction(tx, f.knowledge.runId, "memory_ledger_failed"),
      () => failGenerationRun({ ...f.input, retryable: false, errorCode: "fixture", errorMessage: "Fixture failure" }),
    );

    await expect(prisma.generationRun.findUnique({ where: { id: f.runId } })).resolves.toMatchObject({ status: "FAILED" });
    await expect(prisma.memoryUseRun.findUnique({ where: { id: f.knowledge.runId } })).resolves.toMatchObject({ status: "FAILED" });
  }, 16_000);

  it("merges successful batches, skips withdrawn assets and exposes only the sources used", async () => {
    const f = await fixture();
    const guard = await createAgentContextAuthorization(f.input);
    await expect(guard.exposePublicKnowledge([])).resolves.toEqual([]);
    await expect(guard.exposePublicKnowledge(["never-admitted"])).rejects.toBeInstanceOf(AgentContextAuthorizationError);
    const one = await addPublicProjection(f, "identity/profile.md");
    const two = await addPublicProjection(f, "faq/index.md");
    const withdrawn = await addPublicProjection(f, `knowledge/${f.assetId}.md`, true);
    const setAssetEnabled = (enabled: boolean) => prisma.knowledgeAssetRepresentative.updateMany({
      where: { assetId: f.assetId, representativeId: f.repId }, data: { enabled },
    });
    await setAssetEnabled(false);
    const [first, second] = await Promise.all([
      guard.admitPublicKnowledge({ hits: [one, two, withdrawn] }),
      guard.admitPublicKnowledge({ hits: [two] }),
    ]);
    expect(first.eligibleItems).toHaveLength(2);
    expect(second.eligibleItems).toEqual([first.eligibleItems[1]]);
    expect(first.run.id).toBe(second.run.id);
    expect(guard.memorySources().itemIds).toEqual([]);
    const source = { id: first.eligibleItems[0]!.memoryUseItemId, title: "Synthetic", channel: "knowledge" as const };
    await expect(allocateEpisodeCitationSource({ ...f.input, source })).resolves.toBe("1");
    await expect(allocateEpisodeCitationSource({ ...f.input, source })).resolves.toBe("1");
    await setAssetEnabled(true);
    const candidate = await guard.admitPublicKnowledge({ hits: [withdrawn] });
    expect(candidate.eligibleItems).toHaveLength(1);
    await guard.exposePublicKnowledge([source.id]);
    await setAssetEnabled(false);
    await expect(guard.check("release")).resolves.toBeUndefined();
    expect(guard.memorySources().itemIds).toEqual([source.id]);
    await expect(guard.exposePublicKnowledge([source.id, candidate.eligibleItems[0]!.memoryUseItemId]))
      .resolves.toEqual([source.id]);
    expect(guard.memorySources().itemIds).toEqual([source.id]);
    await expect(guard.exposePublicKnowledge(["never-admitted"]))
      .rejects.toBeInstanceOf(AgentContextAuthorizationError);
  });

  it("retries only the rolled-back transaction and leaves a concurrently queued batch usable", async () => {
    const f = await fixture();
    const guard = await createAgentContextAuthorization(f.input);
    const first = await addPublicProjection(f, "identity/profile.md");
    const failing = await addPublicProjection(f, "faq/index.md");
    const surviving = await addPublicProjection(f, "materials/index.md");
    await prisma.$executeRaw`CREATE SEQUENCE r009_attempts`;
    await prisma.$executeRaw`
      CREATE FUNCTION r009_fail_batch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW."searchRank" = 79 THEN
          PERFORM nextval('r009_attempts');
          RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'r009 controlled rollback';
        END IF;
        RETURN NEW;
      END
      $$
    `;
    await prisma.$executeRaw`
      CREATE TRIGGER r009_fail_batch BEFORE INSERT ON "MemoryUseItem"
      FOR EACH ROW EXECUTE FUNCTION r009_fail_batch()
    `;
    try {
      const [failed, succeeded] = await Promise.allSettled([
        guard.admitPublicKnowledge({ hits: [first, { ...failing, searchRank: 79 }] }),
        guard.admitPublicKnowledge({ hits: [surviving] }),
      ]);
      expect(failed).toMatchObject({ status: "rejected", reason: expect.any(AgentContextTemporaryError) });
      expect(succeeded.status).toBe("fulfilled");
      if (succeeded.status !== "fulfilled") throw succeeded.reason;
      const ledger = await prisma.memoryUseItem.findMany({ where: { useRunId: succeeded.value.run.id } });
      expect(ledger.map(item => item.publicKnowledgeProjectionId)).toEqual([surviving.publicKnowledgeProjectionId]);
      expect(await prisma.$queryRaw`SELECT last_value::int AS attempts FROM r009_attempts`).toEqual([{ attempts: 3 }]);
      await guard.exposePublicKnowledge([ledger[0]!.id]);
      await expect(guard.check("release")).resolves.toBeUndefined();
    } finally {
      await prisma.$executeRaw`DROP TRIGGER r009_fail_batch ON "MemoryUseItem"`;
      await prisma.$executeRaw`DROP FUNCTION r009_fail_batch()`;
      await prisma.$executeRaw`DROP SEQUENCE r009_attempts`;
    }
  });

  it("keeps reviewed candidates out of the live proof until the entire dispatch is ready", async () => {
    const f = await fixture();
    const guard = await createAgentContextAuthorization(f.input);
    const earlier = await addPublicProjection(f, "identity/profile.md");
    const withdrawn = await addPublicProjection(f, `knowledge/${f.assetId}.md`, true);
    const other = await addPublicProjection(f, "faq/index.md");
    const { eligibleItems: [first, retiring, next] } = await guard.admitPublicKnowledge({ hits: [earlier, withdrawn, other] });
    await guard.exposePublicKnowledge([first!.memoryUseItemId]);
    await expect(guard.reviewPublicKnowledgeBatch([retiring!.memoryUseItemId])).resolves.toEqual([retiring!.memoryUseItemId]);
    expect(guard.memorySources().itemIds).toEqual([first!.memoryUseItemId]);
    await prisma.knowledgeAssetRepresentative.updateMany({ where: { assetId: f.assetId, representativeId: f.repId }, data: { enabled: false } });
    await expect(guard.reviewPublicKnowledgeBatch([next!.memoryUseItemId])).resolves.toEqual([next!.memoryUseItemId]);
    await expect(guard.exposePublicKnowledge([retiring!.memoryUseItemId, next!.memoryUseItemId])).resolves.toEqual([next!.memoryUseItemId]);
    expect(guard.memorySources().itemIds).toEqual([first!.memoryUseItemId, next!.memoryUseItemId].sort());
  });

  it("blocks a later dispatch when a source already sent to the model is withdrawn", async () => {
    const f = await prepared(true);
    const other = await addPublicProjection(f, "faq/index.md");
    const { eligibleItems: [next] } = await f.guard.admitPublicKnowledge({ hits: [other] });
    await f.guard.reviewPublicKnowledgeBatch([next!.memoryUseItemId]);
    await prisma.knowledgeAssetRepresentative.updateMany({ where: { assetId: f.assetId, representativeId: f.repId }, data: { enabled: false } });
    await expect(f.guard.exposePublicKnowledge([next!.memoryUseItemId])).rejects.toBeInstanceOf(AgentContextAuthorizationError);
  });

  it("rejects a withdrawal committed after the enqueue transaction starts but before its source check", async () => {
    const f = await prepared(true);
    const enqueue = await pauseOnAdvisoryLock(
      tx => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${f.conversationId}))`,
      () => completeInlineGenerationRun({ ...f.input, replyText: "Verified answer", senderDisplayName: "Synthetic",
        intent: "agent_v2", countUsage: true, completeOutbox: false,
        memoryUse: { runId: f.knowledge.runId, outcome: "completed", injectedItemIds: [f.source.id], citedItemIds: [] },
      }),
      async () => expect(await prisma.knowledgeAssetRepresentative.updateMany({
        where: { assetId: f.assetId, representativeId: f.repId }, data: { enabled: false },
      })).toMatchObject({ count: 1 }),
    );
    expect(enqueue).toMatchObject({ status: "rejected", reason: expect.any(AgentContextAuthorizationError) });
    expect(await prisma.generationRun.findUnique({ where: { id: f.runId } })).toMatchObject({ outputMessageId: null });
    expect(await prisma.conversation.findUnique({ where: { id: f.conversationId } })).toMatchObject({ freeRepliesUsed: 0 });
  }, 16_000);

  it("reports an authorization failure for a cited reply withdrawn before enqueue", async () => {
    const f = await prepared(true);
    await allocateEpisodeCitationSource({ ...f.input, source: f.source });
    await prisma.knowledgeAssetRepresentative.updateMany({ where: { assetId: f.assetId, representativeId: f.repId }, data: { enabled: false } });
    const replyText = "Verified answer";
    await expect(completeInlineGenerationRun({ ...f.input, intent: "agent_v2", replyText, senderDisplayName: "Synthetic",
      countUsage: true, completeOutbox: false, citationRanges: [{ start: 0, end: replyText.length, sourceIds: ["1"] }],
      memoryUse: { runId: f.knowledge.runId, outcome: "completed", injectedItemIds: [f.source.id], citedItemIds: [f.source.id] },
    })).rejects.toBeInstanceOf(AgentContextAuthorizationError);
    expect(await prisma.generationRun.findUnique({ where: { id: f.runId } })).toMatchObject({ outputMessageId: null });
    expect(await prisma.conversation.findUnique({ where: { id: f.conversationId } })).toMatchObject({ freeRepliesUsed: 0 });
  });

  it.each(["none", "before preparation", "after preparation", "during publication", "legacy", "other source revoked", "changed body"])("withholds reply, ranges and notice until authorized delivery (withdrawal: %s)", async (withdrawal) => {
    const f = await prepared(withdrawal !== "none");
    const observation = withdrawal === "other source revoked" ? await webObservation(f, f.guard) : undefined;
    const audienceId = `r009-${f.runId}`;
    await prisma.conversation.update({ where: { id: f.conversationId }, data: { channelThreadId: `web:${audienceId}` } });
    const coordinates = { representativeSlug: f.slug, audienceIdentityId: f.audienceId, audienceId };
    await allocateEpisodeCitationSource({ ...f.input, source: f.source });
    const text = "Verified answer";
    const { message } = await completeInlineGenerationRun({ ...f.input, replyText: text, senderDisplayName: "Synthetic",
      ...(withdrawal === "legacy" ? {} : { intent: "agent_v2" }),
      countUsage: true, completeOutbox: false, publicKnowledgeIncomplete: true,
      citationRanges: [{ start: 0, end: text.length, sourceIds: ["1"] }],
      memoryUse: { runId: f.knowledge.runId, outcome: "completed", injectedItemIds: [f.source.id], citedItemIds: [f.source.id] },
    });
    const range = await prisma.messageCitationRange.findFirstOrThrow({ where: { messageId: message.id } });
    const readSources = () => getPublicCitationSources({ ...coordinates, messageId: message.id, rangeId: range.id });
    const snapshot = () => getPublicGenerationRunSnapshot({ ...coordinates, runId: f.runId });
    const history = () => getPublicConversationHistory(coordinates);
    const expectHidden = async (status: string) => {
      expect(await snapshot()).toEqual({ id: f.runId, status });
      expect((await history()).messages.map(item => item.id)).not.toContain(message.id);
      await expect(readSources()).rejects.toMatchObject({ status: 404 });
      expect((await history()).freeRepliesUsed).toBe(0);
    };
    await expectHidden("processing");
    const delivery = { ...f.input, outputMessageId: message.id };
    const withdraw = () => prisma.knowledgeAssetRepresentative.updateMany({
      where: { assetId: f.assetId, representativeId: f.repId }, data: { enabled: false },
    });
    if (["legacy", "other source revoked", "changed body"].includes(withdrawal)) {
      await withdraw();
      if (observation) await prisma.toolExecution.delete({ where: { id: observation.reference.split(":")[0]! } });
      if (withdrawal === "changed body") await prisma.message.update({ where: { id: message.id }, data: { text: "Changed reply" } });
      await expect(prepareGenerationMessageChannelDelivery(delivery)).rejects.toBeInstanceOf(GenerationMemoryDeliveryBlockedError);
      await expectHidden("canceled");
      return;
    }
    if (withdrawal === "before preparation") await withdraw();
    const preparation = await prepareGenerationMessageChannelDelivery(delivery);
    expect(preparation.publicKnowledgeIncomplete).toBe(true);
    await expectHidden("processing");
    const publish = () => markGenerationDeliveryComplete({ ...delivery, deliveryAdmission: preparation.deliveryAdmission });
    if (withdrawal === "after preparation") await withdraw();
    if (withdrawal === "during publication") {
      await prisma.$executeRaw`
        CREATE FUNCTION r009_pause_sent() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(593009, 1);
          RETURN NEW;
        END
        $$
      `;
      await prisma.$executeRaw`
        CREATE TRIGGER r009_pause_sent BEFORE UPDATE ON "Message"
        FOR EACH ROW WHEN (OLD."deliveryStatus" <> 'SENT' AND NEW."deliveryStatus" = 'SENT')
        EXECUTE FUNCTION r009_pause_sent()
      `;
      try {
        const result = await pauseOnAdvisoryLock(
          tx => tx.$executeRaw`SELECT pg_advisory_xact_lock(593009, 1)`, publish,
          async () => { await expectHidden("processing"); await withdraw(); },
        );
        expect(result).toMatchObject({ status: "fulfilled" });
      } finally {
        await prisma.$executeRaw`DROP TRIGGER r009_pause_sent ON "Message"`;
        await prisma.$executeRaw`DROP FUNCTION r009_pause_sent()`;
      }
    } else {
      await publish();
    }
    const published = { id: message.id, text, publicKnowledgeIncomplete: true, citationRanges: [{ id: range.id, start: 0, end: text.length }] };
    expect(await snapshot()).toMatchObject({ status: "completed", message: published });
    expect((await history()).messages).toContainEqual(expect.objectContaining(published));
    await expect(readSources()).resolves.toMatchObject(withdrawal === "none"
      ? { status: "available", sources: [{ title: f.source.title }] }
      : { status: "unavailable" });
    expect((await history()).freeRepliesUsed).toBe(1);
    await Promise.allSettled([publish()]);
    expect((await history()).freeRepliesUsed).toBe(1);
  }, 16_000);
});
