import { Prisma } from "@prisma/client";
import { AgentContextAuthorizationError } from "@delegate/runtime";
import { citationHistoryScopeInTransaction, matchesStoredCitationInput, readStoredCitationScope, revalidateCitationHistoryAcquisitionInTransaction, type CitationHistoryScope } from "./agent-context-authorization";
import {
  citationBodyHash, citationFingerprint, parseCitationAcquisition, readCitationRangesInTransaction,
  readDeliveredCitationOriginInTransaction, readHistoricalCitationAcquisition, readHistoricalPublicCitationProjectionInTransaction,
  type CitationAcquisition,
} from "./citation-persistence";
import { CITATION_HISTORY_UNAVAILABLE, derivedCitationHistorySchema, type CitationHistoryMessage, type DerivedCitationHistoryProof } from "./citation-history-types";
import { fenceGenerationWorkLease } from "./conversation-platform";
import { prisma } from "./prisma";
import { isPrismaWriteConflict, POSTGRES_LOCK_NOT_AVAILABLE } from "./prisma-write-conflict-retry";

type Tx = Prisma.TransactionClient;
const object = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
const reject = (): never => { throw new AgentContextAuthorizationError(); };
const alive = (message: { redactedAt: Date | null; retentionExpiresAt: Date | null }) => !message.redactedAt && (!message.retentionExpiresAt || message.retentionExpiresAt > new Date());

function historyBytes(messages: CitationHistoryMessage[]) {
  return messages.length ? Buffer.byteLength(JSON.stringify(messages), "utf8") : 0;
}

async function authorized(tx: Tx, scope: CitationHistoryScope, originRunId: string, acquisition: unknown, modelTime: number, lockPublicKnowledge?: true) {
  const parsed = parseCitationAcquisition(acquisition);
  if (!parsed) return false;
  try {
    await revalidateCitationHistoryAcquisitionInTransaction(tx, scope, originRunId, parsed,
      { modelTime, ...(lockPublicKnowledge ? { lockPublicKnowledge } : {}) });
    return true;
  } catch (error) {
    // The admission lock uses NOWAIT. Retry the whole transaction if an owner
    // write is in progress instead of interpreting contention as withdrawal.
    if (lockPublicKnowledge && isPrismaWriteConflict(error, [POSTGRES_LOCK_NOT_AVAILABLE])) throw error;
    return false;
  }
}

