// Run with c018-creation.sh on a disposable PostgreSQL database only.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { toneModelReply, verifyTone } from "./c018-tone-http.mts";
import { prisma } from "../../packages/web-data/src/prisma";
import { DELEGATE_OWNER_AUTH_SESSION_COOKIE, LEGACY_DELEGATE_AUTH_SESSION_COOKIE, signDelegateAuthSession } from "../../packages/web-data/src/auth-session";
import { textInstallFixture } from "../../packages/web-data/tests/workspace-skill-fixture";
import { setDefaultSkill, readSkillSetup } from "../../packages/web-data/src/workspace/skill-defaults";

const database = new URL(process.env.DATABASE_URL!);
assert.equal(database.hostname, "127.0.0.1");
assert.equal(database.pathname, "/delegate_post_test");
assert.equal(process.env.C018_DISPOSABLE_PORT, database.port);
const secret = randomBytes(32).toString("hex");
const sharp = createRequire(new URL("../../packages/web-data/package.json", import.meta.url))("sharp");
const png = await sharp({ create: { width: 320, height: 160, channels: 3, background: "#057885" } }).png().toBuffer();

// Only implement the S3 HTTP operations used by the local portrait and upload adapters.
// Refuse to start if this allowlisted port belongs to another service.
const objects = new Map<string, Buffer>();
const storage = createServer(async (req, res) => {
  const path = new URL(req.url!, "http://127.0.0.1").pathname;
  const ownerKey = /^\/c018\/knowledge\/([a-z0-9_-]+)\//i.exec(path)?.[1];
  if (!ownerKey && !/^\/c018\/(avatars|local-account-portraits)\//.test(path)) return res.writeHead(403).end();
  if (req.method === "PUT" && (ownerKey ? req.headers["x-amz-meta-delegate-owner"] === ownerKey
    : req.headers["x-amz-acl"] === "private")) {
    const chunks = [];
    for await (const data of req) chunks.push(data);
    const bytes = Buffer.concat(chunks);
    if (ownerKey && req.headers["x-amz-meta-delegate-sha256"] !== createHash("sha256").update(bytes).digest("hex"))
      return res.writeHead(400).end();
    objects.set(path, bytes);
    return res.writeHead(200).end();
  }
  if (req.method === "DELETE") {
    objects.delete(path);
    return res.writeHead(204).end();
  }
  const data = objects.get(path);
  if (!data) return res.writeHead(404, { "content-type": "application/xml" })
    .end("<Error><Code>NoSuchKey</Code></Error>");
  res.writeHead(200, { "content-type": "image/jpeg", "content-length": data.length }).end(data);
}).listen(9000, "127.0.0.1");
await once(storage, "listening");
const prompts: string[] = [];
const provider = createServer(async (req, res) => {
  if (req.url !== "/v1/chat/completions") return res.writeHead(404).end();
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) body += chunk;
  prompts.push(body);
  const frames = [{ delta: { role: "assistant", content: toneModelReply() }, finish_reason: null },
    { delta: {}, finish_reason: "stop" }].map(choice => "data: " + JSON.stringify({
      id: "c018", object: "chat.completion.chunk", created: 1, model: "c018-stub", choices: [{ index: 0, ...choice }],
    }) + "\n\n");
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.end(frames.join("") + "data: [DONE]\n\n");
}).listen(0, "127.0.0.1");
await once(provider, "listening");
const base = "http://127.0.0.1:" + (provider.address() as { port: number }).port + "/v1";
const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const port = (probe.address() as { port: number }).port;
probe.close();
await once(probe, "close");
const origin = "http://127.0.0.1:" + port;
const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(port)], {
  cwd: "apps/web", detached: true, stdio: ["ignore", "pipe", "ignore"],
  env: { ...process.env, DELEGATE_AUTH_SESSION_SECRET: secret, DELEGATE_ACCOUNT_SESSION_MODE: "legacy",
    // Connected development must authenticate even with the old optional setting.
    DELEGATE_DASHBOARD_AUTH_MODE: "optional", DELEGATE_AUTH_DEV_LOGIN: "false", NEXT_TELEMETRY_DISABLED: "1",
    NEXT_PUBLIC_DASHBOARD_URL: origin, KNOWLEDGE_OBJECT_STORE_ENDPOINT: "http://127.0.0.1:9000",
    KNOWLEDGE_OBJECT_STORE_BUCKET: "c018", KNOWLEDGE_OBJECT_STORE_ACCESS_KEY: "test",
    KNOWLEDGE_OBJECT_STORE_SECRET_KEY: secret, KNOWLEDGE_OBJECT_STORE_REGION: "us-east-1",
    DELEGATE_MODEL_PROVIDER: "agicto", DELEGATE_MODEL_FALLBACK_PROVIDER: "",
    DELEGATE_V2_MODEL_BASE_URL: base, DELEGATE_V2_MODEL_ID: "c018-stub", DELEGATE_V2_MODEL_API_KEY: "test",
    DELEGATE_AGICTO_BASE_URL: base, DELEGATE_AGICTO_MODEL: "c018-stub", DELEGATE_AGICTO_API_KEY: "test",
    OWNER_PROFILE_INTERNAL_ENDPOINT: "", OWNER_PROFILE_INTERNAL_TOKEN: "", OPENVIKING_ENABLED: "false" },
});
const stop = () => {
  storage.close();
  provider.close();
  if (next.pid && next.exitCode === null && !next.signalCode) {
    try { process.kill(-next.pid, "SIGTERM"); } catch { /* already exited */ }
  }
};
process.once("exit", stop);
// Next is a separate process group. Explicit termination still needs to
// reach the exit hook when the harness is interrupted from the terminal.
process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));

