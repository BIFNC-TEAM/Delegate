import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { BODY_ONLY_DIGEST, FIXTURE_DIGEST } from "./fixture";
import { initialReport } from "./harness";

const exec = promisify(execFile);
const resolve = createRequire(import.meta.url).resolve;
const loader = pathToFileURL(resolve("tsx")).href;
const preload = new URL("./denial-preload.ts", import.meta.url).href;
const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));

it("requires a QA preload, pins the fixture and joins only the matching accepted run without changing inventory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "denial-cli-"));
  const records = join(dir, "records");
  const db = "postgresql://127.0.0.1:1/c014_offline_test";
  const env = { DATABASE_URL: db, AGENT_TEST_DATABASE_URL: db, DELEGATE_SKILLS_EVAL_DENIAL_DIR: records };
  const bootstrap = join(dir, "offline.mjs");
  const path = join(dir, "run.json");
  const report = initialReport("live", "qwen3.8-max", FIXTURE_DIGEST, BODY_ONLY_DIGEST);
  const original = JSON.stringify({ ...report, rows: [{
    caseId: "negative-03", arm: "C", runId: "run1", status: "failed", comparisonFingerprint: "a".repeat(64),
    dispatch: { batchId: report.runId, clientMessageId: randomUUID(), publishedVersionId: "v1", phase: "accepted" },
  }] });
  try {
    writeFileSync(path, original);
    writeFileSync(bootstrap, `
      import assert from "node:assert/strict";
      import { PrismaClient } from "${pathToFileURL(resolve("@prisma/client")).href}";
      globalThis.fetch = () => { throw Error("unexpected_network"); };
      PrismaClient.prototype.$transaction = async fn => fn({
        $executeRaw: async () => 0,
        representative: { findMany: async ({ where }) => {
          assert.equal(where.ownerId, "qa_c014_skills_evaluation");
          assert.ok(where.slug.in.includes("qa-c014-skills-c"));
          return [{ id: "rep1", activeVersionId: "v1" }];
        } },
      });
    `);
    const command = `
      import { observeSkillDenial } from "${new URL("../../src/v2/skill-denial.ts", import.meta.url).href}";
      for (const representativeId of ["other", "rep1"]) {
        observeSkillDenial({runId: representativeId === "other" ? "run2" : "run1", representativeId,
          representativeVersionId: "v1"}, "read_skill_resource", "lookup", "unknown_reference");
      }
    `;
    const run = (params: NodeJS.ProcessEnv, enabled = true) => exec(process.execPath,
      ["--import", loader, "--import", bootstrap, ...(enabled ? ["--import", preload] : []), "--input-type=module", "-e", command],
      { cwd: dir, env: params, timeout: 8_000 });
    await run(env, false);
    await expect(run({ ...env, NODE_ENV: "production" })).rejects.toMatchObject({ code: 1 });
    await expect(run({ ...env, DATABASE_URL: db + "other" })).rejects.toMatchObject({ code: 1 });
    expect(readdirSync(dir)).not.toContain("records");
    await run(env);
    expect(readdirSync(records)).toHaveLength(1);
    expect(statSync(records).mode & 0o077).toBe(0);
    expect(statSync(join(records, readdirSync(records)[0]!)).mode & 0o077).toBe(0);
    const inspect = async (...extra: string[]) => JSON.parse((await exec(process.execPath,
      ["--import", loader, cli, "--inventory", path, ...extra], { cwd: dir, env: {} })).stdout);
    const before = await inspect();
    expect(before).toMatchObject({ permittedDispatches: 0, pending: ["negative-03/C"] });
    expect(before).not.toHaveProperty("skillDenials");
    expect(await inspect("--skill-denials", records)).toEqual({ ...before,
      skillDenials: [{ coordinate: "negative-03/C", tool: "read_skill_resource", stage: "lookup", reason: "unknown_reference" }] });
    expect(readFileSync(path, "utf8")).toBe(original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
