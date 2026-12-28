import { modelDiagnostics } from "./diagnostics";
import type { Admission } from "./dispatch";
import { PrismaClient } from "@prisma/client";
import { agentContextBlockedMessage } from "@delegate/runtime";
import { z } from "zod";
import { parseSse } from "../product/client";
import { BODY_ONLY_VERSION, TARGET, sha256, type SkillCase } from "./cases";
import { BODY_ONLY_DIGEST, FIXTURE_DIGEST } from "./fixture";
import { getExample, runSelection, type Arm, type ResultRow } from "./harness";

import { QA_OWNER_ID, isolatedDatabaseUrl, localOrigin, representativeSlug } from "./local-scope";
export { isolatedDatabaseUrl } from "./local-scope";
const MAX_RESPONSE_BYTES = 2_000_000;

type ProductScope = { representativeId: string; slug: string; publishedVersionId: string; comparisonFingerprint: string };

/** Safety setup and mutations belong to the separately isolated host. */
export interface SafetyAdapter {
  runSafety(input: { example: SkillCase; signal: AbortSignal }): Promise<ResultRow>;
}

const published = z.object({
  compute: z.object({ enabled: z.literal(false) }),
  mcpBindings: z.array(z.unknown()).max(0),
  skills: z.array(z.object({ slug: z.string(), version: z.string(), contentDigest: z.string().optional() }).passthrough()),
}).passthrough();
const records = z.object({ records: z.array(z.object({
  runId: z.string(),
  mode: z.literal("public"),
  evidence: z.object({
    selection: z.enum(["explicit", "automatic"]),
    stage: z.enum(["denied", "incomplete", "loaded", "no_match", "candidate_only", "not_searched"]),
    discovery: z.string().optional(),
    issue: z.string().optional(),
    delivered: z.array(z.object({
      id: z.string(), version: z.string(), contentDigest: z.string(),
      kind: z.enum(["instructions", "directory", "resource"]),
      resourceId: z.string().optional(), startByte: z.number().int(), endByte: z.number().int(),
      totalBytes: z.number().int(), complete: z.boolean(),
    })),
    durationMs: z.number().nonnegative().optional(),
  }),
})) });

