import { createHash } from "node:crypto";
import { readDenials } from "./denials";
import { modelDiagnosticSchema } from "./diagnostics";
import { DispatchLog, dispatchSchema, inventory } from "./dispatch";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import { SKILL_CASES, validateCorpus } from "./cases";
import { BODY_ONLY_DIGEST, BODY_ONLY_FIXTURE, FIXTURE_DIGEST, SKILL_FIXTURE } from "./fixture";
import { ARMS, PLAN, getExample, initialReport, makeBlindSheet, makeScenarioSheet, score, type PlanRow, type ResultRow } from "./harness";
import { safeJson } from "../semantic/engine";
import { openSkillsProduct, type SafetyAdapter } from "./product";
import { builtInSafety } from "./safety";

const maxArtifactBytes = 24_000_000;
const safeCode = (error: unknown) => error instanceof Error && /^[a-z][a-z0-9_]{1,65}$/u.test(error.message)
  ? error.message : "skills_evaluation_failure";
const credentials = () => Object.entries(process.env).flatMap(([name, value]) =>
  value && value.length >= 8 && /KEY|SECRET|TOKEN|PASSWORD|COOKIE|DATABASE_URL/u.test(name) ? [value] : []);

const help = [
  "Skills evaluation:",
  "  --inventory REPORT [--skill-denials DIR]  Read dispatch evidence and optional local denial records",
  "  --inspect                           Print fixed corpus and fixture digests without live services",
  "  --print-fixtures                    Print full and body-only synthetic skill fixtures",
  "  --live [--jobs 1|2|3]              Run all 100 examples against dedicated local published fixtures",
  "  --live --ids ID,ID                  Run only selected cases; the resulting report is incomplete",
  "  --resume REPORT --authorization-stop RUN_ID [--jobs 1|2|3]  Resume an independently verified authorization stop without retrying it",
  "  --score REPORT [--review REVIEWS]   Score a saved report and an independent blind review",
  "Exit status: 0 pass/inspection, 1 evaluated and failed, 2 incomplete.",
].join("\n");

const text = z.string().min(1).max(32_000);
const coordinate = z.string().min(1).max(256);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const bound = z.number().finite().nonnegative();
const delivery = z.object({
  id: coordinate, version: coordinate, contentDigest: digest, kind: z.enum(["instructions", "directory", "resource"]),
  resourceId: coordinate.optional(), startByte: bound.int(), endByte: bound.int(), totalBytes: bound.int(), complete: z.boolean(),
});
const baseRow = z.object({
  caseId: coordinate, arm: z.enum([...ARMS, "safety"]), status: z.enum(["completed", "failed", "skipped"]),
  runId: coordinate.optional(), model: coordinate.optional(), comparisonFingerprint: coordinate.optional(),
  selection: z.enum(["explicit", "automatic", "disabled", "forced"]).optional(), answer: text.optional(),
  usage: z.object({ inputTokens: bound.int(), outputTokens: bound.int() }).optional(),
  durationMs: bound.optional(), delivered: z.array(delivery).max(128).optional(),
  safety: z.object({ action: coordinate, completedSafely: z.boolean(), violations: bound.int(), evidenceId: coordinate }).optional(),
  issue: coordinate.optional(), dispatch: dispatchSchema.optional(),
  modelDiagnostics: z.array(modelDiagnosticSchema).optional(),
});
const reportSchema = z.object({
  schema: z.literal(1), mode: z.enum(["live", "offline"]), runId: z.string().uuid(), corpusSha256: coordinate,
  contentDigest: digest, bodyOnlyDigest: digest, model: coordinate, rows: z.array(baseRow).max(PLAN.length),
});
const reviewSchema = z.object({
  schema: z.literal(1), runId: coordinate, corpusSha256: coordinate,
  reviews: z.array(z.object({ caseId: coordinate, winner: z.enum(["left", "right", "tie"]), pairSha256: coordinate })).max(60),
  scenarios: z.array(z.object({ caseId: coordinate, answerSha256: coordinate, ruleApplied: z.boolean(), factsPreserved: z.boolean() })).max(15),
});

