import { localTraceEvent } from "@delegate/runtime/local-trace";
import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { AgentContextAuthorizationError, AgentContextTemporaryError, AgentContextUnavailableError, agentContextProofSchema, type AgentContextAuthorization, type AgentContextProof } from "@delegate/runtime";
import { prisma } from "./prisma";
import { fenceGenerationWorkLease, isGenerationWorkLeaseLostError } from "./conversation-platform";
import {
  MemoryUseExecutionError,
  markMemoryUseRunDegradedInTransaction,
  recordMemoryUseSearchHitsInTransaction,
  revalidateMemoryUseContextSourcesInTransaction,
  startOrReuseMemoryUseRunInTransaction,
  type PublicKnowledgeBatchInput,
  type RecordMemoryUseSearchHitsResult,
  type WebPublicKnowledgeGrant,
} from "./memory-use-execution";
import { isPrismaWriteConflict, POSTGRES_LOCK_NOT_AVAILABLE, runWithPrismaWriteConflictRetry } from "./prisma-write-conflict-retry";
import { resolveServerOwnedMcpCapabilityPolicy } from "./mcp-server-policy";
import { derivedCitationHistorySchema, type CitationHistoryMessage, type DerivedCitationHistoryProof } from "./citation-history-types";
import { loadHistoricalPublicProjectionIdsInTransaction, revalidateDerivedCitationHistoryInTransaction } from "./citation-history";
import { readClarificationRetryBinding } from "./clarification-retry-run";
import { knowledgePassageTerms, knowledgeQueryWords } from "./knowledge-passages";
import { readPublishedKnowledgeByProjectionInTransaction, readPublishedKnowledgePassagesInTransaction, type PublicKnowledgeAdmissionOptions, type PublicKnowledgeCandidate, type PublishedKnowledgePassage } from "./openviking";
import { readRequestInteraction } from "./conversation-service-request-contract";

const scopeSchema = z.object({
  runId: z.string(), representativeId: z.string(), ownerId: z.string(), representativeVersionId: z.string().nullable(),
  conversationId: z.string(), contactId: z.string().nullable(), audienceIdentityId: z.string().nullable(),
  sourceChannel: z.string(), channel: z.string(), inputMessageId: z.string(), episodeId: z.string().nullable(), messageEpisodeId: z.string().nullable(),
  clarificationInputFromPreviousEpisode: z.literal(true).optional(),
}).strict();
const remoteSchema = z.object({ executionId: z.string(), revision: z.string().regex(/^[a-f0-9]{64}$/u), toolName: z.string() }).strict();
const memoryGrantSchema = z.object({ useRunId: z.string(), itemIds: z.array(z.string()).max(256) }).strict();
const messageStampsSchema = z.array(z.object({ id: z.string(), hash: z.string() }).strict()).max(32);
// Keep verifiable offsets, without duplicating the file title. A quoted title is an
// authorization dependency, never a passage injection or citation.
const outputLabelSchema = z.object({
  itemId: z.string(), start: z.number().int().nonnegative(), length: z.number().int().positive(),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
}).strict();
const stateSchema = z.object({
  version: z.literal(1), scope: scopeSchema,
  messages: messageStampsSchema,
  attachmentsHash: z.string(),
  memory: z.array(memoryGrantSchema).max(1),
  outputLabels: z.array(outputLabelSchema).optional(),
  // Optional preserves the proof of existing v1 manifests without remote data.
  remote: z.array(remoteSchema).max(64).optional(),
  derivedHistory: derivedCitationHistorySchema.optional(),
  historyDispatch: z.object({
    availablePairs: z.number().int().min(0).max(8),
    potentiallySentPairs: z.number().int().min(0).max(8),
  }).strict().optional(),
}).strict();
type ModelDispatchSelection = {
  accepted: boolean; selectedItemIds?: string[]; historyPairCount?: number;
  outputLabels?: Array<z.infer<typeof outputLabelSchema>>;
};
const modelDispatchSchema = z.object({
  leaseAttempt: z.number().int().positive(),
  calls: z.number().int().positive(),
}).strict();
const modelDispatchKey = "v2ModelDispatch";
const accessSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("anonymous_browser") }).strict(),
  z.object({ kind: z.literal("derived_python") }).strict(),
  z.object({ kind: z.literal("public_mcp"), bindingId: z.string(), bindingHash: z.string(), toolName: z.string(), runtimeToolName: z.string() }).strict(),
]);
const receiptSchema = z.object({ version: z.literal(1), executionId: z.string(), input: stateSchema, access: accessSchema,
  executionHash: z.string(), artifacts: z.array(z.object({ id: z.string(), hash: z.string() }).strict()).max(32), observedAt: z.string().datetime(),
}).strict();
export type AgentExecutionSourceCapture = { input: z.infer<typeof stateSchema>; access: z.infer<typeof accessSchema> };
type State = z.infer<typeof stateSchema>;
type Tx = Prisma.TransactionClient;
const key = "agentContextAuthorization";
const candidateKey = "agentPublicKnowledgeCandidates";
const historicalCandidateKey = "agentHistoricalPublicKnowledgeCandidates";
const supportedHistoryChannels = new Set(["web", "telegram", "matrix"]);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const record = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};
const fail = (): never => { throw new AgentContextAuthorizationError(); };
const proof = (state: State): AgentContextProof => ({ version: 1, runId: state.scope.runId, revision: hash(state) });
const canonical = (value: any): any => value instanceof Date ? value.toISOString() : Array.isArray(value) ? value.map(canonical)
  : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const fingerprint = (value: unknown) => hash(canonical(value));
type Graph = { visiting: Set<string>; checked: Set<string> };

