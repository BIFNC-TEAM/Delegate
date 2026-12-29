// Run only on a migrated disposable database. No cloud, model or external sign-in.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { defaultKnowledgeSettings } from "../../packages/domain/src/representative-knowledge-settings";
import { DELEGATE_OWNER_AUTH_SESSION_COOKIE, DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE,
  signDelegateAuthSession } from "../../packages/web-data/src/auth-session";
import { createRepresentative, updateRepresentativeSetup } from "../../packages/web-data/src/representative-setup";
import { prisma } from "../../packages/web-data/src/prisma";
import { checksumKnowledgeSource } from "../../packages/web-data/src/knowledge-storage";
import { publishWorkbenchRelease } from "../../packages/web-data/tests/workbench-release-fixture";

async function main() {
  const db = new URL(process.env.DATABASE_URL || "");
  assert.equal(db.hostname, "127.0.0.1");
  assert.equal(db.pathname, "/c018_knowledge_checked_test");
  assert.equal(process.env.DELEGATE_WORKBENCH_PUBLICATION, "true");
  const secret = randomBytes(32).toString("hex");
  const bytes = Buffer.from("C018 synthetic original");
  const children: ChildProcess[] = [];
  let reads = 0;
  const store = createServer((req, res) => {
    if (req.method !== "GET" || !req.url?.startsWith("/c018/synthetic.pdf")) return res.writeHead(404).end();
    reads++;
    res.writeHead(200, { "Content-Length": bytes.length, "Content-Type": "application/pdf" });
    res.end(bytes);
  }).listen(0, "127.0.0.1");
  await once(store, "listening");
  const address = store.address();
  assert(address && typeof address !== "string");
  const storePort = address.port;
  const stop = () => {
    for (const child of children) {
      if (child.pid && child.exitCode === null && !child.signalCode) {
        try { process.kill(-child.pid, "SIGTERM"); } catch { /* already closed */ }
      }
    }
    store.close();
  };
  process.once("exit", stop);
  async function start(app: string) {
    const probe = createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const bound = probe.address();
    assert(bound && typeof bound !== "string");
    const origin = "http://127.0.0.1:" + bound.port;
    probe.close();
    await once(probe, "close");
    const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(bound.port)], {
      cwd: "apps/" + app, detached: true, stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, DELEGATE_ACCOUNT_SESSION_MODE: "legacy", DELEGATE_AUTH_SESSION_SECRET: secret,
        DELEGATE_DASHBOARD_AUTH_MODE: "required", DELEGATE_AUTH_DEV_LOGIN: "false", NEXT_TELEMETRY_DISABLED: "1",
        NEXT_PUBLIC_DASHBOARD_URL: origin, KNOWLEDGE_OBJECT_STORE_ENDPOINT: "http://127.0.0.1:" + storePort,
        KNOWLEDGE_OBJECT_STORE_REGION: "us-east-1", KNOWLEDGE_OBJECT_STORE_ACCESS_KEY: "synthetic",
        KNOWLEDGE_OBJECT_STORE_SECRET_KEY: randomUUID(), KNOWLEDGE_OBJECT_STORE_FORCE_PATH_STYLE: "true" },
    });
    children.push(child);
    let ready = false;
    child.stdout.on("data", line => { if (String(line).includes("Ready")) ready = true; });
    for (let i = 0; !ready && i < 500 && child.exitCode === null; i++) await delay(100);
    assert(ready, app + " did not start");
    return origin;
  }
  try {
    const owner = await prisma.owner.create({ data: { displayName: "Synthetic owner" } });
    const rep = await createRepresentative({ ownerName: owner.displayName, representativeName: "测试顾问",
      onboarding: { version: 1, requestId: randomUUID(), step: 3, name: "测试顾问", services: "测试产品",
        tone: 2, fields: ["产品"], customField: "", avatarUrl: "" } }, { ownerId: owner.id });
    const asset = await prisma.knowledgeAsset.create({ data: { ownerId: owner.id, kind: "TEXT", status: "READY",
      title: "Synthetic", originalFileName: "synthetic.pdf", sourceObjectBucket: "c018", sourceObjectKey: "synthetic.pdf",
      sourceObjectChecksum: checksumKnowledgeSource(bytes), checksum: checksumKnowledgeSource(bytes), extractedText: bytes.toString() } });
    const settings = defaultKnowledgeSettings([asset.id]);
    settings.channels = { publicMode: true, groupActivation: "always" };
    await updateRepresentativeSetup({ changedBy: owner.id, operationId: randomUUID(), representativeSlug: rep.slug,
      input: { ...rep, knowledgeSettings: settings }, syncOpenViking: false });
    const version = await publishWorkbenchRelease({ representativeSlug: rep.slug, ownerId: owner.id, publishedBy: owner.id });
    await prisma.knowledgeAsset.update({ where: { id: asset.id }, data: { status: "READY" } });
    const subject = randomUUID(), issuer = "https://c018.invalid";
    const visitor = await prisma.audienceIdentity.create({ data: { audienceKey: "web:" + subject, status: "REGISTERED" } });
    const link = await prisma.identityLink.create({ data: { audienceIdentityId: visitor.id, provider: "LOGTO", issuer,
      providerSubject: subject, verifiedAt: new Date(), assuranceLevel: "PLATFORM_VERIFIED" } });
    const now = Math.floor(Date.now() / 1000);
    const session = { version: 1, provider: "logto", issuedAt: now - 5, expiresAt: now + 1200 } as const;
    const login = DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE + "=" + signDelegateAuthSession({ ...session,
      actor: "audience", issuer, subject, audienceIdentityId: visitor.id, audienceId: subject }, secret);
    const ownerLogin = DELEGATE_OWNER_AUTH_SESSION_COOKIE + "=" + signDelegateAuthSession({ ...session,
      actor: "owner", subject: owner.id, ownerId: owner.id }, secret);
    const web = await start("web");
    const api = web + "/api/dashboard/representatives/" + rep.slug;
    const fetchTimed = async (url: string, init: RequestInit) => {
      const start = Date.now();
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
      console.log(init.method || "GET", url === api + "/originals" ? "permission" :
        url.includes("/versions?") ? "preview" : "original", response.status, Date.now() - start, "ms");
      return response;
    };
    const checkPreview = async (allowed: boolean) => {
      const access = await fetchTimed(api + "/versions?preview=1", { headers: { Cookie: ownerLogin } });
      assert.equal(access.status, 200);
      const preview = await access.json();
      assert.equal(preview.publishedPreview.originals[0].allowed, allowed);
      assert(!JSON.stringify(preview).includes("sourceObjectKey"));
    };
    const post = async (allow: boolean) => {
      const request = async (fields: object) => {
        const response = await fetchTimed(api + "/originals", { method: "POST", headers: {
          Origin: web, Cookie: ownerLogin, "Content-Type": "application/json" },
          body: JSON.stringify({ assetId: asset.id, allow, ...fields }) });
        assert.equal(response.status, 200, "Owner action " + response.status);
        return response.json();
      };
      const { review } = await request({ action: "preview", expectedVersionNumber: version.versionNumber });
      assert.equal(review.allow, allow);
      const result = await request({ action: "confirm", previewId: review.previewId, operationId: randomUUID() });
      assert.equal(result.allowed, allow);
      await checkPreview(allow);
    };
    await checkPreview(false);
    const reps = await start("reps");
    const url = reps + "/reps/" + rep.slug + "/knowledge/" + asset.id + "/download?versionId=" + version.id;
    const download = async (cookie: string, expected: number) => {
      const response = await fetchTimed(url, { headers: { Cookie: cookie }, redirect: "manual" });
      assert.equal(response.status, expected);
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      const payload = Buffer.from(await response.arrayBuffer());
      if (expected === 200) assert.deepEqual(payload, bytes);
      else assert(!payload.includes(bytes));
    };
    await download(login, 403);
    await post(true);
    await download("", 401);
    await download(login, 200);
    await post(false);
    await download(login, 403);
    await prisma.identityLink.update({ where: { id: link.id }, data: { revokedAt: new Date() } });
    await download(login, 401);
    assert.equal(reads, 1);
    assert.equal(await prisma.representativeVersion.count({ where: { representativeId: rep.id } }), 1);
    console.log("C018 HTTP passed");
  } finally {
    stop();
    await prisma.$disconnect();
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