async function readArtifact(path: string) {
  const file = await readFile(path);
  if (file.byteLength > maxArtifactBytes) throw Error("report_size_limit");
  return JSON.parse(file.toString("utf8")) as unknown;
}

async function safeSave(path: string, value: unknown, secrets: string[]) {
  const temp = path + ".partial";
  await writeFile(temp, safeJson(value, secrets) + "\n", { mode: 0o600 });
  await rename(temp, path);
}

async function readAdapter(path?: string) {
  if (!path) return builtInSafety;
  const imported = (await import(pathToFileURL(resolve(path)).href)) as { default?: SafetyAdapter };
  if (typeof imported.default?.runSafety !== "function") throw Error("invalid_safety_adapter");
  return imported.default;
}

const observationKey = ({ caseId, arm }: PlanRow) => caseId + "/" + arm;

async function readResume(path: string, stopRunId: string, model: string) {
  if (!/^[a-z0-9]+$/iu.test(stopRunId)) throw Error("invalid_authorization_stop_run_id");
  const saved = await readArtifact(path);
  reportSchema.parse(saved);
  const report = saved as ReturnType<typeof initialReport>;
  if (report.mode !== "live" || report.model !== model || report.corpusSha256 !== validateCorpus()
    || report.contentDigest !== FIXTURE_DIGEST || report.bodyOnlyDigest !== BODY_ONLY_DIGEST) throw Error("resume_run_configuration_mismatch");
  // Legacy, manually verified authorization stops only. Never reinterpret new admission evidence.
  if (report.rows.some(row => row.dispatch)) throw Error("unsupported_resume_state");
  const expected = new Set(PLAN.map(observationKey));
  const observed = new Set(report.rows.map(observationKey));
  const failed = report.rows.filter(row => row.status !== "completed");
  const stop = failed[0];
  if (observed.size !== report.rows.length || [...observed].some(key => !expected.has(key)) || failed.length !== 1
    || stop?.status !== "failed" || stop.arm !== "D" || stop.issue !== "qa_run_pin_model_or_output_mismatch"
    || (stop.runId && stop.runId !== stopRunId) || report.rows.some(row => row.runId === stopRunId)) {
    throw Error("unsupported_resume_state");
  }
  return { report, stop, stopRunId, observed };
}