async function frame(tx: Tx, runId: string, delivery = false) {
  const run = await tx.generationRun.findUnique({ where: { id: runId }, select: {
    id: true, status: true, conversationId: true, representativeVersionId: true, inputMessageId: true, episodeId: true, contextSnapshot: true, idempotencyKey: true,
    episode: { select: { conversationId: true, representativeVersionId: true } },
    representativeVersion: { select: { representativeId: true, status: true } },
    inputMessage: { select: { conversationId: true, episodeId: true, redactedAt: true, retentionExpiresAt: true, senderType: true, content: true,
      episode: { select: { conversationId: true } } } },
    conversation: { select: { representativeId: true, contactId: true, audienceIdentityId: true, sourceChannel: true, channel: true,
      representative: { select: { ownerId: true } },
      audienceIdentity: { select: { status: true, mergedIntoId: true } },
      contact: { select: { audienceIdentityId: true } },
    } },
  } });
  if (!run || !(delivery ? ["PROCESSING", "WAITING_APPROVAL", "COMPLETED"] : ["PROCESSING", "WAITING_APPROVAL"]).includes(run.status)) return fail();
  const c = run.conversation;
  if ((c.contact?.audienceIdentityId ?? null) !== c.audienceIdentityId) return fail();
  if (run.inputMessage.conversationId !== run.conversationId || run.inputMessage.redactedAt
    || run.representativeVersion?.representativeId !== c.representativeId || run.representativeVersion.status !== "PUBLISHED") return fail();
  if (c.audienceIdentityId && (!c.audienceIdentity || !["REGISTERED", "ANONYMOUS"].includes(c.audienceIdentity.status)
    || c.audienceIdentity.mergedIntoId || c.contact?.audienceIdentityId !== c.audienceIdentityId)) return fail();
  const snapshot = record(run.contextSnapshot);
  const retry = snapshot.clarificationRetry === undefined ? null : readClarificationRetryBinding(run, run.inputMessage);
  if (snapshot.clarificationRetry !== undefined && (!retry || c.sourceChannel !== "web" || c.audienceIdentity?.status !== "REGISTERED"
    || run.episode?.conversationId !== run.conversationId || run.episode.representativeVersionId !== run.representativeVersionId
    || run.inputMessage.episode?.conversationId !== run.conversationId
    || (run.inputMessage.retentionExpiresAt && run.inputMessage.retentionExpiresAt <= new Date()))) return fail();
  const scope: State["scope"] = { runId, representativeId: c.representativeId, ownerId: c.representative.ownerId, representativeVersionId: run.representativeVersionId,
    conversationId: run.conversationId, contactId: c.contactId, audienceIdentityId: c.audienceIdentityId,
    sourceChannel: (c.sourceChannel ?? "web").toLowerCase(), channel: c.channel, inputMessageId: run.inputMessageId, episodeId: run.episodeId, messageEpisodeId: run.inputMessage.episodeId,
    ...(retry && run.episodeId !== run.inputMessage.episodeId ? { clarificationInputFromPreviousEpisode: true } : {}) };
  return { scope, snapshot };
}
async function messageStamps(tx: Tx, scope: State["scope"], ids: string[]) {
  if (new Set(ids).size !== ids.length || !ids.includes(scope.inputMessageId)
    || (scope.clarificationInputFromPreviousEpisode && ids.length !== 1)) return fail();
  const rows = await tx.message.findMany({ where: { id: { in: ids }, conversationId: scope.conversationId, episodeId: scope.messageEpisodeId,
    senderType: "AUDIENCE", redactedAt: null }, select: { id: true, text: true } });
  if (rows.length !== ids.length) return fail();
  return rows.sort((a,b) => a.id.localeCompare(b.id)).map(row => ({ id: row.id, hash: hash(row.text ?? "") }));
}
async function attachmentStamp(tx: Tx, messageId: string) {
  const rows = await tx.messageAttachment.findMany({ where: { messageId }, orderBy: { id: "asc" },
    select: { id: true, fileName: true, mimeType: true, sizeBytes: true, checksum: true, objectKey: true } });
  return hash(rows);
}
async function validate(tx: Tx, state: State, options: {
  delivery?: boolean;
  graph?: Graph;
  historical?: boolean;
  modelTime?: number;
  directKnowledge?: { authorizedWebKnowledge?: WebPublicKnowledgeGrant | undefined; lockPublicKnowledge?: true } | undefined;
  currentFrame?: Awaited<ReturnType<typeof frame>>;
} = {}) {
  const { delivery = false, historical = false, modelTime = Date.now(), directKnowledge, currentFrame } = options;
  const graph: Graph = options.graph ?? { visiting: new Set(), checked: new Set() };
  const current = currentFrame ?? await frame(tx, state.scope.runId, delivery || historical);
  // Compare recipient/scope before reading any message body for its fingerprint.
  if (hash(current.scope) !== hash(state.scope)) return fail();
  const sentPairs = state.historyDispatch?.potentiallySentPairs ?? state.derivedHistory?.pairs.length ?? 0;
  if (state.messages.length > 1 || sentPairs > 0) {
    const policy = await tx.representativeMemoryPolicy.findUnique({ where: { representativeId: state.scope.representativeId }, select: { shortTermMemoryEnabled: true } });
    if (policy?.shortTermMemoryEnabled === false) return fail();
  }
  const messages = await messageStamps(tx, state.scope, state.messages.map(item => item.id));
  if (hash(messages) !== hash(state.messages) || await attachmentStamp(tx, state.scope.inputMessageId) !== state.attachmentsHash) return fail();
  if (state.derivedHistory) await revalidateDerivedCitationHistoryInTransaction(tx, state.scope, state.derivedHistory, delivery, modelTime,
    sentPairs, directKnowledge?.lockPublicKnowledge);
  for (const memory of state.memory) await revalidateMemoryUseContextSourcesInTransaction(tx, {
    generationRunId: state.scope.runId, conversationId: state.scope.conversationId, ...memory,
  }, directKnowledge);
  for (const remote of state.remote ?? []) await validateRemote(tx, state.scope, remote, delivery, graph, historical, modelTime);
}

async function mcpAccess(tx: Tx, scope: State["scope"], bindingId: string, toolName: string) {
  const binding = await tx.representativeMcpBinding.findFirst({ where: { id: bindingId, representativeId: scope.representativeId, enabled: true },
    select: { id: true, slug: true, serverUrl: true, transportKind: true, configRevision: true, allowedToolNames: true,
      representativeSkillPackLink: { select: { enabled: true } } } });
  if (!binding || binding.representativeSkillPackLink?.enabled === false) return undefined;
  const allowed = binding.allowedToolNames;
  if (!Array.isArray(allowed) || (allowed.length && !allowed.includes(toolName))) return undefined;
  const definition = await tx.mcpToolDefinition.findFirst({ where: { bindingId, bindingRevision: binding.configRevision, exactToolName: toolName, availability: "ready", supersededAt: null },
    select: { toolSchemaHash: true, bindingDefinitionHash: true, inputSchema: true } });
  if (!definition) return undefined;
  const policy = resolveServerOwnedMcpCapabilityPolicy({ serverUrl: binding.serverUrl, transportKind: binding.transportKind,
    toolName, toolSchemaHash: definition.toolSchemaHash, inputSchema: record(definition.inputSchema) });
  if (policy?.resultAccess !== "public_snapshot") return undefined;
  const normalized = `${binding.slug}__${toolName}`.normalize("NFKC").replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 96);
  return { kind: "public_mcp" as const, bindingId, bindingHash: fingerprint({ binding, definition, policyId: policy.policyId, resultAccess: policy.resultAccess }),
    toolName, runtimeToolName: `mcp__${normalized || "tool"}` };
}
async function executionParts(tx: Tx, scope: State["scope"], executionId: string) {
  // Constrain scope before reading private request parameters for fingerprints.
  const execution = await tx.toolExecution.findFirst({ where: { id: executionId, status: "SUCCEEDED", session: {
    generationRunId: scope.runId, representativeId: scope.representativeId, conversationId: scope.conversationId, contactId: scope.contactId, requestedBy: "AUDIENCE" } },
    select: { id: true, sessionId: true, capability: true, mcpBindingId: true, approvalRequestId: true, requestPayload: true,
      requestedCommand: true, requestedPath: true, semanticOutcome: true, transportOutcome: true, finishedAt: true,
      artifacts: { orderBy: { id: "asc" }, select: { id: true, representativeId: true, conversationId: true, contactId: true, sessionId: true,
        toolExecutionId: true, kind: true, objectKey: true, sha256: true, mimeType: true, sizeBytes: true, retentionUntil: true } } } });
  if (!execution || !execution.finishedAt || !execution.artifacts.length || execution.artifacts.length > 32) return fail();
  const { artifacts, ...action } = execution;
  for (const artifact of artifacts) if (artifact.representativeId !== scope.representativeId || artifact.conversationId !== scope.conversationId
    || artifact.contactId !== scope.contactId || artifact.sessionId !== execution.sessionId || (artifact.retentionUntil && artifact.retentionUntil <= new Date())) return fail();
  return { action, executionHash: fingerprint(action), artifacts: artifacts.map(artifact => ({ id: artifact.id, hash: fingerprint(artifact) })) };
}
async function validateRemote(tx: Tx, scope: State["scope"], reference: z.infer<typeof remoteSchema>, delivery: boolean, graph: Graph, historical = false, modelTime = Date.now()) {
  const key = `${reference.executionId}:${reference.revision}`;
  if (graph.checked.has(key)) return;
  if (graph.visiting.has(key) || graph.checked.size + graph.visiting.size >= 64) return fail();
  const row = await tx.toolExecution.findFirst({ where: { id: reference.executionId, session: { generationRunId: scope.runId } }, select: { sourceReceipt: true } });
  const receipt = receiptSchema.parse(row?.sourceReceipt);
  if (receipt.executionId !== reference.executionId || fingerprint(receipt) !== reference.revision || hash(receipt.input.scope) !== hash(scope)
    || receiptToolName(receipt.access) !== reference.toolName) return fail();
  graph.visiting.add(key);
  await validate(tx, receipt.input, { delivery, graph, historical, modelTime });
  if (receipt.access.kind === "public_mcp") {
    const currentAccess = await mcpAccess(tx, scope, receipt.access.bindingId, receipt.access.toolName);
    if (!currentAccess || fingerprint(currentAccess) !== fingerprint(receipt.access)) return fail();
  }
  // External observations are snapshots, not live data. Bound model reuse;
  // historical reads retain their existing permissions and retention checks.
  if (!delivery && receipt.access.kind !== "derived_python" && modelTime - Date.parse(receipt.observedAt) > 60 * 60 * 1000) return fail();
  const current = await executionParts(tx, scope, reference.executionId);
  if (current.executionHash !== receipt.executionHash || fingerprint(current.artifacts) !== fingerprint(receipt.artifacts)) return fail();
  graph.visiting.delete(key); graph.checked.add(key);
}
function receiptToolName(access: z.infer<typeof accessSchema>) {
  return access.kind === "anonymous_browser" ? "browse_in_sandbox" : access.kind === "derived_python" ? "execute_in_sandbox" : access.runtimeToolName;
}

