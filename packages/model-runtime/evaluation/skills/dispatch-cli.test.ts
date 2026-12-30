import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { BODY_ONLY_DIGEST, FIXTURE_DIGEST } from "./fixture";
import { getExample } from "./harness";

// Standalone CLI process with no inherited credentials, no network and no database.
// The process exits immediately at each injected fault, before the next save.
const exec = promisify(execFile);
const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const resolveModule = createRequire(import.meta.url).resolve;
const loader = pathToFileURL(resolveModule("tsx")).href;
const prisma = pathToFileURL(resolveModule("@prisma/client")).href;
const bootstrap = `
import { readFileSync, readdirSync } from "node:fs";
import { PrismaClient } from "${prisma}";
const concurrent = process.env.FAULT === "concurrent";
const incomplete = ["partial", "cancelled", "unknown", "mismatch"].includes(process.env.FAULT);
let release;
const blocked = new Promise(resolve => { release = resolve; });
const report = () => {
  const root = "reports/agent-v2/skills/";
  return JSON.parse(readFileSync(root + readdirSync(root)[0] + "/run.json", "utf8"));
};
PrismaClient.prototype.$transaction = async fn => fn({
  $executeRaw: async () => 0,
  representative: { findFirst: async ({where}) => {
    const arm = where.slug.slice(-1);
    const body = arm === "b";
    return { id: arm, _count: {mcpBindings: 0}, activeVersion: { id:"version"+arm, snapshot: {
      compute:{enabled:false},mcpBindings:[],skills:arm==="a"?[]:[{slug:"@delegate-eval/humanize",
      version:body?"0.9.0":"1.0.0",contentDigest:body?"${BODY_ONLY_DIGEST}":"${FIXTURE_DIGEST}"}],
    } } };
  }},
  generationRun: {findFirst: async () => process.env.FAULT === "result" ? Promise.reject(Error("private_payload")) : ({
    status:"COMPLETED", model:process.env.FAULT === "mismatch" ? "wrong" : "qwen3.8-max", provider:"agicto",
    inputMessage:{text:${JSON.stringify(getExample("explicit-01").input)}}, outputMessage:{text:"fallback"},
    contextSnapshot:{agentTrace:{runtime:"delegate-agent-v2",
      status: concurrent ? "completed" : process.env.FAULT === "mismatch" ? "partial" : incomplete ? process.env.FAULT : "failed",
      spans: [
        {module:"tool",operation:"generate",error:"operation_timeout",resultRef:"http:429",durationMs:3},
        {module:"model",operation:"generate",durationMs:16496.3,resultRef:"http:200",payload:"private-payload",
          transport:{guardMs:2,timeoutMs:30000,fetchStartOffsetMs:11,headersOffsetMs:121,streamMs:16384,raw:"private-payload"}},
        {module:"model",operation:"other",error:"operation_cancelled",resultRef:"http:503"},
        ...concurrent ? [] : [{module:"model",operation:"generate",durationMs:12004.6,
          error:process.env.FAULT === "cancelled" ? "operation_cancelled" : "operation_timeout",
          transport:{guardMs:2,timeoutMs:30000,fetchStartOffsetMs:17000,raw:"private-payload"}}],
      ]}},
    inputTokens:0, outputTokens:0,
  })},
});
globalThis.fetch = async (url, init) => {
  const path = new URL(url).pathname;
  if (path.endsWith("/trials") && process.env.FAULT === "diagnostic") throw Error("private_payload");
  if (path.endsWith("/trials")) return Response.json({records:[]});
  if (path.endsWith("/events")) {
    if (report().rows[0].runId !== "fixture123") throw Error("missing_evidence");
    if (process.env.FAULT === "stream") throw Error("private_payload");
    if (concurrent) await blocked;
    if (process.env.FAULT === "accepted") process.exit(48);
    return new Response('data: {"status":"completed","message":{"text":"fallback"}}\\n\\n');
  }
  if (init.method !== "POST") return new Response("");
  const body = JSON.parse(init.body);
  if (!body.memoryDisclosure) return Response.json({governedMemoryDisclosure:"simulated"},{status:409});
  if (concurrent && path.endsWith("-b/chat")) {
    setTimeout(release, 50);
    return Response.json({}, {status: 429});
  }
  const row = report().rows[0];
  if (row.dispatch.phase !== "sending" || row.dispatch.clientMessageId !== body.clientMessageId) throw Error("missing_evidence");
  if (process.env.FAULT === "sending") process.exit(47);
  return Response.json({runId:"fixture123"},{status:202});
};
`;

