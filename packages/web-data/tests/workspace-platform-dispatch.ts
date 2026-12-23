import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { V2_SYSTEM_PROMPT } from "../../model-runtime/src/v2/prompt";
import { preparePlatformSystemRelease } from "../../model-runtime/src/v2/platform-system";

// Exercise the actual CLI in separate processes. The local endpoint simulates
// deployment-side isolation of a sender still using the bundled policy.
export async function rotateDuringFileWait(check: () => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "workspace-dispatch-"));
  const accepted: string[] = [];
  let rejected = 0;
  const old = randomUUID();
  let allowed = old;
  const endpoint = createServer(async (req, res) => {
    if (req.headers.authorization !== "Bearer " + allowed) {
      rejected++;
      req.resume();
      res.writeHead(403);
      res.end();
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    accepted.push(body);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const event = { id: "fixture", model: "fixture", object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }] };
    res.end("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n");
  });
  try {
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    const address = endpoint.address();
    assert(address && typeof address === "object");
    const cli = fileURLToPath(new URL("../../model-runtime/src/v2/cli.ts", import.meta.url));
    const send = async (key: string, useDirectory: boolean) => {
      const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", cli, "Check status"], {
        timeout: 30_000, env: {
          PATH: process.env.PATH, DELEGATE_V2_MODEL_BASE_URL: "http://127.0.0.1:" + address.port + "/v1",
          DELEGATE_V2_MODEL_API_KEY: key, DELEGATE_V2_MODEL_ID: "fixture",
          ...(useDirectory ? { DELEGATE_PLATFORM_SYSTEM_DIR: directory } : {}),
        },
      });
      const result = JSON.parse(stdout);
      assert.equal(result.status, "completed");
      assert.equal(result.platformSystemRevisions.length, 1);
      return result.platformSystemRevisions[0] as string;
    };
    await send(old, false);
    allowed = randomUUID();
    const revisions = new Set<string>();
    for (const [i, marker] of ["RULES_ALPHA", "RULES_BETA", "RULES_ALPHA"].entries()) {
      const file = preparePlatformSystemRelease(String(i + 1), marker + "\n" + V2_SYSTEM_PROMPT);
      writeFileSync(join(directory, "next"), file);
      renameSync(join(directory, "next"), join(directory, "SYSTEM.md"));
      const revision = await send(allowed, true);
      assert(file.startsWith("<!-- delegate-system-v1 " + (i + 1) + " " + revision + " -->"));
      revisions.add(revision);
      assert.deepEqual(accepted.at(-1)?.match(/RULES_ALPHA|RULES_BETA/g), [marker]);
      await check();
    }
    assert.equal(revisions.size, 3);
    await assert.rejects(send(old, false));
    assert(rejected > 0);
    const denied = rejected;
    writeFileSync(join(directory, "SYSTEM.md"), "invalid release");
    await assert.rejects(send(allowed, true));
    assert.equal(rejected, denied);
    assert.equal(accepted.length, 4);
    await check();
    console.info("Platform dispatch, rollback and retired sender isolation passed");
  } finally {
    endpoint.closeAllConnections();
    endpoint.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