/** Broker captures the currently authorized dependencies before dispatch.
 * The public-browser contract may only be selected by its anonymous recipe. */
export async function captureAgentExecutionSources(input: { runId: string; kind: "anonymous_browser" | "derived_python" | "public_mcp"; bindingId?: string; toolName?: string }) {
  return safe(() => prisma.$transaction(async tx => {
    const current = await frame(tx, input.runId);
    if (!current.snapshot[key]) return undefined; // legacy/non-Pi remains untracked
    const state = stateSchema.parse(current.snapshot[key]); await validate(tx, state);
    const access = input.kind === "public_mcp" ? input.bindingId && input.toolName ? await mcpAccess(tx, state.scope, input.bindingId, input.toolName) : undefined : { kind: input.kind };
    return access ? { input: state, access } satisfies AgentExecutionSourceCapture : undefined;
  }));
}

/** Called in the completion transaction. Does not erase business success if
 * inputs have since been withdrawn; future readers must reauthorize them. */
export async function persistAgentExecutionSourceReceipt(tx: Tx, executionId: string, captured: AgentExecutionSourceCapture) {
  const input = stateSchema.parse(captured.input); const access = accessSchema.parse(captured.access);
  const parts = await executionParts(tx, input.scope, executionId);
  if ((access.kind === "anonymous_browser" && parts.action.capability !== "BROWSER")
    || (access.kind === "derived_python" && parts.action.capability !== "EXEC")
    || (access.kind === "public_mcp" && (parts.action.capability !== "MCP" || parts.action.mcpBindingId !== access.bindingId || parts.action.requestedCommand !== access.toolName))) return fail();
  const receipt = receiptSchema.parse({ version: 1, executionId, input, access, executionHash: parts.executionHash, artifacts: parts.artifacts, observedAt: parts.action.finishedAt!.toISOString() });
  await tx.toolExecution.update({ where: { id: executionId }, data: { sourceReceipt: receipt as Prisma.InputJsonObject } });
}

function snapshotWithState(snapshot: Record<string, any>, previous: State, next: State) {
  const continuation = snapshot.piApprovalContinuation;
  if (continuation?.checkpoint) {
    if (JSON.stringify(agentContextProofSchema.parse(continuation.checkpoint.contextAuthorization)) !== JSON.stringify(proof(previous))) return fail();
    return { ...snapshot, [key]: next, piApprovalContinuation: { ...continuation, checkpoint: { ...continuation.checkpoint, contextAuthorization: proof(next) } } };
  }
  return { ...snapshot, [key]: next };
}
const connectionRetryDelaysMs = [100, 200, 400] as const;
const connectionErrorCodes = new Set(["P1001", "P1002", "P1017", "P2024"]);

function isDatabaseConnectionFailure(error: unknown) {
  const code = error instanceof Prisma.PrismaClientInitializationError ? error.errorCode
    : error instanceof Prisma.PrismaClientKnownRequestError ? error.code : undefined;
  return code !== undefined && connectionErrorCodes.has(code);
}

function historicalCitationOrdinal(value: string, toolQuery = false): number | undefined {
  const text = value.normalize("NFKC");
  const recentReference = /刚才|之前|上一[条轮]|\b(?:previous|earlier|last)\b/iu.test(text);
  const match = /(?:来源|引用|\bsource)\s*(?:(?:编号|number)\s*)?[:#]?\s*([1-9]\d*)\b|第\s*([1-9]\d*)\s*(?:条|个|项)?\s*(?:来源|引用)/iu.exec(text)
    ?? (toolQuery || recentReference ? /#([1-9]\d*)\b|^\s*([1-9]\d*)\s*$/u.exec(text) : null);
  return match ? Number(match[1] ?? match[2]) : undefined;
}

async function retryAuthorizationConnection<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let retries = 0; ; retries++) {
    signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      const delay = connectionRetryDelaysMs[retries];
      if (delay === undefined || !isDatabaseConnectionFailure(error)) throw error;
      localTraceEvent("authorization.connection_retry", { attempt: retries + 1, delay });
      await wait(delay, undefined, signal ? { signal } : undefined);
    }
  }
}

async function safe<T>(call: () => Promise<T>, options: {
  retryConflicts?: true;
  additionalRetryableDatabaseCodes?: readonly string[];
  retryConnection?: true;
  signal?: AbortSignal | undefined;
} = {}): Promise<T> {
  const { retryConflicts, retryConnection, signal, additionalRetryableDatabaseCodes = [] } = options;
  try {
    const operation = () => retryConflicts ? runWithPrismaWriteConflictRetry(call, { additionalRetryableDatabaseCodes }) : call();
    return await (retryConnection ? retryAuthorizationConnection(operation, signal) : operation());
  } catch (error) {
    localTraceEvent("authorization.internal_error", { error });
    signal?.throwIfAborted();
    if (isGenerationWorkLeaseLostError(error)) throw error;
    if (retryConflicts && isPrismaWriteConflict(error, additionalRetryableDatabaseCodes)) throw new AgentContextTemporaryError();
    if (error instanceof AgentContextAuthorizationError || error instanceof AgentContextUnavailableError) throw error;
    if (error instanceof z.ZodError || (error instanceof MemoryUseExecutionError
      && ["memory_use_source_rejected", "memory_use_scope_conflict"].includes(error.code))) return fail();
    throw new AgentContextUnavailableError({ cause: error });
  }
}

