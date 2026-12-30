// Exercise both publication modes against the same isolated schema. No
// worker is running. Retrieval verification stops at durable enqueue.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { DELEGATE_OWNER_AUTH_SESSION_COOKIE, signDelegateAuthSession } from "../../packages/web-data/src/auth-session";
import { prisma } from "../../packages/web-data/src/prisma";
import { verifyRelease } from "./c018-release-http.mts";

const db = new URL(process.env.DATABASE_URL!);
assert.equal(db.hostname, "127.0.0.1");
assert.equal(db.pathname, "/delegate_post_test");
assert.equal(db.port, process.env.C018_DISPOSABLE_PORT);
assert.equal(process.env.DELEGATE_WORKBENCH_PUBLICATION, "true");
const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");

async function run(enabled: boolean, preview?: { model: string; verify: (input: {
  origin: string; secret: string;
}) => Promise<void> }) {
  const secret = randomBytes(32).toString("hex");
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = (probe.address() as { port: number }).port;
  probe.close();
  await once(probe, "close");
  const origin = "http://127.0.0.1:" + port;
  const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: "apps/web", detached: true, stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, DELEGATE_AUTH_SESSION_SECRET: secret, DELEGATE_ACCOUNT_SESSION_MODE: "legacy",
      DELEGATE_DASHBOARD_AUTH_MODE: "required", DELEGATE_AUTH_DEV_LOGIN: "false", NEXT_TELEMETRY_DISABLED: "1",
      NEXT_PUBLIC_DASHBOARD_URL: origin, DELEGATE_WORKBENCH_PUBLICATION: String(enabled),
      DELEGATE_V2_MODEL_BASE_URL: preview?.model ?? "http://127.0.0.1:1", DELEGATE_AGICTO_BASE_URL: "http://127.0.0.1:1",
      OWNER_PROFILE_INTERNAL_ENDPOINT: "", OWNER_PROFILE_INTERNAL_TOKEN: "", LOCAL_WORKBENCH_VERSION_SYNC: "0",
      OPENVIKING_ENABLED: "true", OPENVIKING_RESOURCE_SYNC_ENABLED: "true", OPENVIKING_MODEL_CREDENTIALS_CONFIGURED: "true",
      OPENVIKING_BASE_URL: "http://127.0.0.1:1", OPENVIKING_INTERNAL_BASE_URL: "http://127.0.0.1:1",
      OPENVIKING_API_KEY: "", OPENVIKING_ROOT_API_KEY: "", OPENVIKING_MODEL_API_KEY: "" },
  });
  const stop = () => {
    if (next.pid && next.exitCode === null && !next.signalCode) {
      try { process.kill(-next.pid, "SIGTERM"); } catch { /* already stopped */ }
    }
  };
  process.once("exit", stop);
  try {
    let ready = false;
    next.stdout.on("data", line => { if (/Ready/i.test(String(line))) ready = true; });
    for (let i = 0; !ready && i < 600 && next.exitCode === null; i++) await delay(100);
    assert.ok(ready, "Dashboard not ready");
    if (preview) return await preview.verify({ origin, secret });
    const { slug, ownerId } = await verifyRelease({ origin, secret, enabled });
    const issuedAt = Math.floor(Date.now() / 1000) - 1;
    const cookie = signDelegateAuthSession({ version: 1, provider: "logto", actor: "owner", ownerId,
      issuer: "https://synthetic.invalid", subject: ownerId, issuedAt, expiresAt: issuedAt + 600 }, secret);
    const browser = await chromium.launch({ headless: true, executablePath: process.env.HANDOFF_CHROMIUM_PATH });
    try {
      const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 1000 } });
      await context.route("**/*", (route: any) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      await context.addCookies([{ name: DELEGATE_OWNER_AUTH_SESSION_COOKIE, value: cookie, url: origin, httpOnly: true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      await page.goto(origin + "/dashboard?view=representatives&repSection=operations&lang=zh&rep=" + slug,
        { timeout: 60_000 });
      const button = (name: string) => page.getByRole("button", { name, exact: true });
      await button("预览完整发布").waitFor();
      assert.equal(await button("只发布公开知识").isEnabled(), enabled);
      if (!enabled) {
        assert.ok(await button("预览完整发布").isDisabled());
        await page.getByText(/仅可查看版本和修订记录/).first().waitFor();
      }
      const history = button("查看修订");
      assert.equal(await history.count(), 2);
      // Releases are displayed newest first. Inspect the inactive release.
      await history.nth(enabled ? 0 : 1).click();
      const area = page.locator(enabled ? '[aria-label="恢复预览"]' : '[aria-label="修订记录"]');
      const original = area.getByRole("button", { name: /发布时/ }).first();
      await original.waitFor();
      if (enabled) {
        await area.getByText(/另行确认知识同步/).first().waitFor();
        await original.click();
        await area.getByText(/另行确认知识同步/).first().waitFor();
        await button("确认恢复").click();
        await page.getByText(/已恢复 v2/).first().waitFor();
        const current = page.locator(".representative-version-list article.is-active").filter({ has: page.getByText("v2", { exact: true }) });
        await current.locator("summary").click();
        try { await current.getByText(/已发布版本 v2/).waitFor(); }
        catch (error) { console.log("Restored release card", await current.innerText()); throw error; }
        await button("同步当前版本").waitFor();
        const rep = await prisma.representative.findUniqueOrThrow({ where: { slug }, include: { activeVersion: true } });
        assert.equal(rep.activeVersion?.versionNumber, 2);
        assert.equal(await prisma.representativeContextSync.count({ where: { representativeId: rep.id,
          requestedVersionId: rep.activeVersionId } }), 0);
        await button("同步当前版本").click();
        await page.getByText(/完成后将开启自动检索/).waitFor();
        await button("取消").click();
        assert.equal(await prisma.representativeContextSync.count({ where: { representativeId: rep.id,
          requestedVersionId: rep.activeVersionId } }), 0);
        await button("同步当前版本").click();
        await button("确认同步").click();
        await current.getByText(/正在排队或同步/).waitFor();
        assert.equal(await prisma.representativeContextSync.count({ where: { representativeId: rep.id,
          requestedVersionId: rep.activeVersionId, requestedByOwnerId: ownerId, status: "queued",
          trigger: "owner_published_version" } }), 1);
        let billingRequests = 0;
        page.on("request", (request: { url(): string }) => {
          if (new URL(request.url()).pathname.endsWith("/billing-products")) billingRequests++;
        });
        await page.goto(origin + "/dashboard?view=representatives&repSection=setup&setupSection=publication&lang=zh&rep=" + slug,
          { timeout: 60_000 });
        const price = page.locator(".d-check-row").filter({ hasText: "价格与人工权益校验通过" });
        await price.waitFor();
        assert.equal(await price.locator("button").count(), 0);
        await button("发布新版本").click();
        await button("确认发布").click();
        await page.getByText("发布成功", { exact: true }).first().waitFor();
        const live = await prisma.representative.findUniqueOrThrow({ where: { slug }, include: { activeVersion: true } });
        assert.equal(live.activeVersion?.versionNumber, 3);
        assert.equal(billingRequests, 0);
        console.log("Configuration-only member published through the workbench without requesting billing products");
      } else {
        assert.ok(await original.isDisabled());
        assert.equal(await button("确认恢复").count(), 0);
      }
      console.log("Release history and retrieval consent verified, enabled =", enabled);
    } finally { await browser.close(); }
  } finally {
    stop();
    if (next.exitCode === null && !next.signalCode) await Promise.race([once(next, "exit"), delay(10_000, undefined, { ref: false })]);
    process.off("exit", stop);
  }
}

process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));
try {
  if (process.argv[2] === "--preview") {
    const { withPreviewModel } = await import("./c018-preview-http.mts");
    await withPreviewModel(preview => run(true, preview));
  } else {
    await run(false);
    await run(true);
  }
} finally { await prisma.$disconnect(); }