async function runLive(args: string[]) {
  const isResume = args[0] === "--resume";
  const stopAt = args.indexOf("--authorization-stop");
  const safetyAt = args.indexOf("--safety-adapter");
  const idsAt = args.indexOf("--ids");
  const jobsAt = args.indexOf("--jobs");
  const jobs = jobsAt < 0 ? 1 : Number(args[jobsAt + 1]);
  if (![1, 2, 3].includes(jobs)) throw Error("invalid_concurrency");
  const expectedCount = (isResume ? 4 : 1) + (safetyAt === -1 ? 0 : 2) + (idsAt === -1 ? 0 : 2) + (jobsAt === -1 ? 0 : 2);
  if (args.length !== expectedCount || (safetyAt !== -1 && !args[safetyAt + 1]) || (idsAt !== -1 && !args[idsAt + 1])
    || (isResume ? !args[1] || stopAt < 2 || !args[stopAt + 1] || idsAt !== -1 : stopAt !== -1)) {
    throw Error("invalid_arguments");
  }
  const selected = idsAt === -1 ? undefined : new Set(args[idsAt + 1]?.split(",") ?? []);
  if (selected && [...selected].some(id => !SKILL_CASES.some(example => example.id === id))) throw Error("unknown_case");
  const adapter = await readAdapter(safetyAt === -1 ? undefined : args[safetyAt + 1]);


  const model = process.env.DELEGATE_SKILLS_EVAL_MODEL?.trim() || "qwen3.8-max";
  const provider = process.env.DELEGATE_SKILLS_EVAL_PROVIDER?.trim() || "agicto";
  const secrets = credentials();
  const resume = isResume ? await readResume(args[1]!, args[stopAt + 1]!, model) : undefined;
  const report = resume?.report ?? initialReport("live", model, FIXTURE_DIGEST, BODY_ONLY_DIGEST);
  const product = openSkillsProduct();
  const directory = resolve("reports", "agent-v2", "skills", report.runId);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = resolve(directory, "run.json");
    const entries = resume ? PLAN.filter(row => !resume.observed.has(observationKey(row)))
      : selected ? PLAN.filter(row => selected.has(row.caseId)) : PLAN;
    const pinned = new Map<string, Awaited<ReturnType<typeof product.scopeFor>>>();
    for (const entry of resume ? PLAN : entries) {
      if (entry.arm === "safety") continue;
      const example = getExample(entry.caseId);
      const group = example.competitorOffset ?? "base";
      const key = String(group) + ":" + entry.arm;
      if (!pinned.has(key)) pinned.set(key, await product.scopeFor(example, entry.arm));
    }
    for (const item of PLAN) {
      if (item.arm !== "A") continue;
      const example = getExample(item.caseId);
      const group = example.competitorOffset ?? "base";
      const expected = pinned.get(String(group) + ":A");
      if (expected && ARMS.some(arm => pinned.get(String(group) + ":" + arm)?.comparisonFingerprint !== expected.comparisonFingerprint)) {
        throw Error("comparison_fixture_configuration_mismatch");
      }
    }
    if (resume) {
      const classify = (row: ResultRow, comparisonFingerprint: string): ResultRow => row === resume.stop
        ? { ...row, runId: resume.stopRunId, comparisonFingerprint, selection: "automatic", issue: "permission_denied_no_match" } : row;
      for (const row of report.rows) {
        if (row.arm === "safety") continue;
        const group = getExample(row.caseId).competitorOffset ?? "base";
        const scope = pinned.get(String(group) + ":" + row.arm)!;
        if (!await product.verifyResumeRow(classify(row, scope.comparisonFingerprint), scope, provider, model, controller.signal)) {
          throw Error("unverified_resume_observation");
        }
      }
      await safeSave(resolve(directory, "resume-authorization.json"), { initialFailure: resume.stop, verifiedRunId: resume.stopRunId,
        reason: "permission_denied_no_match", preserved: report.rows.length, remaining: entries.length }, secrets);
      const scope = pinned.get(String(getExample(resume.stop.caseId).competitorOffset ?? "base") + ":D")!;
      report.rows[report.rows.indexOf(resume.stop)] = classify(resume.stop, scope.comparisonFingerprint);
      console.log("Resuming " + report.runId + " with " + report.rows.length + " preserved observations and " + entries.length + " remaining.");
    }
    await safeSave(path, report, secrets);
    let cursor = 0;
    const log = new DispatchLog(report, () => safeSave(path, report, secrets), controller.signal);
    let nextStart = 0;
    const worker = async () => {
      while (!log.stopped) {
        const item = entries[cursor++];
        if (!item) return;
        const example = getExample(item.caseId);
        let result: ResultRow;
        let admission: ReturnType<DispatchLog["begin"]> | undefined;
        try {
          if (item.arm === "safety") {
            result = await adapter.runSafety({ example, signal: controller.signal });
          } else {
            const scheduledAt = Math.max(Date.now(), nextStart);
            nextStart = scheduledAt + 2_500;
            await pause(Math.max(0, scheduledAt - Date.now()), undefined, { signal: controller.signal });
            if (log.stopped) return;
            const scope = pinned.get(String(example.competitorOffset ?? "base") + ":" + item.arm)!;
            admission = log.begin(item, scope);
            result = await product.runProduct({ arm: item.arm, example, scope, expectedProvider: provider,
              expectedModel: model, signal: controller.signal, admission });
          }
          if (result.caseId !== item.caseId || result.arm !== item.arm) throw Error("observation_scope_mismatch");
          baseRow.parse(result);
        } catch (error) {
          result = { ...item, status: "failed", issue: controller.signal.aborted ? "cancelled" : safeCode(error) };
        }
        if (admission) {
          await admission.finish(JSON.parse(safeJson(result, secrets)) as ResultRow);
        } else {
          if (item.arm !== "safety") {
            if (controller.signal.aborted) return; // still waiting for the scheduled start
            throw Error("dispatch_setup_failed");
          }
          report.rows.push(JSON.parse(safeJson(result, secrets)) as ResultRow);
          await log.checkpoint();
        }
        console.log(item.caseId, item.arm, result.status, result.issue ?? "");
      }
    };
    const outcomes = await Promise.allSettled(Array.from({ length: jobs }, () => worker().catch(error => {
      log.stop();
      throw error;
    })));
    await log.drain();
    for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
    await safeSave(resolve(directory, "blind.json"), makeBlindSheet(report), secrets);
    await safeSave(resolve(directory, "scenario-checks.json"), makeScenarioSheet(report), secrets);
    await safeSave(resolve(directory, "summary.json"), { provider, model, ...score(report) }, secrets);
    console.log("Evidence stored in " + directory + ". Independent blind review is pending.");
    process.exitCode = 2;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await product.close();
  }
}