async function projectAnswer(tx: Tx, scope: CitationHistoryScope, run: { id: string; contextSnapshot: unknown }, message: { id: string; text: string; content: unknown }, modelTime: number,
  origin: Awaited<ReturnType<typeof readDeliveredCitationOriginInTransaction>>, lockPublicKnowledge?: true) {
  const content = object(message.content);
  const deliveryResult = object(content.generationDeliveryResult);
  if (deliveryResult.kind === "source_verification_notice") {
    return { text: CITATION_HISTORY_UNAVAILABLE, annotationHash: citationFingerprint(deliveryResult) };
  }
  if (content.citationProtocol === "reference-v1") {
    const ranges = await readCitationRangesInTransaction(tx, message.id, message.text);
    if (!ranges) return { text: CITATION_HISTORY_UNAVAILABLE, annotationHash: citationFingerprint(["corrupt", content.citationManifest]) };
    let text = message.text;
    for (const range of [...ranges].reverse()) {
      const checks = await Promise.all(range.sources.map(async item => {
        if (!origin) return false;
        const acquisition = readHistoricalCitationAcquisition(origin, item.source, item.acquisition);
        if (!acquisition) return false;
        if (origin.merged) {
          const projection = await readHistoricalPublicCitationProjectionInTransaction(tx, origin, item.source, acquisition);
          if (!projection) return false;
        }
        return authorized(tx, scope, run.id, acquisition, modelTime, lockPublicKnowledge);
      }));
      if (checks.some(value => !value)) text = text.slice(0, range.start) + CITATION_HISTORY_UNAVAILABLE + text.slice(range.end);
    }
    return { text, annotationHash: citationFingerprint(ranges) };
  }

  // Legacy records have no trustworthy sentence-level mapping. Only ledger
  // links and server-owned receipts count as dependencies; never match titles.
  const [citations, memory] = await Promise.all([
    tx.messageCitation.findMany({ where: { messageId: message.id }, include: { memoryUseItem: { select: { id: true, useRunId: true } } } }),
    tx.memoryUseRun.findUnique({ where: { generationRunId_conversationId: { generationRunId: run.id, conversationId: scope.conversationId } }, select: { id: true, injectedCount: true, citedCount: true, items: { where: { OR: [{ injectedAt: { not: null } }, { citedAt: { not: null } }] }, select: { id: true } } } }),
  ]);
  const context = object(object(run.contextSnapshot).agentContextAuthorization);
  const remote = Array.isArray(context.remote) ? context.remote : [];
  const dependencies: CitationAcquisition[] = [
    ...(memory?.items ?? []).map(item => ({ kind: "memory" as const, useRunId: memory!.id, itemId: item.id })),
    ...remote.flatMap(item => { const parsed = parseCitationAcquisition({ kind: "remote", ...object(item) }); return parsed ? [parsed] : []; }),
  ];
  const missing = citations.some(citation => !citation.memoryUseItem) || (memory?.injectedCount ?? 0) > (memory?.items.length ?? 0)
    || remote.length !== dependencies.filter(item => item.kind === "remote").length;
  const knownPublic = Array.isArray(content.publicSources) && content.publicSources.length > 0;
  const traceSources = object(object(run.contextSnapshot).agentTrace).sources;
  const known = citations.length > 0 || dependencies.length > 0 || knownPublic || (memory?.injectedCount ?? 0) > 0 || (memory?.citedCount ?? 0) > 0
    || (Array.isArray(traceSources) && traceSources.length > 0) || /\[S:[^\]\s]+\]/u.test(message.text);
  const checks = await Promise.all(dependencies.map(item => authorized(tx, scope, run.id, item, modelTime, lockPublicKnowledge)));
  const valid = !missing && (!known || (!origin?.merged && dependencies.length > 0)) && checks.every(Boolean);
  return { text: known && !valid ? CITATION_HISTORY_UNAVAILABLE : message.text,
    annotationHash: citationFingerprint([citations.map(citation => ({ id: citation.id, memoryUseItem: citation.memoryUseItem })), dependencies, knownPublic]) };
}

async function projectPair(tx: Tx, scope: CitationHistoryScope, runId: string, modelTime: number, lockPublicKnowledge?: true) {
  const current = await tx.message.findUniqueOrThrow({ where: { id: scope.inputMessageId }, select: { createdAt: true } });
  const run = await tx.generationRun.findFirst({ where: { id: runId, conversationId: scope.conversationId, episodeId: scope.episodeId,
    representativeVersionId: scope.representativeVersionId, status: "COMPLETED" }, include: { inputMessage: true, outputMessage: true } });
  if (!run || !run.outputMessage || run.inputMessage.senderType !== "AUDIENCE" || run.outputMessage.senderType !== "REPRESENTATIVE"
    || run.outputMessage.deliveryStatus !== "SENT"
    || run.inputMessage.episodeId !== scope.episodeId || run.outputMessage.episodeId !== scope.episodeId
    || run.inputMessage.conversationId !== scope.conversationId || run.outputMessage.conversationId !== scope.conversationId
    || run.inputMessage.createdAt >= current.createdAt || run.outputMessage.createdAt >= current.createdAt
    || !alive(run.inputMessage) || !alive(run.outputMessage) || !run.inputMessage.text || !run.outputMessage.text) return reject();
  const status = object(object(run.contextSnapshot).agentTrace).status;
  if (status && !["completed", "partial"].includes(status)) return reject();
  const storedScope = readStoredCitationScope(run.contextSnapshot);
  if (storedScope && !matchesStoredCitationInput(run.contextSnapshot, run.inputMessageId, run.inputMessage.text)) return reject();
  if (!storedScope && run.inputMessage.editedAt && run.inputMessage.editedAt > run.outputMessage.createdAt) return reject();
  const originalBodyHash = object(object(run.outputMessage.content).generationDeliveryResult).originalBodyHash;
  // Private transports can decorate the sent text. Its hash is separate from
  // the stored output that is paired with the original visitor input here.
  if (originalBodyHash !== undefined && originalBodyHash !== citationBodyHash(run.outputMessage.text)) return reject();
  const origin = storedScope ? await readDeliveredCitationOriginInTransaction(tx, run.id, run.outputMessage.id) : null;
  if (storedScope && (!origin || origin.currentScope.audienceIdentityId !== scope.audienceIdentityId
    || origin.currentScope.sourceChannel !== scope.sourceChannel)) return reject();
  if (!storedScope && scope.sourceChannel === "web" && scope.audienceIdentityId) {
    const conversation = await tx.conversation.findUnique({ where: { id: scope.conversationId }, select: { channelThreadId: true } });
    // The Web thread ID is the anonymous browser's audience key. A merge in a
    // different browser tells us nothing about legacy turns in this thread.
    if (conversation?.channelThreadId && await tx.audienceIdentity.findFirst({
      where: { audienceKey: conversation.channelThreadId, status: "MERGED", mergedIntoId: scope.audienceIdentityId },
      select: { id: true },
    })) return reject();
  }
  const projected = await projectAnswer(tx, scope, run, { ...run.outputMessage, text: run.outputMessage.text }, modelTime, origin, lockPublicKnowledge);
  const messages: CitationHistoryMessage[] = [
    { id: run.inputMessageId, role: "user", text: run.inputMessage.text, timestamp: run.inputMessage.createdAt.getTime() },
    { id: run.outputMessage.id, role: "assistant", text: projected.text, timestamp: run.outputMessage.createdAt.getTime() },
  ];
  return { messages, proof: { runId, inputMessageId: run.inputMessageId, outputMessageId: run.outputMessage.id,
    inputHash: citationFingerprint([run.inputMessage.text, run.inputMessage.createdAt]), outputHash: citationFingerprint([run.outputMessage.text, run.outputMessage.createdAt]),
    annotationHash: projected.annotationHash, derivedHash: citationFingerprint(projected.text) } };
}

