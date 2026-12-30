// Same local Playwright and Chromium overrides as public-handoff.browser.mjs.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
const { build } = createRequire(new URL("../../auth-experience/package.json", import.meta.url))("esbuild");

async function operations(t, syncStatus = "disabled") {
  const snapshot = {
    representative: { id: "onboarding-123", slug: "1234567", displayName: "售后", lifecycleState: "published", activeVersion: 2, timeZone: "UTC" },
    readiness: [{ id: "identity", label: "身份", complete: true }, { id: "channel", label: "渠道", complete: false }],
    channels: [], metrics: {}, publicationRestriction: null, canAuthorizeKnowledgeSync: true,
    publicIndex: syncStatus === "running" ? undefined : { status: "ready", expected: 1, projected: 1, missing: [] },
    versions: [{ id: "v2", versionNumber: 2, active: true, publishedAt: "2026-12-28T00:00:00Z", syncStatus }],
  };
  const bundle = await build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import { DashboardRepresentativeOperations } from "./app/dashboard/dashboard-representative-operations";
        createRoot(document.getElementById("root")).render(<DashboardRepresentativeOperations
          initialSnapshot={${JSON.stringify(snapshot)}} locale="zh" ownerId="owner" accountLabel="Owner"
          activeSlug="1234567" representativeBaseUrl="https://public.test" representatives={[]} />);
      `,
      resolveDir: fileURLToPath(new URL("../", import.meta.url)), loader: "tsx",
    },
    bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
    plugins: [{ name: "operations-only", setup(builder) {
      builder.onResolve({ filter: /^(next\/navigation|\.\/(dashboard-representative-(setup|directory)|representative-owner-dialog))$/ },
        ({ path }) => ({ path, namespace: "stub" }));
      builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: `
        export const usePathname = () => "/dashboard";
        export const useSearchParams = () => new URLSearchParams("repSection=operations");
        export const ownerDialogSessions = () => new Map();
        export const DashboardRepresentativeSetup = () => null, DashboardRepresentativeDirectory = () => null;
      ` }));
    } }],
  });
  const browser = await chromium.launch({ headless: true, executablePath: process.env.HANDOFF_CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  return { page, snapshot, script: bundle.outputFiles[0].text };
}

test("a blocked knowledge review refreshes once and respects the new publication gate", async t => {
  const { page, snapshot, script } = await operations(t);
  const calls = [];
  await page.route("**/*", route => {
    const request = route.request();
    if (request.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div>' });
    if (new URL(request.url()).pathname !== "/api/dashboard/representatives/1234567/versions") return route.abort();
    if (request.method() === "POST") {
      calls.push(request.postDataJSON().mode);
      return route.fulfill({ status: 409, json: { code: "knowledge_not_ready" } });
    }
    calls.push(request.method());
    if (calls.length === 2) return route.fulfill({ status: 503, json: {} });
    return route.fulfill({ json: { ...snapshot, publicationRestriction: "发布暂时关闭。" } });
  });
  await page.goto("https://dashboard.test/");
  await page.addScriptTag({ content: script });
  const button = name => page.getByRole("button", { name, exact: true });
  await page.getByText("公开索引已就绪", { exact: false }).waitFor();
  assert.equal(await button("预览完整发布").isEnabled(), true);
  await button("只发布公开知识").click();
  await button("预览完整发布").waitFor();
  assert.deepEqual(calls, ["knowledge", "GET"]);
  await page.getByText("待核对发布状态").waitFor();
  assert.equal(await button("只发布公开知识").isDisabled(), true);
  assert.equal(await button("预览完整发布").isDisabled(), true);
  assert.equal(await button("查看修订").isDisabled(), true);
  assert.equal(await page.getByText("公开索引已就绪", { exact: false }).count(), 0);
  assert.equal(await page.getByText("已发布资料的检索状态", { exact: false }).count(), 0);
  await button("刷新发布状态").click();
  await page.getByText("仅可查看", { exact: true }).waitFor();
  assert.equal(await button("查看修订").isEnabled(), true);
  assert.equal(await button("只发布公开知识").isDisabled(), true);
  assert.equal(await button("预览完整发布").isDisabled(), true);
  assert.equal(await page.getByText("资料尚未就绪", { exact: false }).count(), 0);
  assert.deepEqual(calls, ["knowledge", "GET", "GET"]);
});

for (const terminal of ["succeeded", "failed"]) {
  test(`expanded retrieval follows a long-running active release until ${terminal}`, async t => {
    const { page, snapshot, script } = await operations(t, "running");
    const writes = [];
    let reads = 0;
    await page.route("**/*", route => {
      const request = route.request();
      if (request.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div>' });
      if (request.method() !== "GET") writes.push(request.method());
      const path = new URL(request.url()).pathname;
      if (path.endsWith("/retrieval")) {
        // Longer than the old initial read plus 15 retries.
        const busy = ++reads <= 17;
        return route.fulfill({ json: {
          version: 2, busy, canSync: false, indexed: !busy && terminal === "succeeded", recall: false,
          status: busy ? "running" : terminal,
        } });
      }
      if (path.endsWith("/versions")) {
        const status = reads >= 17 ? terminal : "running";
        return route.fulfill({ json: {
          ...snapshot, versions: [{ ...snapshot.versions[0], syncStatus: status }],
          publicIndex: status === "succeeded" ? { status: "ready", expected: 6, projected: 6, missing: [] } : undefined,
        } });
      }
      return route.abort();
    });
    await page.goto("https://dashboard.test/");
    // Accelerate only the two refresh intervals, keeping browser requests and React effects real.
    await page.evaluate(() => {
      const schedule = window.setTimeout.bind(window);
      window.setTimeout = (fn, delay, ...args) => schedule(fn, delay === 4000 || delay === 6000 ? delay / 100 : delay, ...args);
    });
    await page.addScriptTag({ content: script });
    await page.getByText("已发布资料的检索状态").click();
    await page.getByText(/正在排队或同步/).waitFor();
    const hide = hidden => page.evaluate(hidden => {
      Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
    await hide(true);
    await page.waitForTimeout(100);
    const paused = reads;
    await page.waitForTimeout(160);
    assert.equal(reads, paused);
    await hide(false);
    await page.getByText(terminal === "succeeded" ? /索引已完成/ : /同步失败/).waitFor({ timeout: 5000 });
    if (terminal === "succeeded") await page.getByText("公开索引已就绪 · 6/6").waitFor();
    else assert.equal(await page.getByText(/公开索引已就绪/).count(), 0);
    await hide(true);
    await hide(false);
    await page.waitForTimeout(160);
    assert.equal(reads, 18);
    assert.deepEqual(writes, []);
  });
}