export async function createAgentContextAuthorization(input: {
  runId: string; outboxId: string; leaseAttempt: number;
  representativeId: string; representativeVersionId: string | null; conversationId: string;
  contactId: string | null; audienceIdentityId: string | null; sourceChannel: string;
  userText: string; history: Array<{ id: string; text: string }>;
  checkpointProof?: unknown; restoring: boolean; signal?: AbortSignal;
}): Promise<AgentContextAuthorization & {
  registerKnowledge(useRunId: string, itemIds: string[]): Promise<void>;
  admitPublicKnowledge(batch: PublicKnowledgeBatchInput, options?: PublicKnowledgeAdmissionOptions): Promise<RecordMemoryUseSearchHitsResult>;
  hasHistoricalPublicKnowledge(requestText?: string): Promise<boolean>;
  readHistoricalPublicKnowledge(maximumResults: number, query?: string, requestText?: string): Promise<{
    matches: Array<PublishedKnowledgePassage & { text: string }>;
    authorizedDocumentFound: boolean;
  }>;
  readPublicKnowledgeCandidate(candidate: PublicKnowledgeCandidate, query: string): Promise<PublishedKnowledgePassage | undefined>;
  reviewPublicKnowledgeBatch(itemIds: string[]): Promise<string[]>;
  exposePublicKnowledge(itemIds: string[]): Promise<string[]>;
  bindPublicKnowledgeLabels(labels: Array<{ label: string; start: number; itemIds: string[] }>): Promise<void>;
  preparePublicKnowledgeDispatch<T extends ModelDispatchSelection>(itemIds: string[], prepare: (eligibleIds: string[]) => T):
    Promise<{ eligible: string[]; prepared: T }>;
  registerToolResult(executionId: string): Promise<string | undefined>;
  registerDerivedHistory(history: { messages: CitationHistoryMessage[]; proof: DerivedCitationHistoryProof }, options?: { trackDispatch?: boolean }): Promise<void>;
  memorySources(): { useRunId?: string; itemIds: string[] };
  recordModelUsage(usage: { inputTokens: number; outputTokens: number; costUsd: number }): Promise<void>;
}> {
  let state = await safe(() => prisma.$transaction(async tx => {
    await fenceGenerationWorkLease(tx, input);
    await tx.$queryRaw`SELECT "id" FROM "GenerationRun" WHERE "id" = ${input.runId} FOR UPDATE`;
    const current = await frame(tx, input.runId);
    for (const field of ["representativeId", "representativeVersionId", "conversationId", "contactId", "audienceIdentityId"] as const) {
      if (current.scope[field] !== input[field]) return fail();
    }
    if (current.scope.sourceChannel !== input.sourceChannel.toLowerCase()) return fail();
    const stored = current.snapshot[key];
    if (stored) {
      const old = stateSchema.parse(stored);
      const supplied = [{ id: current.scope.inputMessageId, hash: hash(input.userText) }, ...input.history.map(item => ({ id: item.id, hash: hash(item.text) }))].sort((a,b) => a.id.localeCompare(b.id));
      if (hash(supplied) !== hash(old.messages)) return fail();
      if (input.restoring && JSON.stringify(agentContextProofSchema.parse(input.checkpointProof)) !== JSON.stringify(proof(old))) return fail();
      await validate(tx, old); return old;
    }
    // Never bless an old checkpoint, prior draft, or recall by writing a new
    // empty manifest. The complete original dependency set is unknown.
    if (input.restoring || current.snapshot.piApprovalContinuation || current.snapshot.piStream || current.snapshot.agentTrace
      || await tx.memoryUseRun.findFirst({ where: { generationRunId: input.runId }, select: { id: true } })) return fail();
    const supplied = [{ id: current.scope.inputMessageId, text: input.userText }, ...input.history];
    const messages = await messageStamps(tx, current.scope, supplied.map(item => item.id));
    if (messages.some(item => item.hash !== hash(supplied.find(value => value.id === item.id)?.text ?? ""))) return fail();
    const created = stateSchema.parse({ version: 1, scope: current.scope, messages, attachmentsHash: await attachmentStamp(tx, current.scope.inputMessageId), memory: [] });
    await tx.generationRun.update({ where: { id: input.runId }, data: { contextSnapshot: { ...current.snapshot, [key]: created } as Prisma.InputJsonObject } });
    return created;
  }));
  // The row lock protects persisted state. This queue also orders updates to
  // the live proof after transaction commits on different pooled connections.
  let pending: Promise<unknown> = Promise.resolve();
  function serialize<T>(run: () => Promise<T>) {
    const next = pending.then(run, run);
    pending = next.catch(() => undefined);
    return next;
  }

  function addKnowledgeToState(latest: State, useRunId: string, itemIds: string[]) {
    if (latest.memory[0] && latest.memory[0].useRunId !== useRunId) return fail();
    return stateSchema.parse({ ...latest, memory: [{
      useRunId, itemIds: [...new Set([...(latest.memory[0]?.itemIds ?? []), ...itemIds])].sort(),
    }] });
  }

  function readHistoricalKnowledge(maximumResults: number, query = "", requestText = "") {
    return serialize(() => safe(() => prisma.$transaction(async tx => {
      await fenceGenerationWorkLease(tx, input);
      const current = await frame(tx, input.runId);
      const latest = stateSchema.parse(current.snapshot[key]);
      if (hash(latest) !== hash(state)) return fail();
      await validate(tx, latest);
      const version = latest.scope.representativeVersionId;
      if (!version) return { matches: [], authorizedDocumentFound: false };
      const ordinal = historicalCitationOrdinal(requestText) ?? historicalCitationOrdinal(query, true);
      const earlierPhase = /(?:上一(?:个)?|上个|上次的?|之前的?|旧的?)(?:会话)?阶段|\b(?:previous|earlier|prior|last) (?:conversation )?(?:phase|episode)\b/iu;
      if (ordinal !== undefined && (earlierPhase.test(requestText) || earlierPhase.test(query))) {
        return { matches: [], authorizedDocumentFound: false };
      }
      const ids = await loadHistoricalPublicProjectionIdsInTransaction(tx, latest.scope, ordinal);
      const focus = ordinal !== undefined && !knowledgePassageTerms(query).length && knowledgePassageTerms(requestText).length ? requestText : query;
      const entries = await readPublishedKnowledgePassagesInTransaction(tx, latest.scope.representativeId, version, ids, focus,
        { allowShortDocument: ordinal !== undefined || !focus });
      const normalized = focus.normalize("NFKC").toLowerCase();
      const words = knowledgeQueryWords(focus);
      const matches = entries.flatMap(entry => {
        if (!entry.text) return [];
        const title = entry.title.normalize("NFKC").toLowerCase();
        const body = entry.text.normalize("NFKC").toLowerCase();
        const titleMatch = title.length > 1 && normalized.includes(title) ? words.length * 4 + 1 : 0;
        const score = words.reduce((total, word) => total + (title.includes(word) ? 3 : body.includes(word) ? 1 : 0), titleMatch);
        return [{ entry: { ...entry, text: entry.text }, score }];
      }).sort((a, b) => b.score - a.score).map(({ entry }) => entry)
        .slice(0, Math.min(8, Math.max(0, maximumResults)));
      return { matches, authorizedDocumentFound: entries.length > 0 };
    }), { retryConflicts: true }));
  }

  function checkPublicKnowledge<T extends ModelDispatchSelection>(itemIds: string[], expose: boolean, prepare: (eligibleIds: string[]) => T, trackDispatch = false) {
    return serialize(async () => {
      if (!itemIds.length && !trackDispatch) return { eligible: [], prepared: prepare([]) };
      const { next, eligible, prepared } = await safe(() => prisma.$transaction(async tx => {
        await fenceGenerationWorkLease(tx, input);
        await tx.$queryRaw`SELECT "id" FROM "GenerationRun" WHERE "id" = ${input.runId} FOR UPDATE`;
        const current = await frame(tx, input.runId);
        const latest = stateSchema.parse(current.snapshot[key]);
        if (hash(latest) !== hash(state)) return fail();
        const candidates = itemIds.length ? memoryGrantSchema.parse(current.snapshot[candidateKey]) : undefined;
        if (itemIds.some(itemId => !candidates?.itemIds.includes(itemId))) return fail();
        const lock = expose ? { lockPublicKnowledge: true as const } : undefined;
        await validate(tx, latest, { directKnowledge: lock });
        let available = candidates ? await revalidateMemoryUseContextSourcesInTransaction(tx, {
          generationRunId: input.runId,
          conversationId: latest.scope.conversationId,
          useRunId: candidates.useRunId,
          itemIds,
        }, { ...lock, skipWithdrawnPublicKnowledge: true }) : [];
        const historicalIds = new Set(z.array(z.string()).parse(current.snapshot[historicalCandidateKey] ?? []));
        const historical = available.filter(id => historicalIds.has(id));
        if (historical.length && latest.scope.representativeVersionId) {
          const projections = await loadHistoricalPublicProjectionIdsInTransaction(tx, latest.scope);
          const valid = await readPublishedKnowledgeByProjectionInTransaction(tx, latest.scope.representativeId,
            latest.scope.representativeVersionId, projections);
          const items = await tx.memoryUseItem.findMany({
            where: { id: { in: historical }, publicKnowledgeProjectionId: { in: valid.map(entry => entry.projectionId) } },
            select: { id: true },
          });
          const validIds = new Set(items.map(item => item.id));
          available = available.filter(id => !historicalIds.has(id) || validIds.has(id));
        }
        const prepared = prepare(available);
        if (!expose || !prepared.accepted) return { next: latest, eligible: available, prepared };
        const eligible = prepared.selectedItemIds ?? available;
        if (eligible.some(id => !available.includes(id))) return fail();
        const historyDispatch = latest.historyDispatch;
        const previousDispatch = current.snapshot[modelDispatchKey] === undefined
          ? undefined
          : modelDispatchSchema.parse(current.snapshot[modelDispatchKey]);
        let updated = candidates && eligible.length ? addKnowledgeToState(latest, candidates.useRunId, eligible) : latest;
        if (prepared.outputLabels?.length) {
          updated = stateSchema.parse({ ...updated, outputLabels: prepared.outputLabels });
        }
        if (historyDispatch && trackDispatch) {
          const count = prepared.historyPairCount;
          if (!latest.derivedHistory || count === undefined || !Number.isInteger(count)
            || count < 0 || count > historyDispatch.availablePairs || (previousDispatch && previousDispatch.leaseAttempt !== input.leaseAttempt)) return fail();
          if (count > historyDispatch.potentiallySentPairs) {
            await revalidateDerivedCitationHistoryInTransaction(tx, latest.scope, latest.derivedHistory, false, Date.now(), count, lock?.lockPublicKnowledge);
          }
          updated = stateSchema.parse({ ...updated, historyDispatch: {
            availablePairs: count, potentiallySentPairs: Math.max(count, historyDispatch.potentiallySentPairs),
          } });
        } else if (!candidates || !eligible.length) {
          return { next: latest, eligible, prepared };
        }
        input.signal?.throwIfAborted();
        const nextSnapshot = snapshotWithState(current.snapshot, latest, updated);
        await tx.generationRun.update({ where: { id: input.runId }, data: {
          contextSnapshot: {
            ...nextSnapshot,
            ...(historyDispatch && trackDispatch ? { [modelDispatchKey]: { leaseAttempt: input.leaseAttempt, calls: (previousDispatch?.calls ?? 0) + 1 } } : {}),
          } as Prisma.InputJsonObject,
        } });
        return { next: updated, eligible, prepared };
      }), { retryConflicts: true, signal: input.signal,
        ...(expose ? { additionalRetryableDatabaseCodes: [POSTGRES_LOCK_NOT_AVAILABLE] } : { retryConnection: true }) });
      state = next;
      return { eligible, prepared };
    });
  }

  return {
    snapshot: () => proof(state),
    hasResultSource: (reference, toolName) => (state.remote ?? []).some(item => `${item.executionId}:${item.revision}` === reference && item.toolName === toolName),
    registerDerivedHistory: (history, options) => serialize(async () => {
      state = await safe(() => prisma.$transaction(async tx => {
        await fenceGenerationWorkLease(tx, input);
        await tx.$queryRaw`SELECT "id" FROM "GenerationRun" WHERE "id" = ${input.runId} FOR UPDATE`;
        const current = await frame(tx, input.runId);
        const latest = stateSchema.parse(current.snapshot[key]);
        if (hash(latest) !== hash(state) || !supportedHistoryChannels.has(latest.scope.sourceChannel)) return fail();
        await validate(tx, latest);
        const candidate = derivedCitationHistorySchema.parse(history.proof);
        if (candidate.formedAt > Date.now()) return fail();
        if (fingerprint(history.messages) !== candidate.transcriptHash || history.messages.some(message => latest.messages.some(original => original.id === message.id))) return fail();
        if (!options?.trackDispatch) await revalidateDerivedCitationHistoryInTransaction(tx, latest.scope, candidate);
        if (latest.derivedHistory && fingerprint(latest.derivedHistory) !== fingerprint(candidate)) return fail();
        const updated = stateSchema.parse({
          ...latest, derivedHistory: candidate,
          ...(options?.trackDispatch && !latest.historyDispatch
            ? { historyDispatch: { availablePairs: candidate.pairs.length, potentiallySentPairs: 0 } } : {}),
        });
        await tx.generationRun.update({ where: { id: input.runId }, data: { contextSnapshot: snapshotWithState(current.snapshot, latest, updated) as Prisma.InputJsonObject } });
        return updated;
      }));
    }),
    memorySources: () => ({ ...(state.memory[0] ? { useRunId: state.memory[0].useRunId } : {}), itemIds: [...(state.memory[0]?.itemIds ?? [])] }),
    recordModelUsage: usage => serialize(() => safe(() => prisma.$transaction(async tx => {
      await fenceGenerationWorkLease(tx, input);
      const current = await frame(tx, input.runId);
      const dispatch = modelDispatchSchema.parse(current.snapshot[modelDispatchKey]);
      if (dispatch.leaseAttempt !== input.leaseAttempt) return fail();
      await tx.generationRun.update({ where: { id: input.runId }, data: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        costCents: Math.ceil(usage.costUsd * 100),
      } });
    }), { retryConflicts: true, retryConnection: true, signal: input.signal })),
    check: (_boundary, expected) => serialize(async () => {
      await safe(() => prisma.$transaction(async tx => {
        await fenceGenerationWorkLease(tx, input);
        const current = await frame(tx, input.runId); const latest = stateSchema.parse(current.snapshot[key]);
        if (hash(latest) !== hash(state) || (expected && JSON.stringify(agentContextProofSchema.parse(expected)) !== JSON.stringify(proof(latest)))) return fail();
        await validate(tx, latest);
      }), { retryConflicts: true, retryConnection: true, signal: input.signal });
    }),
    registerKnowledge: (useRunId, itemIds) => serialize(async () => {
      state = await safe(() => prisma.$transaction(async tx => {
        await fenceGenerationWorkLease(tx, input);
        await tx.$queryRaw`SELECT "id" FROM "GenerationRun" WHERE "id" = ${input.runId} FOR UPDATE`;
        const current = await frame(tx, input.runId); const latest = stateSchema.parse(current.snapshot[key]);
        if (hash(latest) !== hash(state) || (latest.memory[0] && latest.memory[0].useRunId !== useRunId)) return fail();
        await validate(tx, latest);
        const updated = addKnowledgeToState(latest, useRunId, itemIds);
        await validate(tx, updated);
        await tx.generationRun.update({ where: { id: input.runId }, data: { contextSnapshot: snapshotWithState(current.snapshot, latest, updated) as Prisma.InputJsonObject } });
        return updated;
      }), { retryConflicts: true });
    }),
    hasHistoricalPublicKnowledge: (requestText = "") => serialize(() => safe(() => prisma.$transaction(async tx => {
      await fenceGenerationWorkLease(tx, input);
      const current = await frame(tx, input.runId);
      const latest = stateSchema.parse(current.snapshot[key]);
      if (hash(latest) !== hash(state)) return fail();
      return historicalCitationOrdinal(requestText) !== undefined
        || (await loadHistoricalPublicProjectionIdsInTransaction(tx, latest.scope)).length > 0;
    }), { retryConflicts: true })),
    readHistoricalPublicKnowledge: readHistoricalKnowledge,
    readPublicKnowledgeCandidate: (candidate, query) => serialize(() => safe(() => prisma.$transaction(async tx => {
      await fenceGenerationWorkLease(tx, input);
      const current = await frame(tx, input.runId);
      const latest = stateSchema.parse(current.snapshot[key]);
      if (hash(latest) !== hash(state)) return fail();
      await validate(tx, latest);
      const version = latest.scope.representativeVersionId;
      const grant = current.snapshot[candidateKey] === undefined ? undefined : memoryGrantSchema.parse(current.snapshot[candidateKey]);
      if (!version || !grant?.itemIds.includes(candidate.memoryUseItemId)) return undefined;
      const eligible = await revalidateMemoryUseContextSourcesInTransaction(tx, {
        generationRunId: input.runId, conversationId: latest.scope.conversationId,
        useRunId: grant.useRunId, itemIds: [candidate.memoryUseItemId],
      }, { skipWithdrawnPublicKnowledge: true });
      if (!eligible.includes(candidate.memoryUseItemId)) return undefined;
      const [passage] = await readPublishedKnowledgePassagesInTransaction(tx, latest.scope.representativeId, version,
        [candidate.projectionId], query, { contentHash: candidate.contentHash, requestText: input.userText });
      return passage;
    }), { retryConflicts: true, retryConnection: true, signal: input.signal })),
    admitPublicKnowledge: (batch, options) => serialize(() => safe(() => prisma.$transaction(async tx => {
      // Completion takes the advisory run lock before the lease. Starting the
      // ledger inside this transaction must follow that order as well.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${input.runId}))`;
      await fenceGenerationWorkLease(tx, input);
      await tx.$queryRaw`SELECT "id" FROM "GenerationRun" WHERE "id" = ${input.runId} FOR UPDATE`;
      const current = await frame(tx, input.runId);
      const latest = stateSchema.parse(current.snapshot[key]);
      if (hash(latest) !== hash(state)) return fail();
      await validate(tx, latest);
      const channel = latest.scope.sourceChannel;
      if (channel !== "web" && channel !== "matrix" && channel !== "telegram") return fail();
      const historicalProjections = options?.historical ? new Set(await loadHistoricalPublicProjectionIdsInTransaction(tx, latest.scope)) : undefined;
      const started = await startOrReuseMemoryUseRunInTransaction(tx, { generationRunId: input.runId, sourceChannel: channel });
      const useRunId = started.run.id;
      const result = await recordMemoryUseSearchHitsInTransaction(tx, {
        useRunId, hits: historicalProjections
          ? batch.hits.filter(hit => hit.sourceKind === "PUBLIC_KNOWLEDGE" && historicalProjections.has(hit.publicKnowledgeProjectionId)) : batch.hits,
        ...(batch.observedUnmappedCandidateCount !== undefined ? { observedUnmappedCandidateCount: batch.observedUnmappedCandidateCount } : {}),
      }, undefined, { checkCurrentPublicAssets: true });
      if (batch.degradationReason && !started.run.reasonCode) {
        await markMemoryUseRunDegradedInTransaction(tx, useRunId, batch.degradationReason);
      }
      const previous = current.snapshot[candidateKey] === undefined ? undefined : memoryGrantSchema.parse(current.snapshot[candidateKey]);
      if (previous && previous.useRunId !== useRunId) return fail();
      const itemIds = [...new Set([...(previous?.itemIds ?? []), ...result.eligibleItems.map(item => item.memoryUseItemId)])].sort();
      const grant = memoryGrantSchema.parse({ useRunId, itemIds });
      const historicalIds = new Set(z.array(z.string()).parse(current.snapshot[historicalCandidateKey] ?? []));
      for (const item of result.eligibleItems) {
        if (historicalProjections) historicalIds.add(item.memoryUseItemId);
        // Discovery does not independently reacquire any body already read through history.
        else if (!options?.discoveryOnly) historicalIds.delete(item.memoryUseItemId);
      }
      await tx.generationRun.update({ where: { id: input.runId }, data: {
        contextSnapshot: { ...current.snapshot, [candidateKey]: grant, [historicalCandidateKey]: [...historicalIds] } as Prisma.InputJsonObject,
      } });
      return result;
    }), { retryConflicts: true })),
    reviewPublicKnowledgeBatch: async itemIds => (await checkPublicKnowledge(itemIds, false, () => ({ accepted: true }))).eligible,
    exposePublicKnowledge: async itemIds => (await checkPublicKnowledge(itemIds, true, () => ({ accepted: true }))).eligible,
    bindPublicKnowledgeLabels: async labels => {
      const ids = [...new Set(labels.flatMap(entry => entry.itemIds))];
      await checkPublicKnowledge(ids, true, available => {
        const outputLabels = labels.map(({ label, start, itemIds }) => {
          const itemId = itemIds.find(id => available.includes(id));
          if (!itemId || start < 0 || !label) return fail();
          return { itemId, start, length: label.length, digest: hash(label) };
        });
        return { accepted: true, selectedItemIds: [...new Set(outputLabels.map(entry => entry.itemId))], outputLabels };
      });
    },
    preparePublicKnowledgeDispatch: (itemIds, prepare) => checkPublicKnowledge(itemIds, true, prepare, !!state.historyDispatch),
    registerToolResult: (executionId) => serialize(async () => {
      let reference: string | undefined;
      state = await safe(() => prisma.$transaction(async tx => {
        await fenceGenerationWorkLease(tx, input);
        await tx.$queryRaw`SELECT "id" FROM "GenerationRun" WHERE "id" = ${input.runId} FOR UPDATE`;
        const current = await frame(tx, input.runId); const latest = stateSchema.parse(current.snapshot[key]);
        if (hash(latest) !== hash(state)) return fail();
        await validate(tx, latest);
        const row = await tx.toolExecution.findFirst({ where: { id: executionId, session: { generationRunId: input.runId } }, select: { sourceReceipt: true } });
        if (!row?.sourceReceipt) return latest; // never bless an old untracked result
        const receipt = receiptSchema.parse(row.sourceReceipt);
        const item = { executionId, revision: fingerprint(receipt), toolName: receiptToolName(receipt.access) };
        await validateRemote(tx, latest.scope, item, false, { visiting: new Set(), checked: new Set() });
        const remote = [...new Map([...(latest.remote ?? []), item].map(value => [value.executionId, value])).values()].sort((a,b) => a.executionId.localeCompare(b.executionId));
        const updated = stateSchema.parse({ ...latest, remote });
        await tx.generationRun.update({ where: { id: input.runId }, data: { contextSnapshot: snapshotWithState(current.snapshot, latest, updated) as Prisma.InputJsonObject } });
        reference = `${executionId}:${item.revision}`; return updated;
      }));
      return reference;
    }),
  };
}

