import { Prisma } from "@prisma/client";
import { AgentContextAuthorizationError } from "@delegate/runtime";
import { containsToolProtocol } from "@delegate/model-runtime/tool-protocol";
import { authorizedHistoricalItemsInTransaction, citationHistoryScopeInTransaction, matchesStoredCitationInput, readOutputLabelDependencies, readStoredCitationScope, revalidateCitationHistoryAcquisitionInTransaction, type CitationHistoryScope } from "./agent-context-authorization";
import {
  citationBodyHash, citationFingerprint, parseCitationAcquisition, readCitationRangesInTransaction,
  readDeliveredCitationOriginInTransaction, readHistoricalCitationAcquisition, readHistoricalPublicCitationProjectionInTransaction,
  type CitationAcquisition,
} from "./citation-persistence";
import { CITATION_HISTORY_UNAVAILABLE, derivedCitationHistorySchema, type CitationHistoryMessage, type DerivedCitationHistoryProof } from "./citation-history-types";
import { fenceGenerationWorkLease } from "./conversation-platform";
import { directPythonTimeoutProof } from "./direct-python-timeout";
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

// Keep a file label from being copied into an untracked answer on the next
// turn. A new search can provide the name again under the current grant.
function projectHistoryText(snapshot: unknown, text: string, unavailable: Array<{ start: number; end: number }> = []) {
  let labels;
  try { labels = readOutputLabelDependencies(snapshot, text); }
  catch (error) {
    if (error instanceof AgentContextAuthorizationError) return CITATION_HISTORY_UNAVAILABLE;
    throw error;
  }
  const spans = [
    ...labels.map(range => ({ ...range, replacement: "〔资料名称请重新检索〕" })),
    ...unavailable.map(({ start, end }) => ({ start, end, replacement: CITATION_HISTORY_UNAVAILABLE })),
  ].sort((a, b) => a.start - b.start);
  // Use original offsets for both sources. A withdrawn span takes priority
  // even when its boundary falls inside a quoted name.
  const merged: typeof spans = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && last.end > span.start) {
      last.end = Math.max(last.end, span.end);
      last.replacement = CITATION_HISTORY_UNAVAILABLE;
    } else merged.push(span);
  }
  let result = "";
  let offset = 0;
  for (const { start, end, replacement } of merged) {
    result += text.slice(offset, start) + replacement;
    offset = end;
  }
  return result + text.slice(offset);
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
    const groups = new Map<string, Set<string>>();
    const hidden = new Set<typeof ranges[number]>();
    const dependencies = new Map<typeof ranges[number], Array<{ useRunId: string; itemId: string }>>();
    for (const range of ranges) {
      const required: Array<{ useRunId: string; itemId: string }> = [];
      for (const item of range.sources) {
        // A valid occurrence of a source cannot repair a different occurrence
        // with a bad ordinal, receipt or pre-merge identity.
        const acquisition = origin && readHistoricalCitationAcquisition(origin, item.source, item.acquisition);
        if (!acquisition || (origin.merged && !await readHistoricalPublicCitationProjectionInTransaction(tx, origin, item.source, acquisition))) {
          hidden.add(range);
        } else if (item.source.sourceKind === "public_knowledge" && acquisition.kind === "memory") {
          const ids = groups.get(acquisition.useRunId) ?? new Set<string>();
          ids.add(acquisition.itemId);
          groups.set(acquisition.useRunId, ids);
          required.push(acquisition);
        } else if (!await authorized(tx, scope, run.id, acquisition, modelTime, lockPublicKnowledge)) hidden.add(range);
      }
      dependencies.set(range, required);
    }
    const allowed = new Map<string, Set<string>>();
    for (const [useRunId, ids] of groups) {
      allowed.set(useRunId, await authorizedHistoricalItemsInTransaction(tx, scope, run.id, useRunId, ids, lockPublicKnowledge));
    }
    const unavailable = ranges.filter(range => hidden.has(range)
      || dependencies.get(range)!.some(item => !allowed.get(item.useRunId)?.has(item.itemId)));
    const text = projectHistoryText(run.contextSnapshot, message.text, unavailable);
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
  return { text: known && !valid ? CITATION_HISTORY_UNAVAILABLE : projectHistoryText(run.contextSnapshot, message.text),
    annotationHash: citationFingerprint([citations.map(citation => ({ id: citation.id, memoryUseItem: citation.memoryUseItem })), dependencies, knownPublic]) };
}

