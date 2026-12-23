import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { DELEGATE_OWNER_AUTH_SESSION_COOKIE, signDelegateAuthSession } from "../../packages/web-data/src/auth-session";
import { prisma } from "../../packages/web-data/src/prisma";

async function main() {
  const db = new URL(process.env.DATABASE_URL || "");
  assert.equal(db.hostname, "127.0.0.1");
  assert.equal(db.pathname, "/workspace_test");
  assert.equal(process.env.DELEGATE_WORKSPACE_PG_TEST, "1");
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert(address && typeof address !== "string");
  const port = String(address.port);
  probe.close();
  await once(probe, "close");
  const secret = randomBytes(32).toString("hex");
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--turbopack",
    "--hostname", "127.0.0.1", "--port", port], {
    cwd: "apps/web", detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, DELEGATE_ACCOUNT_SESSION_MODE: "legacy", DELEGATE_AUTH_SESSION_SECRET: secret,
      DELEGATE_DASHBOARD_AUTH_MODE: "required", NEXT_TELEMETRY_DISABLED: "1" },
  });
  let ready = false;
  server.stdout.on("data", chunk => { if (String(chunk).includes("Ready")) ready = true; });
  server.stderr.on("data", () => {}); // Never persist dev server diagnostics containing request data.
  const stop = () => {
    if (server.pid && server.exitCode === null && !server.signalCode) {
      try { process.kill(-server.pid, "SIGTERM"); } catch { /* already stopped */ }
    }
  };
  process.once("exit", stop);
  try {
    const [a, b] = await Promise.all(["a", "b"].map(displayName => prisma.owner.create({ data: { displayName } })));
    assert(a && b);
    const slug = "http-" + randomUUID();
    const rep = await prisma.representative.create({ data: {
      ownerId: a.id, slug, lifecycleState: "CONFIGURING", displayName: "Support", roleSummary: "Help",
      tone: "friendly", languages: ["en"], handoffPrompt: "Help", freeScope: [], paywalledIntents: [],
      allowedSkills: [], actionGate: {},
    } });
    console.info({ ownerIds: [a.id, b.id], representativeId: rep.id });
    const now = Math.floor(Date.now() / 1000);
    function cookie(ownerId: string, expiresAt = now + 600) {
      return DELEGATE_OWNER_AUTH_SESSION_COOKIE + "=" + signDelegateAuthSession({
        version: 1, provider: "logto", actor: "owner", subject: ownerId, ownerId, issuedAt: now - 60, expiresAt,
      }, secret);
    }
    for (let i = 0; i < 300 && !ready && server.exitCode === null; i++) await delay(100);
    assert.equal(server.exitCode, null, "Dashboard did not start");
    const url = "http://127.0.0.1:" + port + "/api/dashboard/representatives/" + slug + "/workspace";
    async function call(label: string, session: string, input?: unknown, query = "") {
      const start = Date.now();
      const response = await fetch(url + query, { method: input ? "POST" : "GET",
        headers: { "Content-Type": "application/json", ...(session ? { Cookie: session } : {}) },
        ...(input ? { body: JSON.stringify(input) } : {}), signal: AbortSignal.timeout(90000) });
      console.info(label, response.status, Date.now() - start, "ms");
      if (response.ok) assert.match(response.headers.get("Cache-Control") ?? "", /no-store/);
      return { status: response.status, body: await response.json() };
    }
    assert.equal((await call("anonymous", "")).status, 401);
    assert.equal((await call("expired", cookie(a.id, now - 1))).status, 401);
    assert.equal((await call("other owner", cookie(b.id))).status, 403);
    const get = await call("initial", cookie(a.id));
    assert.equal(get.status, 200);
    const save = { action: "save", scope: "representative", text: "[开]\n# Help\nShort",
      selection: get.body.selection, expectedRevision: get.body.representative.revisionId, operationId: randomUUID() };
    assert.equal((await call("spoofed", cookie(a.id), { ...save, ownerId: b.id })).status, 400);
    const operations = [save, { ...save, operationId: randomUUID(), text: "[开]\n# Help\nExtended" }];
    const responses = await Promise.all(operations.map((op, index) => call("concurrent " + index, cookie(a.id), op)));
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    const winner = responses.findIndex(r => r.status === 200);
    const replay = await call("replay", cookie(a.id), operations[winner]);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.revisionId, responses[winner]!.body.revisionId);
    assert.equal((await call("other owner replay", cookie(b.id), operations[winner])).status, 403);
    const result = await call("current", cookie(a.id));
    assert.equal(result.body.representative.text, operations[winner]!.text);
    const query = "?history=representative";
    assert.equal((await call("other owner history", cookie(b.id), undefined, query)).status, 403);
    const page = await call("draft history", cookie(a.id), undefined, query);
    assert.equal(page.status, 200);
    assert.equal(page.body.items.length, 1);
    assert.equal(page.body.items[0].revisionId, replay.body.revisionId);
    assert.equal(await prisma.workspaceRevision.count({ where: { ownerId: a.id } }), 1);
    assert.equal(await prisma.workspaceSnapshot.count({ where: { ownerId: a.id } }), 0);
  } finally {
    stop();
    await prisma.$disconnect();
  }
}
main().catch(error => {
  console.error(error instanceof assert.AssertionError ? error.message : "Workspace HTTP verification failed");
  process.exitCode = 1;
});