/** Broker uses persisted server state, never a model-selected dependency list.
 * Legacy non-Pi clients remain under their existing policy contracts. */
export async function assertAgentContextForExecution(generationRunId: string) {
  return safe(() => prisma.$transaction(async tx => {
    const current = await frame(tx, generationRunId);
    if (!current.snapshot[key]) {
      if (current.snapshot.piExecutionProtocol || current.snapshot.piApprovalContinuation
        || await tx.memoryUseRun.findFirst({ where: { generationRunId }, select: { id: true } })) return fail();
      return;
    }
    const state = stateSchema.parse(current.snapshot[key]);
    const checkpoint = current.snapshot.piApprovalContinuation?.checkpoint;
    if (checkpoint && checkpoint.replaySourcesTracked !== true) return fail();
    if (checkpoint && JSON.stringify(agentContextProofSchema.parse(checkpoint.contextAuthorization)) !== JSON.stringify(proof(state))) return fail();
    await validate(tx, state);
  }));
}

/** Citation numbering consumes the same persisted, currently authorized source
 * set as execution. It does not turn an episode registry into an allowlist.
 * Caller holds the generation row lock and preserves the surrounding snapshot.
 */
export async function citationAuthorityInTransaction(tx: Tx, generationRunId: string, includeKnowledgeCandidates = false) {
  const current = await frame(tx, generationRunId);
  const state = stateSchema.parse(current.snapshot[key]);
  // Use the very frame the proof came from. Delivery still loads a fresh frame
  // after GenerationRun is updated and uses its own authorization mode.
  await validate(tx, state, { currentFrame: current });
  const candidates = includeKnowledgeCandidates && current.snapshot[candidateKey] !== undefined
    ? [memoryGrantSchema.parse(current.snapshot[candidateKey])]
    : [];
  return { scope: state.scope, snapshot: current.snapshot, memory: [...state.memory, ...candidates], remote: state.remote ?? [] };
}

