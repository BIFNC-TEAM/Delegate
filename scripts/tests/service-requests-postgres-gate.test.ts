import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import { channelPlatformPostgresGate } from "./channel-platform-postgres-gate.mjs";
import { assertPostgresTestReport } from "./postgres-test-gate.mjs";
import { assertServiceRequestPostgresReport, requireServiceRequestTestTarget, serviceRequestPostgresFiles } from "./service-requests-postgres-gate.mjs";

const root = resolve(import.meta.dirname, "../..");
const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });
function directory() { const path = mkdtempSync(join(tmpdir(), "service-request-gate-test-")); temporary.push(path); return path; }
function report() {
  return { success: true, numTotalTests: 6, numPassedTests: 6, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
    numFailedTestSuites: 0, numPendingTestSuites: 0,
    testResults: serviceRequestPostgresFiles.map(file => ({ name: resolve(root, "packages/web-data", file), status: "passed", assertionResults: [{ status: "passed" }] })) };
}

describe("service-request PostgreSQL evidence", () => {
  it("accepts nonempty passing files without confusing nested suites with files", () => {
    expect(assertServiceRequestPostgresReport({ ...report(), numTotalTestSuites: 12 }).passed).toBe(6);
  });
  it.each(["skipped", "pending", "todo", "failed"])("rejects a file marked passed when an assertion is %s", status => {
    const value = report(); value.testResults[0]!.assertionResults[0]!.status = status;
    expect(() => assertServiceRequestPostgresReport(value)).toThrow();
  });
  it("rejects the Vitest all-skipped success shape", () => {
    const value = report(); value.numPassedTests = 0; value.numPendingTests = 6;
    value.testResults.forEach(file => { file.assertionResults[0]!.status = "skipped"; });
    expect(() => assertServiceRequestPostgresReport(value)).toThrow();
  });
  it.each(["missing", "extra", "duplicate", "empty", "file_failure", "counter", "success"])("rejects %s evidence", mode => {
    const value = report();
    if (mode === "missing") value.testResults.pop();
    if (mode === "extra") value.testResults.push({ ...value.testResults[0]!, name: "/unrelated.test.ts" });
    if (mode === "duplicate") value.testResults[0]!.name = value.testResults[1]!.name;
    if (mode === "empty") value.testResults[0]!.assertionResults = [];
    if (mode === "file_failure") value.testResults[0]!.status = "failed";
    if (mode === "counter") value.numPassedTests++;
    if (mode === "success") value.success = false;
    expect(() => assertServiceRequestPostgresReport(value)).toThrow();
  });
  it("rejects string counters and missing reports", () => {
    expect(() => assertServiceRequestPostgresReport({ ...report(), numPassedTests: "6" })).toThrow();
    expect(() => assertServiceRequestPostgresReport(null)).toThrow();
  });
  it.each([{}, { DATABASE_URL: "postgresql://127.0.0.1/fixture_test" },
    { DATABASE_URL: "postgresql://remote.invalid/fixture_test", DELEGATE_SERVICE_REQUEST_E2E: "1" },
    { DATABASE_URL: "postgresql://localhost/live", DELEGATE_SERVICE_REQUEST_E2E: "1" },
    { DATABASE_URL: "https://localhost/fixture_test", DELEGATE_SERVICE_REQUEST_E2E: "1" }])("rejects unsafe or disabled targets", env => {
    expect(() => requireServiceRequestTestTarget(env)).toThrow();
  });
  it("accepts the explicitly enabled loopback test target", () => {
    expect(() => requireServiceRequestTestTarget({ DATABASE_URL: "postgresql://127.0.0.1/fixture_test", DELEGATE_SERVICE_REQUEST_E2E: "1" })).not.toThrow();
  });
});

describe("channel platform PostgreSQL evidence", () => {
  const gate = channelPlatformPostgresGate;
  const [file] = gate.files;
  const requiredCases = gate.requiredCases[file];

  function channelReport(caseNames: string[]) {
    return {
      ...report(),
      numTotalTests: caseNames.length,
      numPassedTests: caseNames.length,
      testResults: [{
        name: resolve(gate.packageRoot, file),
        status: "passed",
        assertionResults: caseNames.map(fullName => ({ fullName, status: "passed" })),
      }],
    };
  }

  it("accepts all required cases and additional passing cases", () => {
    const caseNames = [...requiredCases, "additional passing case"];
    expect(assertPostgresTestReport(channelReport(caseNames), gate).passed).toBe(caseNames.length);
  });

  it.each([false, true])("rejects a missing case with replacement=%s", withReplacement => {
    const [missing, ...caseNames] = requiredCases;
    if (withReplacement) caseNames.push("unrelated passing case");
    expect(() => assertPostgresTestReport(channelReport(caseNames), gate)).toThrow(`missing required test: ${missing}`);
  });
});

