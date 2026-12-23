import { readFileSync, writeFileSync } from "node:fs";
import { preparePlatformSystemRelease } from "../src/v2/platform-system";
import { V2_SYSTEM_PROMPT } from "../src/v2/prompt";

const [activation, destination, source, ...extra] = process.argv.slice(2);
if (!activation || !destination || extra.length) {
  throw new Error("Usage: prepare-platform-system.ts <activation> <staged-file> [plain-markdown]");
}
try {
  const content = source ? new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(source)) : V2_SYSTEM_PROMPT;
  const file = preparePlatformSystemRelease(activation, content);
  // Only a separate deployment step may atomically switch the mounted release.
  writeFileSync(destination, file, { flag: "wx", mode: 0o640 });
} catch {
  console.error("Cannot stage SYSTEM.md. Check the activation, protocol, input and unused destination.");
  process.exitCode = 1;
}