export type CitationHistoryScope = State["scope"];

export async function readInterruptedV2Generation(input: { runId: string; outboxId: string; leaseAttempt: number; signal?: AbortSignal }) {
  if (input.leaseAttempt < 2) return null;
  return safe(() => prisma.$transaction(async tx => {
    await fenceGenerationWorkLease(tx, input);
    const current = await frame(tx, input.runId);
    if (current.snapshot[modelDispatchKey] === undefined) return null;
    const dispatch = modelDispatchSchema.parse(current.snapshot[modelDispatchKey]);
    if (dispatch.leaseAttempt === input.leaseAttempt) return null;
    const state = stateSchema.parse(current.snapshot[key]);
    if (hash(current.scope) !== hash(state.scope)) return fail();
    let canUseRunEvidence = true;
    try {
      await validate(tx, state);
    } catch (error) {
      if (!(error instanceof AgentContextAuthorizationError)) throw error;
      canUseRunEvidence = false;
    }
    const scope = state.scope;
    const message = await tx.message.findUnique({ where: { id: scope.inputMessageId }, select: { content: true } });
    const interaction = readRequestInteraction(message?.content);
    const revision = interaction?.type === "clarification_answer" ? interaction.revision : undefined;
    const boundDraft = revision && interaction?.preparationId ? [{ id: interaction.preparationId, revision: revision + 1 }] : [];
    const preparation = scope.contactId && scope.representativeVersionId ? await tx.serviceRequestPreparation.findFirst({
      where: {
        conversationId: scope.conversationId, contactId: scope.contactId, audienceIdentityId: scope.audienceIdentityId,
        representativeId: scope.representativeId, representativeVersionId: scope.representativeVersionId, actorRole: "visitor",
        OR: [{ sourceMessageId: scope.inputMessageId }, { confirmationMessageId: scope.inputMessageId }, ...boundDraft],
        status: { in: ["draft", "clarifying", "published"] },
      },
      select: { id: true, revision: true, status: true, result: true },
    }) : null;
    // Only use host records tied to this input. A missing draft does not rule
    // out a handoff or a dispatched tool whose outcome is still unknown.
    const checkOperation = !preparation && canUseRunEvidence && Boolean(interaction || state.remote?.length || await tx.generationRun.findFirst({
      where: { id: scope.runId, OR: [
        { computeSessions: { some: {} } },
        { approvalRequests: { some: {} } },
        { conversation: { messages: { some: { senderType: "SYSTEM", clientMessageId: `service-handoff:${scope.inputMessageId}` } } } },
      ] },
      select: { id: true },
    }));
    return { preparation: preparation ? { id: preparation.id, revision: preparation.revision, status: preparation.status } : null,
      ...(checkOperation ? { checkOperation: true as const } : {}),
      canUseRunEvidence, ...(preparation?.status === "published" && preparation.result !== null ? { publicationReceipt: preparation.result } : {}) };
  }), { retryConflicts: true, retryConnection: true, signal: input.signal });
}