async function readPair(tx: Tx, scope: CitationHistoryScope, runId: string, before: Date) {
  const run = await tx.generationRun.findFirst({ where: { id: runId, conversationId: scope.conversationId, episodeId: scope.episodeId,
    representativeVersionId: scope.representativeVersionId, status: "COMPLETED" }, include: { inputMessage: true, outputMessage: true } });
  if (!run || !run.outputMessage || run.inputMessage.senderType !== "AUDIENCE" || run.outputMessage.senderType !== "REPRESENTATIVE"
    || run.outputMessage.deliveryStatus !== "SENT" || containsToolProtocol(run.outputMessage.text ?? "")
    || run.inputMessage.episodeId !== scope.episodeId || run.outputMessage.episodeId !== scope.episodeId
    || run.inputMessage.conversationId !== scope.conversationId || run.outputMessage.conversationId !== scope.conversationId
    || run.inputMessage.createdAt >= before || run.outputMessage.createdAt >= before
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
  return { run, userText: run.inputMessage.text, output: { ...run.outputMessage, text: run.outputMessage.text }, origin };
}

async function projectPair(tx: Tx, scope: CitationHistoryScope, pair: Awaited<ReturnType<typeof readPair>>, modelTime: number,
  lockPublicKnowledge?: true, includeTimeout = true) {
  const { run, userText, output, origin } = pair;
  const projected = await projectAnswer(tx, scope, run, output, modelTime, origin, lockPublicKnowledge);
  // Rebuild only the evidence actually admitted when the proof was formed.
  // A late receipt must not invalidate an earlier, still in-flight answer.
  const timeoutReceiptHash = includeTimeout && origin && !origin.merged && !output.editedAt && !projected.text.includes(CITATION_HISTORY_UNAVAILABLE)
    ? await directPythonTimeoutProof(tx, scope, run) : undefined;
  const text = timeoutReceiptHash
    ? projected.text + "\n〔原任务后续回执：隔离 Python 计算已确认超时，未交付文件。〕"
    : projected.text;
  const messages: CitationHistoryMessage[] = [
    { id: run.inputMessageId, role: "user", text: userText, timestamp: run.inputMessage.createdAt.getTime() },
    { id: output.id, role: "assistant", text, timestamp: output.createdAt.getTime() },
  ];
  return { messages, proof: { runId: run.id, inputMessageId: run.inputMessageId, outputMessageId: output.id,
    inputHash: citationFingerprint([userText, run.inputMessage.createdAt]), outputHash: citationFingerprint([output.text, output.createdAt]),
    annotationHash: projected.annotationHash, derivedHash: citationFingerprint(text), ...(timeoutReceiptHash ? { timeoutReceiptHash } : {}) } };
}

async function* recentPairs(tx: Tx, scope: CitationHistoryScope, excludeInputIds?: string[]) {
  const policy = await tx.representativeMemoryPolicy.findUnique({
    where: { representativeId: scope.representativeId }, select: { shortTermMemoryEnabled: true },
  });
  if (policy?.shortTermMemoryEnabled === false) return;
  const current = await tx.message.findUniqueOrThrow({ where: { id: scope.inputMessageId }, select: { createdAt: true } });
  const seen = new Set(excludeInputIds ?? []);
  let cursor: string | undefined;
  let selected = 0;
  while (selected < 8) {
    const rows = await tx.generationRun.findMany({ where: { id: { not: scope.runId }, conversationId: scope.conversationId, episodeId: scope.episodeId,
      representativeVersionId: scope.representativeVersionId, status: "COMPLETED", outputMessageId: { not: null },
      inputMessage: { createdAt: { lt: current.createdAt } }, outputMessage: { deliveryStatus: "SENT", createdAt: { lt: current.createdAt } } },
      orderBy: [{ inputMessage: { createdAt: "desc" } }, { id: "desc" }], take: 16, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, inputMessageId: true } });
    for (const row of rows) {
      if (seen.has(row.inputMessageId)) continue;
      seen.add(row.inputMessageId);
      let pair;
      try {
        pair = await readPair(tx, scope, row.id, current.createdAt);
      } catch (error) {
        if (!(error instanceof AgentContextAuthorizationError)) throw error;
        continue;
      }
      yield pair;
      if (++selected === 8) return;
    }
    if (rows.length < 16) return;
    cursor = rows.at(-1)!.id;
  }
}

export async function loadHistoricalPublicProjectionIdsInTransaction(tx: Tx, scope: CitationHistoryScope, ordinal?: number) {
  if (!scope.episodeId) return [];
  const ids = new Set<string>();
  for await (const { output, origin } of recentPairs(tx, scope)) {
    if (!origin || object(object(output.content).generationDeliveryResult).kind === "source_verification_notice") continue;
    const ranges = await readCitationRangesInTransaction(tx, output.id, output.text);
    for (const range of ranges ?? []) {
      for (const item of range.sources) {
        if (ordinal !== undefined && item.source.ordinal !== ordinal) continue;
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
    if (byteBudget > 0) {
      for await (const pair of recentPairs(tx, scope, input.excludeInputIds)) {
        selected.push(await projectPair(tx, scope, pair, formedAt));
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
  const current = pairs.length
    ? await tx.message.findUniqueOrThrow({ where: { id: scope.inputMessageId }, select: { createdAt: true } }) : undefined;
  const rebuilt = await Promise.all(pairs.map(async pair => projectPair(tx, scope, await readPair(tx, scope, pair.runId, current!.createdAt),
    delivery ? parsed.formedAt : modelTime, lockPublicKnowledge, Boolean(pair.timeoutReceiptHash))));
  const messages = rebuilt.flatMap(pair => pair.messages);
  if (new Set(messages.map(message => message.id)).size !== messages.length
    || messages.some((message, index) => index % 2 === 0 && index > 0 && message.timestamp < messages[index - 2]!.timestamp)) return reject();
  if (citationFingerprint(rebuilt.map(pair => pair.proof)) !== citationFingerprint(pairs)
    || (pairCount === parsed.pairs.length && citationFingerprint(messages) !== parsed.transcriptHash)
    || historyBytes(messages) > parsed.byteBudget) return reject();
  return messages;
}