it.each([["sending", 47], ["accepted", 48], ["settled", 2], ["concurrent", 2],
  ["partial", 2], ["cancelled", 2], ["unknown", 2], ["mismatch", 2], ["diagnostic", 2], ["stream", 2], ["result", 2]] as const)(
  "keeps the last durable state in the CLI on %s", async (phase, code) => {
    const cwd = await mkdtemp(join(tmpdir(), "c014-dispatch-"));
    try {
      const mock = join(cwd, "fake.mjs");
      await writeFile(mock, bootstrap);
      const env = { FAULT: phase, AGENT_TEST_DATABASE_URL: "postgresql://127.0.0.1:1/offline_test",
        DELEGATE_SKILLS_EVAL_OWNER_COOKIE: "synthetic-private-cookie" };
      const args = ["--import", loader, "--import", mock, cli];
      const concurrent = phase === "concurrent";
      await expect(exec(process.execPath, [...args, "--live", "--ids", "explicit-01", "--jobs", concurrent ? "3" : "1"],
        { cwd, env, timeout: 10_000 }))
        .rejects.toMatchObject({ code });
      const root = join(cwd, "reports/agent-v2/skills");
      const path = join(root, (await readdir(root))[0]!, "run.json");
      const original = await readFile(path, "utf8");
      expect(original).not.toContain(env.DELEGATE_SKILLS_EVAL_OWNER_COOKIE);
      const rows = JSON.parse(original).rows;
      expect(rows).toHaveLength(concurrent ? 2 : 1);
      if (concurrent) {
        expect(rows[0]).toMatchObject({ arm: "A", status: "completed" });
        expect(rows[1]).toMatchObject({ arm: "B", issue: "evaluation_rate_or_quota_limit", dispatch: { phase: "sending" } });
      }
      const pendingTrace = phase === "partial" || phase === "cancelled";
      const observation = phase === "stream" || phase === "diagnostic" || phase === "result";
      if (observation) {
        expect(original).not.toContain("private_payload");
        expect(rows[0]).toMatchObject({ status: "failed", issue: phase + "_read_failed" });
      }
      const rejectedTrace = phase === "unknown" || phase === "mismatch";
      expect(rows[0].dispatch.phase).toBe(concurrent ? "settled" : pendingTrace || rejectedTrace || observation ? "accepted" : phase);
      if (pendingTrace || rejectedTrace) {
        expect(rows[0]).toMatchObject({ status: "failed",
          issue: phase === "mismatch" ? "qa_run_pin_model_or_output_mismatch" : "v2_runtime_not_completed" });
        expect(rows[0]).not.toHaveProperty("answer");
      }
      expect(rows[0].runId).toBe(phase === "sending" ? undefined : "fixture123");
      if (phase === "settled" || concurrent || pendingTrace) {
        expect(original).not.toContain("private-payload");
        expect(rows[0].modelDiagnostics).toEqual([
          { durationMs: 16496.3, httpStatus: 200, errorCode: null,
            transport: { guardMs: 2, timeoutMs: 30000, fetchStartOffsetMs: 11, headersOffsetMs: 121, streamMs: 16384 } },
          ...concurrent ? [] : [{ durationMs: 12004.6, httpStatus: null,
            errorCode: phase === "cancelled" ? "operation_cancelled" : "operation_timeout",
            transport: { guardMs: 2, timeoutMs: 30000, fetchStartOffsetMs: 17000 } }],
        ]);
      } else expect(rows[0]).not.toHaveProperty("modelDiagnostics");
      const inspect = () => exec(process.execPath, ["--import", loader, cli, "--inventory", path], { cwd, env: {} });
      const result = await inspect();
      expect((await inspect()).stdout).toBe(result.stdout);
      expect(JSON.parse(result.stdout)).toMatchObject({
        permittedDispatches: 0, sourceSha256: createHash("sha256").update(original).digest("hex"),
        pending: concurrent ? ["explicit-01/B"] : phase === "settled" ? [] : ["explicit-01/A"],
        failed: phase === "settled" ? ["explicit-01/A"] : [],
      });
      expect(await readFile(path, "utf8")).toBe(original);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }, 15_000);
