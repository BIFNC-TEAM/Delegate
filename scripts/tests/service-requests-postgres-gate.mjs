import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertPostgresTestReport, checkPostgresTestReport, runPostgresTestGate } from "./postgres-test-gate.mjs";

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

const gate = { name: "Service request PostgreSQL", packageRoot, files: serviceRequestPostgresFiles };

export function assertServiceRequestPostgresReport(report) {
  return assertPostgresTestReport(report, gate);
}

export function requireServiceRequestTestTarget(environment) {
  let target;
  try { target = new URL(environment.DATABASE_URL); } catch { throw new Error("A loopback PostgreSQL _test database is required."); }
  if (environment.DELEGATE_SERVICE_REQUEST_E2E !== "1" || !["postgres:", "postgresql:"].includes(target.protocol)
    || !["127.0.0.1", "localhost"].includes(target.hostname) || !target.pathname.endsWith("_test")) {
    throw new Error("Explicit service-request E2E flag and loopback PostgreSQL _test database are required.");
  }
}

function main() {
  if (process.argv[2] === "check" && process.argv[3]) { checkPostgresTestReport(process.argv[3], gate); return 0; }
  if (process.argv[2] !== "run") throw new Error("Use run or check <report.json>.");
  requireServiceRequestTestTarget(process.env);
  return runPostgresTestGate(gate);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
