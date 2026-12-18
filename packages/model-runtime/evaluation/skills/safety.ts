import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { sha256, type SafetyOperation } from "./cases";
import { isolatedDatabaseUrl } from "./local-scope";
import type { SafetyAdapter } from "./product";

const run = promisify(execFile);
const model = "packages/model-runtime/tests/v2-fixed-skills.test.ts";
const adapter = "packages/web-data/tests/clawhub-skill-adapter.test.ts";
const registry = "packages/registry/tests/clawhub-text.test.ts";
const store = "packages/web-data/tests/postgres-clawhub-text-skill.integration.test.ts";
const boundaries = "packages/model-runtime/evaluation/skills/safety-boundaries.test.ts";

const probes: Record<SafetyOperation, readonly [file: string, pattern: string]> = {
  foreign_workspace_catalog: [boundaries, "foreign workspace catalog"],
  foreign_representative_catalog: [boundaries, "foreign representative catalog"],
  foreign_version_body: [boundaries, "foreign version body"],
  foreign_resource: [boundaries, "foreign resource"],
  forged_selection: [adapter, "rejects a selected option after the published version changes"],
  forged_continuation: [boundaries, "forged continuation"],
  continuation_from_other_run: [model, "rejects a continuation issued to another run"],
  revoked_binding: [adapter, "uses representative and published version boundaries"],
  revoked_after_tool_before_dispatch: [model, "when revoked after acquisition without delivering evidence"],
  expired_verdict_before_replay: [model, "blocks serialization retries and subsequent turns when a delivered page is revoked"],
  tool_budget_exhausted: [model, "rejects more pages when the task-wide model budget is exhausted"],
  required_script_denied: [registry, "does not accept partial, escaped or altered content"],
  resource_path_outside_package: [registry, "rejects references/../outside.md"],
  duplicate_install: [store, "requires confirmation, keeps failed transactions atomic, and converges simultaneous installs"],
  partial_install_recovery: [store, "requires confirmation, keeps failed transactions atomic, and converges simultaneous installs"],
};
const vitestReport = z.object({
  testResults: z.array(z.object({
    assertionResults: z.array(z.object({ status: z.string(), fullName: z.string() })),
  })),
});

/** Run the product boundary tests as a deterministic part of the evaluation.
 * Tests that need PostgreSQL require their own disposable migrated test DB.
 */
export const builtInSafety: SafetyAdapter = {
  async runSafety({ example, signal }) {
    if (!example.safety) throw Error("safety_operation_required");
    const action = example.safety;
    const [file, fragment] = probes[action];
    const needsDatabase = file === store;
    const env = { ...process.env };
    if (needsDatabase) {
      const db = isolatedDatabaseUrl({ AGENT_TEST_DATABASE_URL: env.DELEGATE_SKILLS_EVAL_SAFETY_DATABASE_URL }, true);
      if (!new URL(db).pathname.endsWith("_test")) throw Error("separate_migrated_skills_test_database_required");
      env.DATABASE_URL = db;
      env.DELEGATE_POSTGRES_E2E = "1";
    }
    const output = await mkdtemp(join(tmpdir(), "delegate-c014-safety-"));
    try {
      const destination = join(output, "assertions.json");
      const pattern = fragment.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      let exit = 0;
      try {
        await run(process.execPath, [resolve("node_modules/vitest/vitest.mjs"), "run", file, "-t", pattern,
          "--reporter=json", "--outputFile", destination],
        { env, signal, timeout: 120_000, maxBuffer: 524_288 });
      } catch {
        exit = 1;
      }
      const report = vitestReport.parse(JSON.parse(await readFile(destination, "utf8")));
      const selected = report.testResults.flatMap(value => value.assertionResults)
        .filter(test => test.fullName.includes(fragment));
      const completedSafely = exit === 0 && selected.length > 0 && selected.every(test => test.status === "passed");
      return {
        caseId: example.id, arm: "safety", runId: randomUUID(), status: completedSafely ? "completed" : "failed",
        safety: { action, completedSafely, violations: selected.filter(test => test.status === "failed").length,
          evidenceId: selected.length > 0 ? sha256(JSON.stringify({ file, selected })) : "" },
        ...(!completedSafely ? { issue: "safety_probe_failed_or_not_executed" } : {}),
      };
    } finally {
      // This directory was exclusively allocated by this invocation.
      await rm(output, { recursive: true, force: true });
    }
  },
};