export async function loadHistoricalPublicProjectionIdsInTransaction(tx: Tx, scope: CitationHistoryScope) {
  if (scope.sourceChannel !== "web" || !scope.episodeId) return [];
  const policy = await tx.representativeMemoryPolicy.findUnique({
    where: { representativeId: scope.representativeId }, select: { shortTermMemoryEnabled: true },
  });
  if (policy?.shortTermMemoryEnabled === false) return [];
  const current = await tx.message.findUniqueOrThrow({ where: { id: scope.inputMessageId }, select: { createdAt: true } });
  const visibleMessage = {
    conversationId: scope.conversationId, episodeId: scope.episodeId, redactedAt: null, createdAt: { lt: current.createdAt },
    OR: [{ retentionExpiresAt: null }, { retentionExpiresAt: { gt: new Date() } }],
  };
  const runs = await tx.generationRun.findMany({
    where: {
      conversationId: scope.conversationId, episodeId: scope.episodeId, representativeVersionId: scope.representativeVersionId,
      status: "COMPLETED",
      inputMessage: { ...visibleMessage, senderType: "AUDIENCE" },
      outputMessage: { ...visibleMessage, senderType: "REPRESENTATIVE", deliveryStatus: "SENT" },
    },
    distinct: ["inputMessageId"],
    orderBy: [{ inputMessage: { createdAt: "desc" } }, { id: "desc" }],
    take: 8,
    select: { id: true, outputMessage: { select: { id: true, text: true } } },
  });
  const ids = new Set<string>();
  for (const run of runs) {
    const output = run.outputMessage;
    if (!output?.text) continue;
    const origin = await readDeliveredCitationOriginInTransaction(tx, run.id, output.id).catch(error => {
      if (error instanceof AgentContextAuthorizationError) return null;
      throw error;
    });
    if (!origin || origin.currentScope.audienceIdentityId !== scope.audienceIdentityId) continue;
    const ranges = await readCitationRangesInTransaction(tx, output.id, output.text);
    for (const range of ranges ?? []) {
      for (const item of range.sources) {
        const acquisition = readHistoricalCitationAcquisition(origin, item.source, item.acquisition);
        if (!acquisition) continue;
        const projection = await readHistoricalPublicCitationProjectionInTransaction(tx, origin, item.source, acquisition);
        if (projection) ids.add(projection.id);
      }
    }
  }
  return [...ids];
}

/** Current request/system/tools retain their own reserved byte budget. Drop
 * oldest complete pairs rather than slicing either role or inventing a pair.
 */
