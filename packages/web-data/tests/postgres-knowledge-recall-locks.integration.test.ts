import { setTimeout as wait } from "node:timers/promises";
import { Prisma } from "@prisma/client";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AgentContextAuthorizationError, AgentContextTemporaryError, AgentContextUnavailableError } from "@delegate/runtime";
import { createAgentContextAuthorization } from "../src/agent-context-authorization";
import { allocateEpisodeCitationSource } from "../src/citation-persistence";
import {
  completeInlineGenerationRun, failGenerationRun, getPublicConversationHistory, getPublicGenerationRunSnapshot,
  markGenerationDeliveryComplete, prepareGenerationMessageChannelDelivery, GenerationMemoryDeliveryBlockedError,
} from "../src/conversation-platform";
import { failMemoryUseRunInTransaction, recordMemoryUseSearchHitsInTransaction } from "../src/memory-use-execution";
import { getPublicCitationSources } from "../src/public-citation-sources";
import { prisma } from "../src/prisma";
import { addKnowledge, canary, digest, fixture, prepared, webObservation } from "./citation-postgres-fixture";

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

async function pauseOnDatabaseLock<T>(
  takeLock: (tx: Prisma.TransactionClient) => Promise<unknown>,
  operation: () => Promise<T>,
  whileBlocked: (waitingPid: number) => Promise<unknown>,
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
    await Promise.race([locked.promise, blocker.then(() => { throw new Error("Expected to hold the test database lock"); })]);
    settled = Promise.allSettled([operation()]);
    const waiting = await waitForBlockedTransaction(backendPid);
    await whileBlocked(waiting.pid);
  } finally {
    proceed.resolve();
    await Promise.all([blocker, settled]);
  }
  return (await settled!)[0];
}

