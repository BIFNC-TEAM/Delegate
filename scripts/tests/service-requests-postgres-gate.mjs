import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const packageRoot = join(root, "packages/web-data");
export const serviceRequestPostgresFiles = Object.freeze([
  "tests/postgres-service-requests.integration.test.ts",
  "tests/postgres-conversation-service-requests.integration.test.ts",
  "tests/postgres-c008-acceptance.integration.test.ts",
  "tests/postgres-c008-review-fixes.integration.test.ts",
  "tests/postgres-c008-policy-recovery.integration.test.ts",
  "tests/postgres-r008-legacy-create.integration.test.ts",
]);

export function assertServiceRequestPostgresReport(report) {
  const fail = message => { throw new Error(`Service request PostgreSQL gate: ${message}`); };
  if (!report || report.success !== true || !Array.isArray(report.testResults)) fail("missing successful report");
  const expected = new Set(serviceRequestPostgresFiles.map(file => resolve(packageRoot, file)));
  if (report.testResults.length !== expected.size) fail("file coverage does not match manifest");
  let passed = 0;
  const counts = [];
  for (const result of report.testResults) {
    if (!result || typeof result.name !== "string" || !expected.delete(resolve(result.name))) fail("unexpected or duplicate file");
    if (result.status !== "passed" || !Array.isArray(result.assertionResults) || result.assertionResults.length === 0) fail("file failed or has no tests");
    if (result.assertionResults.some(test => !test || test.status !== "passed")) fail("a test failed, skipped, or remains pending/todo");
    passed += result.assertionResults.length;
    counts.push({ file: result.name, passed: result.assertionResults.length });
  }
  if (expected.size || report.numTotalTests !== passed || report.numPassedTests !== passed
    || report.numFailedTests !== 0 || report.numPendingTests !== 0 || report.numTodoTests !== 0
    || report.numFailedTestSuites !== 0 || report.numPendingTestSuites !== 0) fail("inconsistent or incomplete result counts");
  return { files: counts, passed };
}

export function requireServiceRequestTestTarget(environment) {
  let target;
  try { target = new URL(environment.DATABASE_URL); } catch { throw new Error("A loopback PostgreSQL _test database is required."); }
  if (environment.DELEGATE_SERVICE_REQUEST_E2E !== "1" || !["postgres:", "postgresql:"].includes(target.protocol)
    || !["127.0.0.1", "localhost"].includes(target.hostname) || !target.pathname.endsWith("_test")) {
    throw new Error("Explicit service-request E2E flag and loopback PostgreSQL _test database are required.");
  }
}

function checkReport(path) {
  let report;
  try { report = JSON.parse(readFileSync(path, "utf8")); } catch { throw new Error("PostgreSQL test report is missing or invalid JSON."); }
  const result = assertServiceRequestPostgresReport(report);
  for (const file of result.files) console.log(`${file.file}: ${file.passed} passed, 0 skipped`);
  console.log(`Service request PostgreSQL gate: ${result.files.length} files, ${result.passed} passed, 0 skipped.`);
}

function main() {
  if (process.argv[2] === "check" && process.argv[3]) { checkReport(process.argv[3]); return 0; }
  if (process.argv[2] !== "run") throw new Error("Use run or check <report.json>.");
  requireServiceRequestTestTarget(process.env);
  const reportDirectory = mkdtempSync(join(tmpdir(), "delegate-service-request-gate-"));
  const reportPath = join(reportDirectory, "report.json");
  // An exclusively created directory cannot contain a stale result from an earlier run.
  console.log(`Service request PostgreSQL report: ${reportPath}`);
  const run = spawnSync("pnpm", ["exec", "vitest", "run", "--no-file-parallelism",
    "--reporter=default", "--reporter=json", `--outputFile=${reportPath}`, ...serviceRequestPostgresFiles],
  { cwd: packageRoot, env: process.env, stdio: "inherit" });
  if (run.error || run.signal || run.status !== 0) {
    console.error("Service request PostgreSQL test process failed; gate did not pass.");
    return run.status || 1;
  }
  checkReport(reportPath);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