export function readStoredCitationScope(snapshot: unknown): CitationHistoryScope | null {
  const parsed = scopeSchema.safeParse(record(record(snapshot)[key]).scope);
  return parsed.success ? parsed.data : null;
}

export function readOutputLabelDependencies(snapshot: unknown, text: string) {
  const raw = record(record(snapshot)[key]);
  if (raw.outputLabels === undefined) return [];
  const parsed = stateSchema.safeParse(raw);
  if (!parsed.success) return fail();
  const grant = parsed.data.memory[0];
  return (parsed.data.outputLabels ?? []).map(({ itemId, start, length, digest }) => {
    const label = text.slice(start, start + length);
    if (!grant?.itemIds.includes(itemId) || label.length !== length || hash(label) !== digest) return fail();
    return { start, end: start + length };
  });
}

export function matchesStoredCitationInput(snapshot: unknown, inputMessageId: string, text: string) {
  const parsed = messageStampsSchema.safeParse(record(record(snapshot)[key]).messages);
  return parsed.success && parsed.data.some(message => message.id === inputMessageId && message.hash === hash(text));
}

/** Scope resolution precedes loading any candidate historical answer. */
export async function citationHistoryScopeInTransaction(tx: Tx, runId: string, completedRead = false) {
  const current = await frame(tx, runId, completedRead);
  if (!supportedHistoryChannels.has(current.scope.sourceChannel) || !current.scope.episodeId
    || (!current.scope.clarificationInputFromPreviousEpisode && current.scope.episodeId !== current.scope.messageEpisodeId)) return fail();
  return current.scope;
}

