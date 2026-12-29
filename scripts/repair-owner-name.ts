import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { applyOwnerNameRepair, previewOwnerNameRepair } from "../packages/web-data/src/owner-name-repair";
import { prisma } from "../packages/web-data/src/prisma";

export function ownerNameRepairDatabaseTarget(databaseUrl: string | undefined): string {
  if (!databaseUrl?.trim()) throw new Error("DATABASE_URL is required.");
  const url = new URL(databaseUrl);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("DATABASE_URL must identify a PostgreSQL database.");
  }
  // Bind the preview to a database/schema without persisting its credentials.
  const target = [url.hostname, url.port || "5432", url.pathname, url.searchParams.get("schema") || "public"];
  return createHash("sha256").update(JSON.stringify(target)).digest("hex");
}

export function parseOwnerNameRepairArgs(args: string[]) {
  const [mode, input, output] = args;
  if (
    !input
    || (mode !== "preview" && mode !== "apply")
    || (mode === "preview" ? args.length !== 3 || !output : args.length !== 2)
  ) {
    throw new Error("Usage: repair-owner-name.ts preview <target.json> <plan.json> | apply <plan.json>");
  }
  return { mode, input, output };
}

// On Windows, Node's mode only controls read-only status. Create the file
// with a protected DACL before writing any account data, even in a shared
// directory. Neither the destination nor the plan becomes shell source.
async function writePrivatePlan(output: string, contents: string) {
  if (process.platform !== "win32") {
    await writeFile(output, contents, { flag: "wx", mode: 0o600 });
    return;
  }
  const windows = process.env.SystemRoot;
  if (!windows) throw new Error("owner_name_repair_windows_unavailable");
  const script = String.raw`
    $ErrorActionPreference = "Stop"
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = [Security.AccessControl.FileSecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, "FullControl", "Allow"))
    $stream = [IO.FileStream]::new($env:PLAN_DESTINATION, [IO.FileMode]::CreateNew,
      [Security.AccessControl.FileSystemRights]::FullControl, [IO.FileShare]::None,
      4096, [IO.FileOptions]::None, $acl)
    try {
      $actual = $stream.GetAccessControl()
      $entries = $actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
      if (!$actual.AreAccessRulesProtected -or $entries.Count -ne 1 -or
          $entries[0].IdentityReference.Value -ne $user.Value) { throw "Invalid plan permissions" }
      [Console]::OpenStandardInput().CopyTo($stream)
    } finally { $stream.Dispose() }
  `;
  await new Promise<void>((done, fail) => {
    const child = spawn(join(windows, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true, stdio: ["pipe", "ignore", "ignore"], timeout: 20_000,
        env: { SystemRoot: windows, PLAN_DESTINATION: resolve(output) },
      });
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.on("close", code => code === 0 ? done() : fail(new Error("owner_name_repair_private_write_failed")));
    child.stdin.end(contents, "utf8");
  });
}

async function main() {
  const args = parseOwnerNameRepairArgs(process.argv.slice(2));
  const databaseTarget = ownerNameRepairDatabaseTarget(process.env.DATABASE_URL);
  const input: unknown = JSON.parse(await readFile(args.input, "utf8"));
  if (args.mode === "preview") {
    const plan = await previewOwnerNameRepair(input, databaseTarget);
    await writePrivatePlan(args.output!, `${JSON.stringify(plan, null, 2)}\n`);
    process.stdout.write("Read-only repair preview saved. Existing account nickname will be preserved.\n");
  } else {
    const result = await applyOwnerNameRepair(input, databaseTarget);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    // Report failure without printing database credentials, names or raw SQL.
    const message = error instanceof Error && error.message.startsWith("owner_name_repair_")
      ? error.message : "Owner name repair failed; check arguments, plan and database connectivity.";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }).finally(() => prisma.$disconnect());
}