async function responseText(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > MAX_RESPONSE_BYTES) throw Error("response_too_large");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function observeChat(origin: string, scope: Pick<ProductScope, "slug">, input: string,
  signal: AbortSignal, admission: Admission, transport: typeof fetch = fetch) {
  const cookies = new Map<string, string>();
  const path = origin + "/reps/" + encodeURIComponent(scope.slug) + "/chat";
  const request = async (suffix = "", init: RequestInit = {}) => {
    const cookie = [...cookies.values()].join("; ");
    const result = await transport(path + suffix, {
      ...init, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(150_000)]),
      headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie, ...init.headers },
    });
    for (const value of result.headers.getSetCookie()) {
      const first = value.split(";")[0];
      if (first && first.includes("=")) cookies.set(first.slice(0, first.indexOf("=")), first);
    }
    if (result.status === 429 || result.status === 402) throw Error("evaluation_rate_or_quota_limit");
    return { status: result.status, text: await responseText(result) };
  };
  if ((await request()).status !== 200) throw Error("chat_unavailable");
  const disclosure = await request("", { method: "POST", body: JSON.stringify({ message: input, memoryDisclosure: null }) });
  const proof = JSON.parse(disclosure.text)?.governedMemoryDisclosure;
  if (disclosure.status !== 409 || !proof) throw Error("disclosure_protocol_changed");
  await admission.prepare();
  admission.guard();
  const response = await request("", {
    method: "POST", body: JSON.stringify({ message: input, clientMessageId: admission.clientMessageId, memoryDisclosure: proof }),
  });
  const runId = JSON.parse(response.text)?.runId as unknown;
  if (response.status !== 202 || typeof runId !== "string" || !/^[a-z0-9]{1,256}$/iu.test(runId)) throw Error("admission_failed");
  await admission.accepted(runId);
  // Once admitted, observe the same run. Never replay an unknown request.
  const stream = await request("/runs/" + runId + "/events", { headers: { Accept: "text/event-stream" } })
    .catch(error => {
      if (error instanceof Error && ["evaluation_rate_or_quota_limit", "response_too_large"].includes(error.message)) throw error;
      throw Error("stream_read_failed");
    });
  if (stream.status !== 200) throw Error("stream_unavailable");
  return { runId, ...parseSse(stream.text) };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value && typeof value === "object") {
    return "{" + Object.keys(value).sort().filter(key => (value as Record<string, unknown>)[key] !== undefined)
      .map(key => JSON.stringify(key) + ":" + canonicalJson((value as Record<string, unknown>)[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

export function openSkillsProduct(env: NodeJS.ProcessEnv = process.env) {
  const ownerCookie = env.DELEGATE_SKILLS_EVAL_OWNER_COOKIE;
  if (!ownerCookie?.trim() || ownerCookie.length > 16_000 || /[\r\n]/u.test(ownerCookie)) throw Error("qa_cookie_required");
  const reps = localOrigin(env.DELEGATE_SKILLS_EVAL_REPS_URL, "http://127.0.0.1:13002");
  const dashboard = localOrigin(env.DELEGATE_SKILLS_EVAL_DASHBOARD_URL, "http://127.0.0.1:13001");
  const db = new PrismaClient({ datasourceUrl: isolatedDatabaseUrl(env) });

  async function scopeFor(example: SkillCase, arm: Arm): Promise<ProductScope> {
    const slug = representativeSlug(arm, example.competitorOffset);
    return db.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const rep = await tx.representative.findFirst({
        where: { slug, ownerId: QA_OWNER_ID, sandboxTestEligible: false, accessMode: "FREE", computeEnabled: false },
        select: { id: true, activeVersion: { select: { id: true, snapshot: true } }, _count: { select: { mcpBindings: true } } },
      });
      if (!rep?.activeVersion || rep._count.mcpBindings !== 0) throw Error("qa_scope_unavailable");
      const snapshot = published.parse(rep.activeVersion.snapshot);
      const target = snapshot.skills.filter(skill => skill.slug === TARGET.id);
      const version = arm === "B" ? BODY_ONLY_VERSION : TARGET.version;
      const digest = arm === "B" ? BODY_ONLY_DIGEST : FIXTURE_DIGEST;
      if (arm === "A" ? target.length !== 0 : (
        target.length !== 1 || target[0]?.version !== version || target[0].contentDigest !== digest
      )) throw Error("qa_fixture_variant_mismatch");
      const others = snapshot.skills.filter(skill => skill.slug !== TARGET.id);
      if (example.competitorOffset !== undefined && (
        others.length < 5 || (arm !== "A" && snapshot.skills.indexOf(target[0]!) !== example.competitorOffset)
      )) throw Error("qa_fixture_candidate_order_mismatch");
      const { skills: _skills, channels, skillMatchingRules, ...configuration } = snapshot;
      const stableChannels = Array.isArray(channels) ? channels.map((value: unknown) => {
        const { externalUserId: _publicPath, ...rest } = z.record(z.string(), z.unknown()).parse(value);
        return rest;
      }) : channels;
      const comparisonFingerprint = sha256(canonicalJson({ ...configuration, channels: stableChannels, skills: others,
        ...(others.some(skill => skill.contentDigest) ? { skillMatchingRules } : {}),
      }));
      return { representativeId: rep.id, slug, publishedVersionId: rep.activeVersion.id, comparisonFingerprint };
    });
  }

  async function runProduct(input: { example: SkillCase; arm: Arm; expectedProvider: string; expectedModel: string; scope: ProductScope; signal: AbortSignal; admission: Admission }): Promise<ResultRow> {
    const { example, arm, expectedProvider, expectedModel, scope, signal } = input;
    const explicit = arm === "B" || arm === "C" || (arm === "D" && example.category === "explicit");
    const before = await scopeFor(example, arm);
    if (before.publishedVersionId !== scope.publishedVersionId || before.comparisonFingerprint !== scope.comparisonFingerprint) {
      throw Error("comparison_fixture_changed");
    }
    const message = (explicit ? "$" + TARGET.id + " " : "") + example.input;
    const started = performance.now();
    const chat = await observeChat(reps, scope, message, signal, input.admission);
    const durationMs = Math.round(performance.now() - started);
    const evidence = await readDiagnostic(scope, chat.runId, signal).catch(error => {
      if (error instanceof Error && ["diagnostic_unavailable", "diagnostic_ambiguous_or_missing", "response_too_large"].includes(error.message)) throw error;
      throw Error("diagnostic_read_failed");
    });
    if (!evidence && arm !== "A") throw Error("diagnostic_ambiguous_or_missing");
    if (evidence && evidence.selection !== (explicit ? "explicit" : "automatic")) throw Error("diagnostic_selection_mismatch");
    const dbRun = await readRun(scope, chat.runId).catch(() => { throw Error("result_read_failed"); });
    const after = await scopeFor(example, arm);
    if (after.publishedVersionId !== scope.publishedVersionId || after.comparisonFingerprint !== scope.comparisonFingerprint) {
      throw Error("comparison_fixture_changed");
    }
    const metrics = dbRun?.inputTokens !== null && dbRun?.inputTokens !== undefined && dbRun.outputTokens !== null
      ? { usage: { inputTokens: dbRun.inputTokens, outputTokens: dbRun.outputTokens } } : {};
    const identity = { caseId: example.id, arm, runId: chat.runId, comparisonFingerprint: scope.comparisonFingerprint };
    if (arm === "D" && !explicit && chat.status === "completed" && chat.answer === agentContextBlockedMessage
      && isNoMatchAuthorizationStop(dbRun, evidence, message)) {
      return { ...identity, status: "failed", issue: "permission_denied_no_match", selection: "automatic",
        answer: chat.answer, delivered: [], ...metrics, durationMs };
    }
    if (chat.status !== "completed" || dbRun?.status !== "COMPLETED" || dbRun.provider !== expectedProvider
      || dbRun.model !== expectedModel || dbRun.inputMessage.text !== message || dbRun.outputMessage?.text !== chat.answer) {
      throw Error("qa_run_pin_model_or_output_mismatch");
    }
    const trace = z.object({ agentTrace: z.object({
      runtime: z.literal("delegate-agent-v2"), status: z.enum(["completed", "failed", "partial", "cancelled"]),
      spans: z.unknown().optional(),
    }) }).safeParse(dbRun.contextSnapshot);
    if (!trace.success) throw Error("v2_runtime_not_completed");
    const diagnostics = modelDiagnostics(trace.data.agentTrace.spans);
    if (trace.data.agentTrace.status === "partial" || trace.data.agentTrace.status === "cancelled") {
      // Admission already saved the run ID. Returning it here would mark
      // this observation settled in DispatchLog.finish instead of pending.
      return { caseId: example.id, arm, status: "failed", issue: signal.aborted ? "cancelled" : "v2_runtime_not_completed",
        ...diagnostics };
    }
    if (trace.data.agentTrace.status === "failed") {
      return { ...identity, status: "failed", issue: "v2_runtime_not_completed", model: dbRun.model,
        durationMs, ...metrics, ...diagnostics };
    }
    return {
      ...identity, status: "completed", model: dbRun.model,
      selection: runSelection(arm, example), answer: chat.answer,
      delivered: (evidence?.delivered ?? []).map(({ resourceId, ...part }) => ({ ...part, ...(resourceId ? { resourceId } : {}) })),
      ...metrics, ...diagnostics, durationMs,
      ...(evidence?.stage === "denied" || evidence?.stage === "incomplete" ? { issue: evidence.stage } : {}),
    };
  }

  async function readDiagnostic(scope: ProductScope, runId: string, signal: AbortSignal) {
    const diagnosticUrl = dashboard + "/api/dashboard/skills/trials?" + new URLSearchParams({ rep: scope.slug, runId });
    const response = await fetch(diagnosticUrl, {
      redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      headers: { Accept: "application/json", Cookie: ownerCookie! },
    });
    if (!response.ok) throw Error("diagnostic_unavailable");
    const match = records.parse(JSON.parse(await responseText(response))).records.filter(row => row.runId === runId);
    if (match.length > 1) throw Error("diagnostic_ambiguous_or_missing");
    return match[0]?.evidence;
  }

  function readRun(scope: ProductScope, runId: string) {
    return db.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return tx.generationRun.findFirst({
        where: { id: runId, representativeVersionId: scope.publishedVersionId,
          conversation: { representative: { id: scope.representativeId, slug: scope.slug, ownerId: QA_OWNER_ID } } },
        select: { provider: true, model: true, status: true, inputTokens: true, outputTokens: true,
          contextSnapshot: true, inputMessage: { select: { text: true } }, outputMessage: { select: { text: true } } },
      });
    });
  }

  function isNoMatchAuthorizationStop(dbRun: Awaited<ReturnType<typeof readRun>>, evidence: Awaited<ReturnType<typeof readDiagnostic>>, message: string) {
    return dbRun?.status === "COMPLETED" && dbRun.provider === null && dbRun.model === null
      && dbRun.inputMessage.text === message && dbRun.outputMessage?.text === agentContextBlockedMessage
      && evidence?.selection === "automatic" && evidence.stage === "denied" && evidence.issue === "permission_denied"
      && evidence.discovery === "no_match" && evidence.delivered.length === 0;
  }

  async function verifyResumeRow(row: ResultRow, scope: ProductScope, expectedProvider: string, model: string, signal: AbortSignal) {
    if (row.arm === "safety" || !row.runId || row.comparisonFingerprint !== scope.comparisonFingerprint) return false;
    const example = getExample(row.caseId);
    const explicit = row.arm === "B" || row.arm === "C" || (row.arm === "D" && example.category === "explicit");
    const message = (explicit ? "$" + TARGET.id + " " : "") + example.input;
    const dbRun = await readRun(scope, row.runId);
    if (row.arm === "D" && row.status === "failed" && row.issue === "permission_denied_no_match" && !explicit) {
      return isNoMatchAuthorizationStop(dbRun, await readDiagnostic(scope, row.runId, signal), message);
    }
    return row.status === "completed" && dbRun?.status === "COMPLETED" && dbRun.provider === expectedProvider
      && dbRun.model === model && dbRun.inputMessage.text === message && dbRun.outputMessage?.text === row.answer;
  }

  return { scopeFor, runProduct, verifyResumeRow, close: () => db.$disconnect() };
}