async function checkedHistoryOrigin(tx: Tx, scope: CitationHistoryScope, originRunId: string) {
  const origin = await frame(tx, originRunId, true);
  for (const field of ["representativeId", "ownerId", "representativeVersionId", "conversationId", "contactId", "audienceIdentityId", "episodeId", "messageEpisodeId", "sourceChannel", "channel"] as const) {
    if (origin.scope[field] !== scope[field]) return fail();
  }
  return origin;
}

// Called only for already bound public citations from a single historical
// answer. Never share an admission decision between transactions or runs.
export async function authorizedHistoricalItemsInTransaction(tx: Tx, scope: CitationHistoryScope,
  originRunId: string, useRunId: string, itemIds: Set<string>, lockPublicKnowledge?: true) {
  const allowed = new Set<string>();
  try {
    await checkedHistoryOrigin(tx, scope, originRunId);
  } catch (error) {
    if (error instanceof AgentContextAuthorizationError) return allowed;
    throw error;
  }
  async function check(ids: string[]): Promise<void> {
    try {
      const authorized = await revalidateMemoryUseContextSourcesInTransaction(tx, {
        generationRunId: originRunId, conversationId: scope.conversationId, useRunId, itemIds: ids,
      }, lockPublicKnowledge ? { lockPublicKnowledge } : undefined);
      for (const id of authorized) allowed.add(id);
    } catch (error) {
      // A withdrawn item must hide just the affected ranges. Propagate
      // transaction failures, including NOWAIT, to the outer retry boundary.
      if (!(error instanceof MemoryUseExecutionError)
        || !["memory_use_source_rejected", "memory_use_scope_conflict", "memory_use_invalid_input"].includes(error.code)) throw error;
      if (ids.length > 1) for (const id of ids) await check([id]);
    }
  }
  const ids = [...itemIds];
  for (let offset = 0; offset < ids.length; offset += 100) await check(ids.slice(offset, offset + 100));
  return allowed;
}

/** Historical source checks may read a completed origin run, but remain model
 * input checks: the one-hour window is not bypassed by reading an origin run.
 */
export async function revalidateCitationHistoryAcquisitionInTransaction(tx: Tx, scope: CitationHistoryScope, originRunId: string,
  acquisition: { kind: "memory"; useRunId: string; itemId: string } | { kind: "remote"; executionId: string; revision: string; toolName: string },
  options: { modelTime?: number; delivery?: boolean; lockPublicKnowledge?: true } = {}) {
  const origin = await checkedHistoryOrigin(tx, scope, originRunId);
  if (acquisition.kind === "memory") {
    await revalidateMemoryUseContextSourcesInTransaction(tx, { generationRunId: originRunId, conversationId: scope.conversationId,
      useRunId: acquisition.useRunId, itemIds: [acquisition.itemId] },
      options.lockPublicKnowledge ? { lockPublicKnowledge: true } : undefined);
  } else {
    await validateRemote(tx, origin.scope, remoteSchema.parse({ executionId: acquisition.executionId, revision: acquisition.revision, toolName: acquisition.toolName }), options.delivery ?? false,
      { visiting: new Set(), checked: new Set() }, true, options.modelTime ?? Date.now());
  }
}

/** Called inside the existing provider delivery fence. Source-independent
 * system notifications are handled by that fence before this function. */
export async function revalidateAgentContextDeliveryInTransaction(tx: Tx, input: {
  runId: string; conversationId: string; outputMessageId: string; authorizedWebKnowledge?: WebPublicKnowledgeGrant | undefined;
}) {
  const run = await tx.generationRun.findUnique({ where: { id: input.runId }, select: { contextSnapshot: true, conversationId: true, outputMessageId: true } });
  if (!run) return false;
  const snapshot = record(run?.contextSnapshot);
  if (!snapshot[key]) return !snapshot.piExecutionProtocol && !snapshot.piApprovalContinuation;
  if (run?.conversationId !== input.conversationId || run.outputMessageId !== input.outputMessageId) return false;
  try {
    await validate(tx, stateSchema.parse(snapshot[key]), {
      delivery: true, directKnowledge: { authorizedWebKnowledge: input.authorizedWebKnowledge },
    });
    return true;
  } catch (error) {
    if (error instanceof AgentContextAuthorizationError
      || error instanceof MemoryUseExecutionError || error instanceof z.ZodError) return false;
    throw error;
  }
}

/** Conservative inheritance of all registered generation sources. Unrelated
 * legacy/non-Pi artifacts keep their existing contract. */
export async function isAgentContextArtifactAuthorized(input: { runId: string; representativeId: string; conversationId: string; audienceIdentityId: string; toolExecutionId?: string | null; artifactId?: string }, client?: Tx) {
  try {
    const check = async (tx: Tx) => {
      if (input.toolExecutionId && input.artifactId) {
        const row = await tx.toolExecution.findFirst({ where: { id: input.toolExecutionId, session: { generationRunId: input.runId } }, select: { sourceReceipt: true } });
        if (row?.sourceReceipt) {
          const receipt = receiptSchema.parse(row.sourceReceipt); const scope = receipt.input.scope;
          if (scope.runId !== input.runId || scope.representativeId !== input.representativeId || scope.conversationId !== input.conversationId
            || scope.audienceIdentityId !== input.audienceIdentityId || !receipt.artifacts.some(item => item.id === input.artifactId)) return false;
          await validateRemote(tx, scope, { executionId: input.toolExecutionId, revision: fingerprint(receipt), toolName: receiptToolName(receipt.access) }, true,
            { visiting: new Set(), checked: new Set() });
          return true;
        }
      }
      const origin = await tx.generationRun.findUnique({ where: { id: input.runId }, select: { contextSnapshot: true } });
      if (!origin) return false;
      const snapshot = record(origin.contextSnapshot);
      if (!snapshot[key]) {
        if (snapshot.piExecutionProtocol || snapshot.piApprovalContinuation) return false;
        return !await tx.memoryUseRun.findFirst({ where: { generationRunId: input.runId }, select: { id: true } });
      }
      const current = await frame(tx, input.runId, true);
      if (current.scope.representativeId !== input.representativeId || current.scope.conversationId !== input.conversationId
        || current.scope.audienceIdentityId !== input.audienceIdentityId) return false;
      if (current.snapshot.piApprovalContinuation?.checkpoint?.replaySourcesTracked === false) return false;
      await validate(tx, stateSchema.parse(current.snapshot[key]), { delivery: true }); return true;
    };
    return client ? await check(client) : await prisma.$transaction(check);
  } catch { return false; }
}

export async function getApprovedAgentToolExecution(input: { runId: string; approvalId: string }) {
  return prisma.toolExecution.findFirst({ where: { approvalRequestId: input.approvalId, session: { generationRunId: input.runId }, status: "SUCCEEDED" },
    select: { id: true } });
}