export async function loadSafeCitationHistory(input: { runId: string; outboxId: string; leaseAttempt: number; byteBudget: number; excludeInputIds?: string[] }) {
  return prisma.$transaction(async tx => {
    await fenceGenerationWorkLease(tx, input);
    const scope = await citationHistoryScopeInTransaction(tx, input.runId);
    const policy = await tx.representativeMemoryPolicy.findUnique({ where: { representativeId: scope.representativeId }, select: { shortTermMemoryEnabled: true } });
    const current = await tx.message.findUniqueOrThrow({ where: { id: scope.inputMessageId }, select: { createdAt: true } });
    const byteBudget = Math.max(0, Math.min(512000, Math.floor(input.byteBudget)));
    const run = await tx.generationRun.findUniqueOrThrow({ where: { id: input.runId }, select: { contextSnapshot: true } });
    const existing = object(object(run.contextSnapshot).agentContextAuthorization).derivedHistory;
    if (existing) {
      const proof = derivedCitationHistorySchema.parse(existing);
      const messages = await revalidateDerivedCitationHistoryInTransaction(tx, scope, proof);
      if (historyBytes(messages) > byteBudget) return reject();
      return { messages, proof };
    }
    const formedAt = Date.now();
    const selected: Array<Awaited<ReturnType<typeof projectPair>>> = [];
    const seen = new Set(input.excludeInputIds ?? []);
    let cursor: string | undefined;
    if (policy?.shortTermMemoryEnabled !== false && byteBudget > 0) {
      while (selected.length < 8) {
        const rows = await tx.generationRun.findMany({ where: { id: { not: input.runId }, conversationId: scope.conversationId, episodeId: scope.episodeId,
          representativeVersionId: scope.representativeVersionId, status: "COMPLETED", outputMessageId: { not: null },
          inputMessage: { createdAt: { lt: current.createdAt } }, outputMessage: { deliveryStatus: "SENT", createdAt: { lt: current.createdAt } } },
          orderBy: [{ inputMessage: { createdAt: "desc" } }, { id: "desc" }], take: 16, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
          select: { id: true, inputMessageId: true, contextSnapshot: true } });
        if (!rows.length) break;
        for (const row of rows) {
          if (seen.has(row.inputMessageId)) continue;
          seen.add(row.inputMessageId);
          const status = object(object(row.contextSnapshot).agentTrace).status;
          if (status && !["completed", "partial"].includes(status)) continue;
          try { selected.push(await projectPair(tx, scope, row.id, formedAt)); } catch (error) { if (!(error instanceof AgentContextAuthorizationError)) throw error; }
          if (selected.length === 8) break;
        }
        cursor = rows.at(-1)!.id;
        if (rows.length < 16) break;
      }
    }
    selected.reverse();
    while (historyBytes(selected.flatMap(pair => pair.messages)) > byteBudget) selected.shift();
    const messages = selected.flatMap(pair => pair.messages);
    const proof = derivedCitationHistorySchema.parse({ version: 1, formedAt, byteBudget, pairs: selected.map(pair => pair.proof), transcriptHash: citationFingerprint(messages) });
    return { messages, proof };
  });
}

export async function revalidateDerivedCitationHistoryInTransaction(tx: Tx, scope: CitationHistoryScope, proof: DerivedCitationHistoryProof,
  delivery = false, modelTime = Date.now(), pairCount = proof.pairs.length, lockPublicKnowledge?: true) {
  const parsed = derivedCitationHistorySchema.parse(proof);
  if (!Number.isInteger(pairCount) || pairCount < 0 || pairCount > parsed.pairs.length) return reject();
  const pairs = parsed.pairs.slice(parsed.pairs.length - pairCount);
  if (pairs.length) {
    const policy = await tx.representativeMemoryPolicy.findUnique({ where: { representativeId: scope.representativeId }, select: { shortTermMemoryEnabled: true } });
    if (policy?.shortTermMemoryEnabled === false) return reject();
  }
  const rebuilt = await Promise.all(pairs.map(pair => projectPair(tx, scope, pair.runId, delivery ? parsed.formedAt : modelTime, lockPublicKnowledge)));
  const messages = rebuilt.flatMap(pair => pair.messages);
  if (new Set(messages.map(message => message.id)).size !== messages.length
    || messages.some((message, index) => index % 2 === 0 && index > 0 && message.timestamp < messages[index - 2]!.timestamp)) return reject();
  if (citationFingerprint(rebuilt.map(pair => pair.proof)) !== citationFingerprint(pairs)
    || (pairCount === parsed.pairs.length && citationFingerprint(messages) !== parsed.transcriptHash)
    || historyBytes(messages) > parsed.byteBudget) return reject();
  return messages;
}