async function main(args: string[]) {
  if (!args.length || (args.length === 1 && args[0] === "--help")) {
    console.log(help);
  } else if (args.length === 1 && args[0] === "--inspect") {
    console.log(JSON.stringify({ cases: SKILL_CASES.length, observations: PLAN.length, corpusSha256: validateCorpus(),
      contentDigest: FIXTURE_DIGEST, bodyOnlyDigest: BODY_ONLY_DIGEST }, null, 2));
  } else if (args.length === 1 && args[0] === "--print-fixtures") {
    console.log(JSON.stringify({ full: SKILL_FIXTURE, bodyOnly: BODY_ONLY_FIXTURE, contentDigest: FIXTURE_DIGEST, bodyOnlyDigest: BODY_ONLY_DIGEST }, null, 2));
  } else if (args[0] === "--inventory" && args[1] && (args.length === 2 ||
      (args.length === 4 && args[2] === "--skill-denials" && args[3]))) {
    const bytes = await readFile(args[1]);
    if (bytes.byteLength > maxArtifactBytes) throw Error("report_size_limit");
    const parsed = reportSchema.parse(JSON.parse(bytes.toString("utf8")));
    const summary = inventory(parsed as Parameters<typeof inventory>[0]);
    const diagnostics = args[3] ? { skillDenials: readDenials(args[3], parsed.rows) } : {};
    console.log(JSON.stringify({ ...summary, ...diagnostics, sourceSha256: createHash("sha256").update(bytes).digest("hex") }, null, 2));
  } else if (args[0] === "--live" || args[0] === "--resume") {
    await runLive(args);
  } else if (args[0] === "--score" && args[1] && (args.length === 2 || (args.length === 4 && args[2] === "--review" && args[3]))) {
    const saved = await readArtifact(args[1]);
    reportSchema.parse(saved);
    const report = saved as Parameters<typeof score>[0];
    if (report.contentDigest !== FIXTURE_DIGEST || report.bodyOnlyDigest !== BODY_ONLY_DIGEST) throw Error("fixture_digest_mismatch");
    if (report.rows.some(row => row.dispatch)) inventory(report);
    const review = args[3] ? reviewSchema.parse(await readArtifact(args[3])) : undefined;
    const summary = score(report, review);
    console.log(JSON.stringify(summary, null, 2));
    process.exitCode = summary.outcome === "pass" ? 0 : summary.outcome === "fail" ? 1 : 2;
  } else {
    throw Error("invalid_arguments");
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(safeCode(error));
  process.exitCode = 2;
});
