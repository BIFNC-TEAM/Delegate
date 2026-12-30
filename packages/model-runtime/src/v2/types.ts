import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type { PiArtifact, PiCapabilityResult, PiModelBinding, PiRuntimeEvent, PiSource, PiSpan, PiToolContext } from "../pi/types";
import type { V2Budget } from "./config";
import type { CitationDiagnostics, CitationRange } from "./citations";
import type { V2DeliveredSkillContent, V2SkillDelivery, V2SkillIdentity } from "./skill-tools";

export type V2Tool = Omit<AgentTool<any>, "execute"> & {
  category: "knowledge" | "web" | "mcp" | "skill" | "sandbox" | "control";
  effect: "read" | "write" | "unknown";
  approvalRequired?: boolean;
  /** V2 can prime authorized candidates from the actual user request before the first model call. */
  fixedSkillDirectory?: true;
  execute(callId: string, args: any, signal: AbortSignal, context: PiToolContext, budget?: {
    toolOutputBytes: number;
    selectedSkill?: V2SkillIdentity;
    automaticSkillQuery?: string;
  }): Promise<PiCapabilityResult & { skillDelivery?: V2SkillDelivery }>;
};
export type V2Usage = { modelTurns: number; toolCalls: number; attempts: number; tokens: number; inputTokens: number; outputTokens: number; costUsd: number; activeMs: number };
export const emptyV2Usage = (): V2Usage => ({ modelTurns: 0, toolCalls: 0, attempts: 0, tokens: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, activeMs: 0 });
export type V2Session = {
  version: 1;
  scope: string;
  taskId: string;
  status: "waiting_user";
  /** Only user messages + the clarification, never tool bodies or hidden reasoning. */
  messages: AgentMessage[];
  usage: V2Usage;
  /** No result content. Prevents accidental repeat effects across a clarification. */
  attemptedWrites: string[];
};
export type V2TraceCall = {
  requestId: string; traceId: string; toolCallId: string; toolName: string; category: string;
  argumentCount: number; startedAt: string; durationMs: number; attempts: number;
  status: "ok" | "error" | "cancelled" | "timeout" | "blocked"; error?: string;
  /** Host-only lookup key for an expired sandbox attempt, never proof of a result. */
  logicalActionOrdinal?: number;
  sourceIds: string[]; outputBytes: number;
};
export type V2RunInput = {
  requestId: string; sessionId: string; scope: string; userText: string; timezone: string;
  currentTime?: string; instructions?: string; model: PiModelBinding; tools: V2Tool[];
  /** Read-only material for an isolated trial. Never used to discover skills or added to system instructions. */
  trialReference?: string;
  /** Optional location already authorized by the host; never inferred from timezone/IP/tool output. */
  authorizedUserLocation?: string;
  context: PiToolContext; budget?: Partial<V2Budget>; session?: V2Session;
  /** Host verified that this clarification has no bound service interaction. */
  restartSpentReadOnlyTask?: boolean;
  /** Selected and resolved by the trusted request host to an exact installed version. */
  selectedSkill?: V2SkillIdentity;
  history?: AgentMessage[]; signal?: AbortSignal;
  /** Trusted public Web navigation. Only exposed when the host supplies its publication check. */
  faqNavigation?: {
    hasPublishedEntries(): Promise<boolean>;
    browse: string;
    empty: string;
    unanswered: string;
  };
  /** Single-turn hosts without a task store can opt out of the built-in follow-up tool. */
  disableClarification?: boolean;
  /** Leading complete, independently authorized history pairs in the selected
   * history/session input. Active task messages follow those pairs. */
  historyPairCount?: number;
  /** Staged reference protocol. The trusted host assigns source numbers only
   * after acquisition/authorization. Absent until persistence/host rollout.
   * A stable episode number is not itself an authorization grant.
   */
  citationSourceNumber?(source: PiSource, acquisition: Pick<PiCapabilityResult, "contextSourceRef" | "resultRef">): Promise<string>;
  /** Required together for live public knowledge. Offline fixtures can omit the group. */
  publicKnowledgeDispatch?: {
    reviewBatch(itemIds: string[]): Promise<string[]>;
    /** Host-only labels from committed model requests, for validating the eventual reply. */
    recordCandidates?(candidates: Array<{ title: string; heading?: string; memoryUseItemId: string }>): void;
    /** Prepare the actual request from the final eligible IDs before committing them. The callback can run again on transaction retry. */
    expose<T extends { accepted: boolean; selectedItemIds?: string[]; historyPairCount?: number }>(input: {
      itemIds: string[];
      prepare(eligibleIds: string[]): T;
    }): Promise<T>;
  };
  /** Required host gate; rechecked before each model/tool/result/release boundary. */
  authorize(boundary: "model" | "tool" | "tool_result" | "release", tool?: V2Tool, args?: unknown): Promise<void>;
  /** This run's known cumulative model usage, excluding previous clarification runs. */
  recordModelUsage?(usage: Pick<V2Usage, "inputTokens" | "outputTokens" | "costUsd">): Promise<void>;
  /** Host-supplied task store. Save must succeed before exposing a clarification. */
  saveSession?(session: V2Session): Promise<void>;
  onEvent?(event: PiRuntimeEvent): Promise<void> | void;
  /** Deterministic host validation only. At most one correction within the
   * existing task budget; does not reset write fingerprints or usage. */
  finalFeedback?(draft: string, mode?: { shortAnswer: true; intent?: "consultation" | "application_deferred" }): string | undefined;
  clarificationFeedback?(question: string): string | undefined;
};
export type V2RunResult = {
  runtime: "delegate-agent-v2"; requestId: string; traceId: string;
  status: "completed" | "partial" | "waiting_user" | "failed" | "cancelled";
  text: string; sources: PiSource[]; artifacts: PiArtifact[]; invalidCitations: string[];
  /** Host-only ledger mapping; omit from public API/telemetry. */
  sourceBindings: Record<string, string>;
  /** Trusted tool receipt coordinates for cited sources, only for host authorization. */
  citedSourceReceipts?: Record<string, { reference: string; toolName: string }>;
  publicKnowledgeIncomplete?: boolean;
  /** Only the host's fixed index notice was delivered, without an answer. */
  knowledgeNoticeOnly?: true;
  /** Host-generated failure with no deliverable answer, regardless of model spend. */
  failureNoticeOnly?: true;
  /** The inherited clarification could not admit its first model call. */
  restartedTask?: true;
  publicFaqLink?: "browse_only" | "also_answer";
  citationRanges?: CitationRange[];
  citationStatus?: CitationDiagnostics["status"];
  citationDiagnostics?: CitationDiagnostics;
  /** Host-only, one verified release digest per actual model dispatch, in order. */
  platformSystemRevisions: string[];
  /** Safe identity of the actual bound model, transport, reasoning and task limits. */
  modelProfile?: string;
  modelCalls: number; toolCalls: number; totalDurationMs: number; firstTextMs?: number;
  usage: V2Usage; taskUsage: V2Usage; session?: V2Session;
  /** Costs use configured provider prices; false means zero is not a price claim. */
  costAvailable: boolean;
  events: PiRuntimeEvent[]; spans: PiSpan[]; calls: V2TraceCall[]; error?: string;
  contextLimitReason?: "input_too_long" | "output_space";
  /** Host-only evidence of ranges sent; never attach this array to public output. */
  deliveredSkillContent?: V2DeliveredSkillContent[];
  skillDeliveryIssue?: "permission_denied" | "budget_exhausted";
  /** Outcome of a skill directory result that was actually delivered. */
  skillDiscovery?: "matched" | "no_match" | "partial";
};
export class V2Error extends Error {
  constructor(readonly code: "permission_denied" | "context_temporarily_unavailable" | "context_unavailable" | "unavailable" | "invalid_result" | "invalid_paired_history" | "invalid_knowledge_source_pairing" | "empty_result" | "transient" | "timeout" | "cancelled" | "budget_exhausted" | "no_progress" | "unknown_effect" | "context_limit" | "session_scope_mismatch") { super(code); }
}

export class V2ContextLimitError extends V2Error {
  constructor(readonly reason: NonNullable<V2RunResult["contextLimitReason"]>) { super("context_limit"); }
}

/** Distinct from an expired wait for a receipt, where the effect is unknown. */
export class V2ConfirmedCommandTimeout extends V2Error {
  constructor() { super("timeout"); }
}

/** A trusted host has established that parameter correction is safe. */
export class V2RecoverableToolError extends V2Error {
  constructor(readonly disposition: "not_dispatched" | "isolated_output_rejected" | "isolated_program_failed" | "read_failed", readonly reason: string, readonly feedback: string) {
    super(disposition === "not_dispatched" || disposition === "read_failed" ? "unavailable" : "invalid_result");
  }
}