function executable(path: string, content: string) { writeFileSync(path, `#!/bin/sh\n${content}\n`, { mode: 0o700 }); }
describe("failure propagation without a real database", () => {
  it("fails before starting a fixture when Docker is missing", () => {
    const bin = directory();
    symlinkSync("/usr/bin/dirname", join(bin, "dirname"));
    const result = spawnSync("/bin/bash", [resolve(root, "scripts/tests/service-requests.pg16.sh")], {
      env: { ...process.env, PATH: bin }, encoding: "utf8",
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("docker is required");
  });
  it.each(["missing", "malformed", "process_failure"])("fails CLI on %s test results", mode => {
    const bin = directory();
    executable(join(bin, "pnpm"), mode === "process_failure" ? "exit 7" : mode === "missing" ? "exit 0"
      : 'for arg in "$@"; do case "$arg" in --outputFile=*) printf broken > "${arg#--outputFile=}";; esac; done');
    const result = spawnSync(process.execPath, [resolve(root, "scripts/tests/service-requests-postgres-gate.mjs"), "run"], {
      env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, DATABASE_URL: "postgresql://127.0.0.1/fixture_test", DELEGATE_SERVICE_REQUEST_E2E: "1" }, encoding: "utf8",
    });
    expect(result.status).toBe(mode === "process_failure" ? 7 : 1);
    const reportPath = result.stdout.match(/Service request PostgreSQL report: (.+)/)?.[1];
    if (reportPath) temporary.push(dirname(reportPath));
  });
  it.each(["docker_failure", "storage_failure", "migration_failure", "test_failure", "cleanup_failure", "termination"])("fails and cleans only its fixture on %s", mode => {
    const bin = directory(); const calls = join(bin, "docker-calls");
    symlinkSync(process.execPath, join(bin, "node"));
    executable(join(bin, "docker"), `printf '%s\\n' "$*" >> '${calls}'
case "$1" in
 run) ${mode === "docker_failure" ? "exit 4" : "exit 0"};;
 inspect) case "$*" in *Health*) echo healthy;; *) echo '${mode === "storage_failure" ? "volume" : "rw,noexec,nosuid,size=512m"}';; esac;;
 port) echo 127.0.0.1:54321;;
 stop) ${mode === "cleanup_failure" ? "exit 8" : "exit 0"};;
 *) exit 9;; esac`);
    executable(join(bin, "pnpm"), `case "$*" in
 --version) echo 10.23.0;;
 *db:deploy*) ${mode === "migration_failure" ? "exit 5" : mode === "termination" ? 'kill -TERM "$PPID"; exit 0' : "exit 0"};;
 *) ${mode === "test_failure" ? "exit 6" : "exit 0"};; esac`);
    const result = spawnSync("/bin/bash", [resolve(root, "scripts/tests/service-requests.pg16.sh")], {
      env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8",
    });
    expect(result.status).toBe({ docker_failure: 4, storage_failure: 3, migration_failure: 5, test_failure: 6, cleanup_failure: 1, termination: 143 }[mode]);
    const commands = readFileSync(calls, "utf8").trim().split("\n");
    const stop = commands.find(line => line.startsWith("stop "))!;
    expect(stop).toMatch(/^stop delegate-service-requests-pg16-\d+-\d+-\d+$/);
    expect(commands[0]).toContain(`--name ${stop.slice(5)} `);
    expect(commands[0]).toContain("--tmpfs /var/lib/postgresql/data:");
    expect(commands.some(line => /volume|prune|reset/.test(line))).toBe(false);
  });
});

it("connects the independent CI job to the same root entry and tests its result checker", () => {
  const scripts = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).scripts;
  expect(scripts["test:postgres:service-requests"]).toBe("bash scripts/tests/service-requests.pg16.sh");
  const workflow = readFileSync(resolve(root, ".github/workflows/verify.yml"), "utf8");
  const job = workflow.split("  service-requests-postgres:")[1]?.split(/^  [a-z][a-z-]+:/m)[0];
  expect(job).toContain("run: pnpm test:postgres:service-requests");
  expect(job).not.toMatch(/continue-on-error:\s*true/);
  expect(workflow).toContain("run: pnpm test:service-request-postgres-gate");
});
