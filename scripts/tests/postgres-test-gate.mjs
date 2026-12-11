import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function assertPostgresTestReport(report, { name, packageRoot, files, requiredCases = {} }) {
  const fail = message => { throw new Error(`${name} gate: ${message}`); };
  if (!report || report.success !== true || !Array.isArray(report.testResults)) fail("missing successful report");
  const expected = new Map(files.map(file => [resolve(packageRoot, file), requiredCases[file]]));
  if (expected.size === 0 || report.testResults.length !== expected.size) fail("file coverage does not match manifest");
  let passed = 0;
  const counts = [];
  for (const result of report.testResults) {
    const path = typeof result?.name === "string" ? resolve(result.name) : undefined;
    const required = expected.get(path);
    if (!expected.delete(path)) fail("unexpected or duplicate file");
    if (result.status !== "passed" || !Array.isArray(result.assertionResults) || result.assertionResults.length === 0) fail("file failed or has no tests");
    if (result.assertionResults.some(test => !test || test.status !== "passed")) fail("a test failed, skipped, or remains pending/todo");
    if (required) {
      const reported = new Set(result.assertionResults.map(test => test.fullName));
      const missing = required.find(fullName => !reported.has(fullName));
      if (missing !== undefined) fail(`missing required test: ${missing}`);
    }
    passed += result.assertionResults.length;
    counts.push({ file: result.name, passed: result.assertionResults.length });
  }
  if (expected.size || report.numTotalTests !== passed || report.numPassedTests !== passed
    || report.numFailedTests !== 0 || report.numPendingTests !== 0 || report.numTodoTests !== 0
    || report.numFailedTestSuites !== 0 || report.numPendingTestSuites !== 0) fail("inconsistent or incomplete result counts");
  return { files: counts, passed };
}

export function checkPostgresTestReport(path, gate) {
  let report;
  try { report = JSON.parse(readFileSync(path, "utf8")); } catch { throw new Error("PostgreSQL test report is missing or invalid JSON."); }
  const result = assertPostgresTestReport(report, gate);
  for (const file of result.files) console.log(`${file.file}: ${file.passed} passed, 0 skipped`);
  console.log(`${gate.name} gate: ${result.files.length} files, ${result.passed} passed, 0 skipped.`);
}

export function runPostgresTestGate(gate) {
  // A fresh directory prevents an earlier report from satisfying this run.
  const reportDirectory = mkdtempSync(join(tmpdir(), "delegate-postgres-test-gate-"));
  const reportPath = join(reportDirectory, "report.json");
  console.log(`${gate.name} report: ${reportPath}`);
  const run = spawnSync("pnpm", ["exec", "vitest", "run", "--no-file-parallelism",
    "--reporter=default", "--reporter=json", `--outputFile=${reportPath}`, ...gate.files],
  { cwd: gate.packageRoot, env: process.env, stdio: "inherit" });
  if (run.error || run.signal || run.status !== 0) {
    console.error(`${gate.name} test process failed; gate did not pass.`);
    return run.status || 1;
  }
  checkPostgresTestReport(reportPath, gate);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [name, packageRoot, ...files] = process.argv.slice(2);
    if (!name || !packageRoot || !files.length) throw new Error("Provide the gate name, package root, and test files.");
    process.exitCode = runPostgresTestGate({ name, packageRoot, files });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