async function waitForBlockedTransaction(backendPid: number) {
  const deadline = Date.now() + 5_000;
  do {
    const [row] = await prisma.$queryRaw<Array<{ pid: number; waitEvent: string }>>`
      SELECT pid, wait_event AS "waitEvent"
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND ${backendPid}::integer = ANY(pg_blocking_pids(pid))
    `;
    if (row) return row;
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

  it("reconnects during a read-only review and resumes with the same candidate", async () => {
    const f = await fixture();
    const guard = await createAgentContextAuthorization(f.input);
    const source = await addPublicProjection(f, "identity/profile.md");
    const admitted = await guard.admitPublicKnowledge({ hits: [source] });
    const ids = admitted.eligibleItems.map(item => item.memoryUseItemId);
    expect(ids).toHaveLength(1);
    const connection = new Prisma.PrismaClientInitializationError("synthetic connection failure", "fixture", "P1001");
    const transaction = vi.spyOn(prisma, "$transaction")
      .mockRejectedValueOnce(connection)
      .mockRejectedValueOnce(connection);
    try {
      await expect(guard.reviewPublicKnowledgeBatch(ids)).resolves.toEqual(ids);
      expect(transaction).toHaveBeenCalledTimes(3);
      expect(guard.memorySources().itemIds).toEqual([]);
    } finally {
      transaction.mockRestore();
    }
  }, 16_000);

  it("stops after three reconnect attempts and does not replay a write with an unknown outcome", async () => {
    const f = await prepared(true);
    const connection = new Prisma.PrismaClientKnownRequestError("synthetic connection closed", {
      code: "P1017", clientVersion: "fixture",
    });
    const transaction = vi.spyOn(prisma, "$transaction").mockRejectedValue(connection);
    try {
      const proof = f.guard.snapshot();
      await expect(f.guard.check("model")).rejects.toMatchObject({
        name: "AgentContextUnavailableError", cause: connection,
      });
      expect(transaction).toHaveBeenCalledTimes(4);
      transaction.mockClear();
      await expect(f.guard.exposePublicKnowledge([f.knowledge.itemId])).rejects.toBeInstanceOf(AgentContextUnavailableError);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(f.guard.snapshot()).toEqual(proof);
    } finally {
      transaction.mockRestore();
    }
  }, 16_000);

  it("does not reconnect for a verified denial or an unclassified error", async () => {
    const f = await prepared(true);
    await prisma.knowledgeAssetRepresentative.updateMany({
      where: { assetId: f.assetId, representativeId: f.repId }, data: { enabled: false },
    });
    const transaction = vi.spyOn(prisma, "$transaction");
    try {
      await expect(f.guard.check("model")).rejects.toBeInstanceOf(AgentContextAuthorizationError);
      expect(transaction).toHaveBeenCalledTimes(1);
      const fault = new Error("synthetic internal failure");
      transaction.mockClear().mockRejectedValueOnce(fault);
      await expect(f.guard.check("model")).rejects.toMatchObject({ name: "AgentContextUnavailableError", cause: fault });
      expect(transaction).toHaveBeenCalledTimes(1);
    } finally {
      transaction.mockRestore();
    }
  }, 16_000);

  it("retains both sources when a search overlaps legacy source registration", async () => {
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

  it("takes the run advisory lock before the lease during admission and generation completion", async () => {
    const f = await fixture();
    const guard = await createAgentContextAuthorization(f.input);
    const first = await addPublicProjection(f, "identity/profile.md");
    const later = await addPublicProjection(f, "faq/index.md");
    const initial = await guard.admitPublicKnowledge({ hits: [first] });
    const injectedId = initial.eligibleItems[0]!.memoryUseItemId;
    await expect(guard.exposePublicKnowledge([injectedId])).resolves.toEqual([injectedId]);

    let completion: ReturnType<typeof completeInlineGenerationRun> | undefined;
    try {
      const admission = await pauseOnDatabaseLock(
        tx => tx.$queryRaw`SELECT id FROM "OutboxEvent" WHERE id = ${f.outboxId} FOR UPDATE`,
        () => guard.admitPublicKnowledge({ hits: [later] }),
        async admissionPid => {
          // Admission is waiting for the lease. Its run lock must already keep
          // the independent completion transaction from reaching that lease.
          const [lock] = await prisma.$queryRaw<Array<{ available: boolean }>>`
            SELECT pg_try_advisory_xact_lock(hashtext(${f.runId})) AS available
          `;
          expect(lock?.available, "admission must hold the run advisory lock while waiting for the lease").toBe(false);
          completion = completeInlineGenerationRun({ ...f.input, replyText: "Verified answer", senderDisplayName: "Synthetic",
            intent: "agent_v2", countUsage: false, completeOutbox: false,
            memoryUse: { runId: initial.run.id, outcome: "completed", injectedItemIds: [injectedId], citedItemIds: [] },
          });
          void completion.catch(() => undefined);
          expect(await waitForBlockedTransaction(admissionPid)).toMatchObject({ waitEvent: "advisory" });
        },
      );
      expect(admission.status).toBe("fulfilled");
      if (admission.status === "rejected") throw admission.reason;
      expect(admission.value.run.id).toBe(initial.run.id);
      expect(admission.value.eligibleItems).toHaveLength(1);
      const candidateId = admission.value.eligibleItems[0]!.memoryUseItemId;
      const { message } = await completion!;
      await expect(prisma.generationRun.findUniqueOrThrow({ where: { id: f.runId } }))
        .resolves.toMatchObject({ status: "COMPLETED", outputMessageId: message.id });
      await expect(prisma.memoryUseItem.findMany({ where: { useRunId: initial.run.id }, select: { id: true, injectedAt: true } }))
        .resolves.toEqual(expect.arrayContaining([
          { id: injectedId, injectedAt: expect.any(Date) },
          { id: candidateId, injectedAt: null },
        ]));
    } finally {
      await completion?.catch(() => undefined);
    }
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
    const candidates = [retiring!.memoryUseItemId, next!.memoryUseItemId];
    const snapshotQuery = { where: { id: f.runId }, select: { contextSnapshot: true } } as const;
    const before = await prisma.generationRun.findUniqueOrThrow(snapshotQuery);
    const refuse = vi.fn(() => ({ accepted: false, error: "context_limit" }));
    await expect(guard.preparePublicKnowledgeDispatch(candidates, refuse)).resolves.toEqual({
      eligible: [next!.memoryUseItemId], prepared: { accepted: false, error: "context_limit" },
    });
    expect(refuse).toHaveBeenCalledExactlyOnceWith([next!.memoryUseItemId]);
    expect(guard.memorySources().itemIds).toEqual([first!.memoryUseItemId]);
    expect(await prisma.generationRun.findUniqueOrThrow(snapshotQuery)).toEqual(before);
    await expect(guard.preparePublicKnowledgeDispatch(candidates, eligible => ({ accepted: true, eligible }))).resolves.toEqual({
      eligible: [next!.memoryUseItemId], prepared: { accepted: true, eligible: [next!.memoryUseItemId] },
    });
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

  it.each(["disabled", "OWNER_ONLY", "ORGANIZATION_SHARED"] as const)("rejects a withdrawal (%s) committed after the enqueue transaction starts but before its source check", async change => {
    const f = await prepared(true);
    const enqueue = await pauseOnDatabaseLock(
      tx => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${f.conversationId}))`,
      () => completeInlineGenerationRun({ ...f.input, replyText: "Verified answer", senderDisplayName: "Synthetic",
        intent: "agent_v2", countUsage: true, completeOutbox: false,
        memoryUse: { runId: f.knowledge.runId, outcome: "completed", injectedItemIds: [f.source.id], citedItemIds: [] },
      }),
      async () => {
        if (change !== "disabled") {
          await prisma.knowledgeAsset.update({ where: { id: f.assetId }, data: { visibility: change } });
        } else {
          expect(await prisma.knowledgeAssetRepresentative.updateMany({
            where: { assetId: f.assetId, representativeId: f.repId }, data: { enabled: false },
          })).toMatchObject({ count: 1 });
        }
      },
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

  it.each([
    "none", "asset unchanged", "before preparation", "after preparation", "during publication", "legacy", "changed body",
    "web receipt after preparation", "public knowledge and web receipt after preparation", "OWNER_ONLY", "ORGANIZATION_SHARED",
  ])("withholds reply, ranges and notice until authorized delivery (withdrawal: %s)", async (withdrawal) => {
    const f = await fixture();
    const guard = await createAgentContextAuthorization(f.input);
    const revokeWebReceipt = withdrawal === "web receipt after preparation" || withdrawal === "public knowledge and web receipt after preparation";
    // Capture the web receipt before registering the knowledge item so the
    // webpage does not itself depend on the public source being withdrawn.
    const observation = withdrawal === "after preparation" || revokeWebReceipt ? await webObservation(f, guard) : undefined;
    const knowledge = await addKnowledge(f, withdrawal !== "none");
    if (withdrawal !== "none") {
      await prisma.knowledgeAsset.update({ where: { id: f.assetId }, data: { title: "Private draft title" } });
    }
    await guard.registerKnowledge(knowledge.runId, [knowledge.itemId]);
    const source = { id: knowledge.itemId, title: "Synthetic", channel: "knowledge" as const };
    const audienceId = `r009-${f.runId}`;
    await prisma.conversation.update({ where: { id: f.conversationId }, data: { channelThreadId: `web:${audienceId}` } });
    const coordinates = { representativeSlug: f.slug, audienceIdentityId: f.audienceId, audienceId };
    const sourceIds = [await allocateEpisodeCitationSource({ ...f.input, source })];
    if (observation) {
      sourceIds.push(await allocateEpisodeCitationSource({ ...f.input, source: observation.source, receiptReference: observation.reference }));
    }
    const text = "Verified answer";
    const { message } = await completeInlineGenerationRun({ ...f.input, replyText: text, senderDisplayName: "Synthetic",
      ...(withdrawal === "legacy" ? {} : { intent: "agent_v2" }),
      countUsage: true, completeOutbox: false, publicKnowledgeIncomplete: true,
      citationRanges: [{ start: 0, end: text.length, sourceIds }],
      memoryUse: { runId: knowledge.runId, outcome: "completed", injectedItemIds: [source.id], citedItemIds: [source.id] },
    });
    if (withdrawal !== "none") {
      expect(await prisma.messageCitation.findFirstOrThrow({
        where: { messageId: message.id, knowledgeAssetId: f.assetId }, select: { title: true },
      })).toEqual({ title: "Synthetic source" });
    }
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
    if (withdrawal === "legacy" || withdrawal === "changed body") {
      await withdraw();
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
    if (observation && revokeWebReceipt) {
      if (withdrawal === "public knowledge and web receipt after preparation") await withdraw();
      await prisma.toolExecution.delete({ where: { id: observation.reference.split(":")[0]! } });
      await expect(publish()).rejects.toBeInstanceOf(GenerationMemoryDeliveryBlockedError);
      await expectHidden("canceled");
      return;
    }
    // R009 approves this exact Web reply at enqueue. Live citation access
    // still ends immediately when the asset's visibility changes.
    if (withdrawal === "OWNER_ONLY" || withdrawal === "ORGANIZATION_SHARED") {
      await prisma.knowledgeAsset.update({ where: { id: f.assetId }, data: { visibility: withdrawal } });
    }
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
        const result = await pauseOnDatabaseLock(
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
    const withdrawn = withdrawal !== "none" && withdrawal !== "asset unchanged";
    const current = (await snapshot())?.message;
    const restored = (await history()).messages.find(entry => entry.id === message.id);
    for (const visible of [current, restored]) {
      expect(visible).toMatchObject(published);
      if (withdrawn) {
        expect(visible?.citations).toEqual([]);
        expect(visible).not.toHaveProperty("displayAck");
      } else {
        expect(visible?.citations).toHaveLength(1);
        expect(visible).toHaveProperty("displayAck");
        if (withdrawal === "asset unchanged") expect(visible?.citations[0]?.title).toBe("Synthetic source");
      }
    }
    expect(await snapshot()).toMatchObject({ status: "completed" });
    await expect(readSources()).resolves.toMatchObject(!withdrawn
      ? { status: "available", sources: [{ title: source.title }] }
      : { status: "unavailable" });
    expect((await history()).freeRepliesUsed).toBe(1);
    await Promise.allSettled([publish()]);
    expect((await history()).freeRepliesUsed).toBe(1);
  }, 16_000);
});
