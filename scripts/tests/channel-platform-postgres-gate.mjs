import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runPostgresTestGate } from "./postgres-test-gate.mjs";

const entry = fileURLToPath(import.meta.url);
const packageRoot = resolve(dirname(entry), "../..");
const file = "scripts/tests/channel-platform.postgres.test.ts";
const requiredCases = [
  "unifies Web identity and entitlement while preserving native Matrix and Telegram routing",
  "owner-scopes Matrix control operations and records auditable state transitions",
  "rechecks Matrix channel state after waiting for a lifecycle advisory lock",
  "recovers manual channel health after failures leave the 24-hour window without resuming a paused binding",
].map(title => `channel platform PostgreSQL 16 closure ${title}`);

export const channelPlatformPostgresGate = {
  name: "Channel platform PostgreSQL 16",
  packageRoot,
  files: [file],
  requiredCases: { [file]: requiredCases },
};

if (process.argv[1] && resolve(process.argv[1]) === entry) {
  try {
    process.exitCode = runPostgresTestGate(channelPlatformPostgresGate);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
