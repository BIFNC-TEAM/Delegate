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
  const mode = process.argv[2] ?? "required";
  assert(mode === "optional" || mode === "required");
  const subject = randomUUID();
  const issuer = "https://workspace.invalid";
  const origin = "http://127.0.0.1:" + port;
  const secret = randomBytes(32).toString("hex");
  const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--turbopack",
    "--hostname", "127.0.0.1", "--port", port], {
    cwd: "apps/web", detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, DELEGATE_ACCOUNT_SESSION_MODE: "legacy", DELEGATE_AUTH_SESSION_SECRET: secret,
      DELEGATE_DASHBOARD_AUTH_MODE: mode, NEXT_TELEMETRY_DISABLED: "1",
      NEXT_PUBLIC_DASHBOARD_URL: origin, LOGTO_ENDPOINT: "", DELEGATE_AUTH_DEV_LOGIN: "true",
      DELEGATE_AUTH_DEV_ISSUER: issuer, DELEGATE_AUTH_DEV_OWNER_SUBJECT: subject },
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
    const directory = origin + "/api/dashboard/representatives";
    const url = directory + "/" + slug + "/workspace";
    async function call(label: string, session: string, input?: unknown, query = "") {
      const start = Date.now();
      const response = await fetch(url + query, { method: input ? "POST" : "GET",
        headers: { "Content-Type": "application/json", ...(session ? { Cookie: session } : {}) },
        ...(input ? { body: JSON.stringify(input) } : {}), signal: AbortSignal.timeout(90000) });
      console.info(label, response.status, Date.now() - start, "ms");
      if (response.ok) assert.match(response.headers.get("Cache-Control") ?? "", /no-store/);
      return { status: response.status, body: await response.json() };
    }
    await prisma.ownerIdentityLink.create({ data: {
      ownerId: b.id, provider: "LOGTO", issuer, providerSubject: subject,
    } });
    const counts = () => Promise.all([prisma.owner.count(), prisma.representative.count(),
      prisma.representativeSkillPack.count(), prisma.wallet.count(), prisma.knowledgePack.count()]);
    const initial = await counts();
    const create = async (label: string, session: string) => {
      const start = Date.now();
      const response = await fetch(directory, { method: "POST", redirect: "manual",
        headers: { "Content-Type": "application/json", ...(session ? { Cookie: session } : {}) },
        body: JSON.stringify({ ownerId: a.id, ownerName: a.displayName, representativeName: "New support" }),
        signal: AbortSignal.timeout(90000) });
      console.info(mode, label, response.status, Date.now() - start, "ms");
      return response;
    };
    assert.equal((await create("no session", "")).status, 401);
    assert.equal((await create("expired", cookie(a.id, now - 1))).status, 401);
    assert.equal((await create("missing Owner", cookie(randomUUID()))).status, 401);
    assert.deepEqual(await counts(), initial);

    const login = await fetch(origin + "/auth/login?actor=owner", { redirect: "manual" });
    const session = login.headers.getSetCookie().find(value =>
      value.startsWith(DELEGATE_OWNER_AUTH_SESSION_COOKIE + "="))?.split(";")[0];
    assert(session, "Development login did not sign an Owner session");
    const response = await create("development login", session);
    assert.equal(response.status, 201);
    const created = await response.json();
    const stored = await prisma.representative.findUniqueOrThrow({ where: { id: created.id },
      include: { skillPackLinks: { include: { workspaceInstall: true } } } });
    assert.equal(stored.ownerId, b.id);
    assert.equal(created.ownerName, b.displayName);
    const enabled = stored.skillPackLinks.filter(link => link.enabled);
    assert(enabled.length > 0 && enabled.every(link => link.workspaceInstall?.ownerId === b.id));
    console.info(mode, "created", created.id, "enabled", enabled.length);
    if (mode === "optional") {
      const org = await prisma.organization.create({ data: { displayName: "Test", slug: randomUUID() } });
      await prisma.owner.update({ where: { id: b.id }, data: { organizationId: org.id } });
      const member = await prisma.organizationMember.create({
        data: { displayName: "Test", ownerId: b.id, organizationId: org.id, canManagePolicies: false },
      });
      const before = await counts();
      assert.equal((await create("no policy permission", session)).status, 403);
      assert.deepEqual(await counts(), before);
      const where = { id: member.id };
      await prisma.organizationMember.update({ where, data: { canManagePolicies: true } });
      const allowed = await create("granted", session);
      assert.equal(allowed.status, 201);
      const created = await allowed.json();
      console.info({ organizationId: org.id, memberId: member.id, allowedRepresentativeId: created.id });
      const after = await counts();
      assert.equal(after[1], before[1]! + 1);
      await prisma.organizationMember.update({ where, data: { canManagePolicies: false } });
      assert.equal((await create("revoked", session)).status, 403);
      assert.deepEqual(await counts(), after);
      return;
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