try {
  const ready = Promise.withResolvers<void>();
  next.stdout.on("data", chunk => { if (/Ready in|ready in/i.test(chunk.toString())) ready.resolve(); });
  next.once("exit", () => ready.reject(new Error("Dashboard exited")));
  await Promise.race([ready.promise, delay(60_000, undefined, { ref: false }).then(() => { throw Error("Dashboard not ready"); })]);
  const owner = await prisma.owner.create({ data: { displayName: "初始昵称" } });
  const other = await prisma.owner.create({ data: { displayName: "其他账号" } });
  for (const name of ["polish", "rewrite"]) {
    const { install } = await textInstallFixture(name);
    const { id: installId } = await install(owner.id);
    await setDefaultSkill(owner.id, { installId, enabled: true, expectedRevision: 0, operationId: randomUUID() });
    if (name === "rewrite") await prisma.workspaceSkillInstall.update({ where: { id: installId }, data: { status: "ARCHIVED" } });
  }
  const now = Math.floor(Date.now() / 1000);
  const session = (ownerId: string) => signDelegateAuthSession({ version: 1, provider: "logto", actor: "owner",
    issuer: "https://synthetic.invalid", subject: ownerId, ownerId, issuedAt: now - 1, expiresAt: now + 600 }, secret);
  const api = async (path: string, status = 200, user = owner.id, method = "GET", body?: BodyInit) => {
    const response = await fetch(origin + "/api/dashboard/" + path, { method, ...(body !== undefined ? { body } : {}), redirect: "manual",
      headers: { origin, cookie: user ? DELEGATE_OWNER_AUTH_SESSION_COOKIE + "=" + session(user) : "",
        ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}) } });
    assert.equal(response.status, status, method + " " + path + " got " + response.status);
    return response.json();
  };
  const profile = "account-profile?workbench=1";
  assert.deepEqual(await api(profile), { local: true, avatar: null });
  const upload = new FormData();
  upload.set("avatar", new Blob([png], { type: "image/png" }), "profile.png");
  const { avatar } = await api(profile, 200, owner.id, "POST", upload);
  assert.match(avatar, /^data:image\/jpeg;base64,/);
  assert.equal((await api(profile, 200, other.id)).avatar, null);
  assert.equal((await api(profile)).avatar, avatar);
  const { url: foreignAvatar } = await api("representatives/avatar", 200, other.id, "POST", png);
  assert.equal(new URL(foreignAvatar).origin, origin);
  assert.equal(objects.size, 2);
  await api("representatives", 401, "", "POST", "{}");
  console.log("Account portrait and representative upload use separate private object keys");

  const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, executablePath: process.env.HANDOFF_CHROMIUM_PATH });
  try {
    const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 1000 } });
    await context.route("**/*", (route: any) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await context.addCookies([{ name: DELEGATE_OWNER_AUTH_SESSION_COOKIE, value: session(owner.id), url: origin, httpOnly: true }]);
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const btn = (name: string) => page.getByRole("button", { name, exact: true });
    const start = origin + "/dashboard?lang=zh&view=representatives";
    const create = origin + "/api/dashboard/representatives";
    const firstReceipt = Promise.withResolvers<void>();
    const submissions: any[] = [];
    const receipts: any[] = [];
    await page.route(create, async (route: any) => {
      if (route.request().method() !== "POST") return route.fallback();
      submissions.push(route.request().postDataJSON());
      const response = await route.fetch({ timeout: 40_000, maxRedirects: 0 }).catch(() => null);
      if (!response) {
        firstReceipt.reject(new Error("Could not forward the create request to the Dashboard"));
        return;
      }
      receipts.push({ status: response.status(), result: await response.json() });
      if (submissions.length === 1) {
        await route.abort("connectionreset");
        firstReceipt.resolve();
        return;
      }
      await route.fulfill({ response });
    });
    await page.goto(start, { timeout: 60_000 });
    await btn("修改账号资料").click();
    await page.getByLabel("昵称", { exact: true }).fill("新昵称");
    await btn("保存资料").click();
    await page.locator(".d-account-name strong", { hasText: "新昵称" }).waitFor();
    await btn("创建对外代理").click();
    await page.locator(".d-choice").first().click();
    await btn("下一步 →").click();
    const field = page.locator('form input:not([type="file"]):visible').first();
    assert.equal(await field.inputValue(), "新昵称的对外代理");
    await field.fill("产品顾问");
    await btn("上一步").click();
    await btn("返回列表").click();
    await btn("继续创建").click();
    await btn("下一步 →").click();
    assert.equal(await field.inputValue(), "产品顾问");
    const uploaded = page.waitForResponse((r: { url(): string }) => r.url() === create + "/avatar");
    await page.locator('input[type="file"]').first().setInputFiles({ name: "avatar.png", mimeType: "image/png", buffer: png });
    const avatarResponse = await uploaded;
    assert.equal(avatarResponse.status(), 200);
    const { url } = await avatarResponse.json();
    await btn("下一步 →").click();
    await page.locator("textarea").first().fill("介绍产品与培训服务");
    await btn("下一步 →").click();
    const submit = btn("生成基本信息 →");
    await submit.click();
    await Promise.race([firstReceipt.promise, delay(45_000, undefined, { ref: false }).then(() => { throw Error("Missing create request"); })]);
    assert.equal(receipts[0]?.status, 201);
    await page.locator("form .d-error").first().waitFor();
    await submit.click();
    await page.waitForURL(/repSection=setup/, { timeout: 45_000 });
    assert.deepEqual(submissions[0], submissions[1]);
    assert.equal(receipts[1].status, 201);
    assert.equal(receipts[0].result.id, receipts[1].result.id);
    const [rep] = await prisma.representative.findMany({ where: { ownerId: owner.id } });
    assert.equal(await prisma.representative.count({ where: { ownerId: owner.id } }), 1);
    assert.ok(rep);
    assert.equal(rep.id, receipts[1].result.id);
    assert.match(rep.slug, /^\d+$/);
    assert.equal(rep.activeVersionId, null);
    assert.equal(rep.avatarUrl, url);
    assert.equal(new URL(url).origin, origin);
    const picture = await fetch(url);
    assert.equal(picture.status, 200);
    const bytes = Buffer.from(await picture.arrayBuffer());
    assert.equal((await sharp(bytes).metadata()).format, "jpeg");
    assert.equal(objects.size, 3);
    await api(profile, 200, owner.id, "PATCH", JSON.stringify({ avatar: null }));
    assert.equal(objects.size, 2);
    assert.deepEqual(Buffer.from(await (await fetch(url)).arrayBuffer()), bytes);
    const body = submissions[0];
    assert.equal(body.ownerName, "新昵称");
    assert.equal(body.onboarding.avatarUrl, url);
    const post = (status: number, payload: any, user = owner.id) =>
      api("representatives", status, user, "POST", JSON.stringify(payload));
    await post(409, { ...body, onboarding: { ...body.onboarding, tone: 3 - body.onboarding.tone } });
    const freshId = randomUUID();
    await post(400, { ...body, onboarding: { ...body.onboarding, requestId: freshId, avatarUrl: foreignAvatar }, operationId: freshId });
    const draft = "representatives/" + rep.slug + "/setup";
    const anonymous = await fetch(start, { redirect: "manual" });
    assert.equal(anonymous.status, 307);
    const login = new URL(anonymous.headers.get("location")!, origin);
    assert.equal(login.pathname, "/auth/login");
    assert.equal(login.searchParams.get("returnTo"), new URL(start).pathname + new URL(start).search);
    await api(draft, 401, "");
    await api(draft, 401, "", "PATCH", "{}");
    await api(draft, 403, other.id);
    await api(draft, 200, owner.id);
    // Invalid cookies get past the proxy and must be denied by the route.
    const expired = signDelegateAuthSession({ version: 1, actor: "owner", provider: "logto",
      subject: owner.id, ownerId: owner.id, issuedAt: now - 60, expiresAt: now - 1 }, secret);
    for (const value of ["invalid", expired]) {
      const denied = await fetch(create + "/" + rep.slug + "/setup", {
        headers: { cookie: LEGACY_DELEGATE_AUTH_SESSION_COOKIE + "=" + value }, redirect: "manual",
      });
      assert.equal(denied.status, 401);
    }
    // This route deliberately bypasses Next Proxy for multipart streaming.
    for (const method of ["GET", "POST"]) {
      const denied = await fetch(origin + "/api/dashboard/knowledge-assets", {
        method, headers: { "x-delegate-representative": rep.slug }, redirect: "manual",
      });
      assert.equal(denied.status, 401);
    }
    console.log("Connected optional mode requires Owner login for pages, draft access and upload routes");
    assert.equal(await prisma.representative.count({ where: { ownerId: owner.id } }), 1);
    const skills = await readSkillSetup({ ownerId: owner.id, slug: rep.slug });
    assert.equal(skills.skipped.length, 1);
    console.log("Lost create receipt, replay, operation conflict, private draft and JPEG verified");
    const setup = page.url();
    console.log("Checking pre-publication settings and links");
    await btn("高级设置").click();
    await page.getByText("创建时跳过了以下默认技能", { exact: false }).first().waitFor();
    const skillPanel = page.locator("details", { has: page.getByText("高级配置 · 技能与补充", { exact: true }) }).last();
    if (!await skillPanel.evaluate((node: HTMLDetailsElement) => node.open)) await skillPanel.locator("summary").first().click();
    await skillPanel.getByText("Polish", { exact: false }).first().waitFor();
    assert.ok(await skillPanel.locator("input[type=checkbox]:checked").count() >= 3);
    const inbox = start.replace("view=representatives", "view=inbox") + "&rep=" + rep.slug;
    for (const base of [setup, inbox]) {
      for (const view of ["knowledge", "skills", "wallet"]) {
        await page.goto(base, { timeout: 45_000 });
        const side = page.locator(".d-sidebar");
        const link = side.locator('a[href*="view=' + view + '"]');
        await link.click();
        await page.waitForURL(new RegExp("view=" + view));
        const current = new URL(page.url()).searchParams;
        assert.equal(current.get("rep"), rep.slug);
        assert.equal(current.get("lang"), "zh");
        const back = page.locator('.dashboard-v2-sidebar a[href*="view=representatives"][href*="repSection=setup"]:visible').first();
        await back.click();
        await page.waitForURL(/repSection=setup/);
        assert.equal(new URL(page.url()).searchParams.get("rep"), rep.slug);
      }
    }
    const secondId = randomUUID();
    await post(201, { ...body, operationId: secondId,
      onboarding: { ...body.onboarding, requestId: secondId, avatarUrl: foreignAvatar } }, other.id);
    await api("representatives/" + rep.slug + "/setup", 403, other.id);
    const foreignPage = await fetch(origin + "/dashboard?view=representatives&rep=" + rep.slug + "&repSection=setup", {
      headers: { cookie: DELEGATE_OWNER_AUTH_SESSION_COOKIE + "=" + session(other.id) },
    });
    assert.equal(foreignPage.status, 404, "An explicit inaccessible slug must not select another representative");
    console.log("Both workbench entries open knowledge, skills and wallet and return to the original representative");
    await verifyTone(page, setup, owner.id, rep.slug, prompts);
    await (await import("./c018-upload-http.mts")).verifyUploads({ page, origin, ownerId: owner.id, slug: rep.slug });
  } finally { await browser.close(); }
} finally {
  stop();
  await prisma.$disconnect();
}
