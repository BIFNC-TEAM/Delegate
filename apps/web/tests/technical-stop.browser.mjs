// Same local Playwright and Chromium overrides as workbench-originals.browser.mjs.
// Exercise the real controls without calling the Broker or a remote provider.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
const { build } = createRequire(new URL("../../auth-experience/package.json", import.meta.url))("esbuild");

const path = "/api/dashboard/representatives/1234567/compute";

async function mount(t, source, handler) {
  const bundle = await build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        ${source}
      `,
      resolveDir: fileURLToPath(new URL("../", import.meta.url)), loader: "tsx",
    },
    bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
  });
  const browser = await chromium.launch({ headless: true, executablePath: process.env.HANDOFF_CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4500);
  await page.route("**/*", route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.isNavigationRequest())
      return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div>' });
    return handler(route, request, url);
  });
  await page.goto("https://dashboard.test/");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  return { page, button: name => page.getByRole("button", { name, exact: true }) };
}

test("an owner can stop just one operation while new approvals are disabled", async t => {
  const sent = [];
  const row = { title: "浏览公开网页", visitor: "访客", conversation: "a1b2c3", inputs: [],
    requestedAt: new Date().toISOString(), scope: "单次访问 https://public.test", fingerprint: "abcd12345678" };
  const { page, button } = await mount(t, `
    import { TechnicalApprovals } from "./app/dashboard/technical-approvals";
    createRoot(document.getElementById("root")).render(<TechnicalApprovals slug="1234567" />);
  `, (route, request, url) => {
    if (request.method() === "GET" && url.pathname === path + "/technical")
      return route.fulfill({ json: { available: false, pythonConfigured: true, items: [
        { ...row, id: "running", status: sent.length ? "UNKNOWN" : "RUNNING", stopRequested: !!sent.length, canStop: !sent.length },
        { ...row, id: "sent", status: "SUCCEEDED", canStop: false },
      ] } });
    if (request.method() === "PATCH") {
      sent.push({ path: url.pathname, body: request.postDataJSON() });
      return route.fulfill({ json: { outcome: "stop_requested" } });
    }
    return route.abort();
  });
  await button("技术操作审批").click();
  await button("请求停止").click();
  const modal = page.getByRole("dialog", { name: "确认停止本次操作" });
  await modal.getByText(/abcd12345678/).waitFor();
  await modal.getByRole("button", { name: "取消" }).click();
  assert.deepEqual(sent, []);
  await button("请求停止").click();
  await button("确认停止").evaluate(node => { node.click(); node.click(); });
  await page.getByText(/已请求停止。/).waitFor();
  await page.getByText("结果待核实", { exact: true }).waitFor();
  await page.getByText("已请求停止", { exact: true }).waitFor();
  assert.equal(await button("请求停止").count(), 0);
  assert.deepEqual(sent, [{ path: path + "/approvals/running", body: { resolution: "stop" } }]);
});

test("a reachable Broker with waiting switched off still allows rejection and stopping", async t => {
  const sent = [];
  const { page, button } = await mount(t, `
    import { TechnicalApprovals } from "./app/dashboard/technical-approvals";
    createRoot(document.getElementById("root")).render(<TechnicalApprovals slug="1234567" />);
  `, (route, request, url) => {
    if (request.method() === "GET" && url.pathname === path + "/technical")
      return route.fulfill({ json: { available: true, approvalWaitEnabled: false, pythonConfigured: true, items: [
        { id: "pending", title: "浏览公开网页", inputs: [], requestedAt: new Date().toISOString(),
          status: sent.length ? "REJECTED" : "PENDING", canStop: !sent.length },
        { id: "done", title: "运行一次 Python 计算", inputs: [], requestedAt: new Date().toISOString(),
          status: "SUCCEEDED", stopRequested: true, canStop: false },
      ] } });
    if (request.method() === "PATCH" && url.pathname === path + "/approvals/pending") {
      sent.push(request.postDataJSON());
      return route.fulfill({ json: { outcome: "rejected" } });
    }
    return route.abort();
  });
  await page.getByRole("button", { name: /技术操作审批/ }).click();
  // The initial snapshot stays visible while opening the drawer refreshes it.
  // Only the refreshed state can enable the stop and reject actions.
  await page.getByText("当前环境未开启技术操作审批。已有待办仍可拒绝或请求停止。", { exact: true }).waitFor();
  await page.getByText("执行完成", { exact: true }).waitFor();
  assert.equal(await button("请求停止").isEnabled(), true);
  await button("查看并处理").click();
  assert.equal(await button("仅批准本次").isDisabled(), true);
  await button("拒绝").click();
  await page.getByText("已拒绝", { exact: true }).waitFor();
  await page.getByText("结果已停止交付", { exact: true }).waitFor();
  assert.deepEqual(sent, [{ resolution: "rejected" }]);
});

test("disabling compute only requests a stop when the owner selects that option", async t => {
  const sent = [];
  const { page, button } = await mount(t, `
    import { ComputePolicyStatus } from "./app/dashboard/compute-policy-status";
    createRoot(document.getElementById("root")).render(
      <ComputePolicyStatus locale="zh" representativeSlug="1234567" savedRevision="one" />);
  `, (route, request, url) => {
    if (url.pathname !== path + "/policy-view") return route.abort();
    if (request.method() === "GET")
      return route.fulfill({ json: { state: "ready", publishedVersion: { id: "v3", number: 3 }, authoritySequence: 5,
        runtimeCeiling: { enabled: true, defaultPolicyMode: "ask", capabilityModes: {}, networkAllowlist: [] } } });
    if (request.method() === "POST") {
      const command = request.postDataJSON();
      sent.push(command);
      return route.fulfill({ json: { enabled: false, versionId: "v3", authoritySequence: 6, stopRunning: command.stopRunning } });
    }
    return route.abort();
  });
  const checkbox = page.getByRole("checkbox");
  await button("立即停用计算").click();
  await checkbox.check();
  await button("取消").click();
  assert.deepEqual(sent, []);
  for (const explicit of [false, true]) {
    await button("立即停用计算").click();
    assert.equal(await checkbox.isChecked(), false);
    if (explicit) await checkbox.check();
    await button("确认停用").evaluate(node => { node.click(); node.click(); });
    await checkbox.waitFor({ state: "detached" });
  }
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].operationId, sent[1].operationId);
  assert.deepEqual(sent[0], { action: "disable", versionId: "v3", operationId: sent[0].operationId, authoritySequence: 5 });
  assert.deepEqual(sent[1], { ...sent[0], operationId: sent[1].operationId, stopRunning: true });
});

test("advanced settings can disable the live policy without publishing the draft", async t => {
  const sent = [];
  const { page, button } = await mount(t, `
    import { RepresentativeAdvanced } from "./app/dashboard/representative-advanced";
    createRoot(document.getElementById("root")).render(
      <RepresentativeAdvanced slug="1234567" dirty task={{ enabled: false, capabilityModes: {} }} />);
  `, (route, request, url) => {
    if (request.method() === "POST") {
      sent.push({ path: url.pathname, ...request.postDataJSON() });
      return route.fulfill({ json: { enabled: false, versionId: "v3", authoritySequence: 6 } });
    }
    if (url.pathname === path + "/policy-view")
      return route.fulfill({ json: { state: "ready", publishedVersion: { id: "v3", number: 3 },
        authoritySequence: 5 + sent.length, runtimeCeiling: { enabled: !sent.length } } });
    return route.abort();
  });
  await button("立即停用计算").click();
  await button("确认停用").click();
  await page.getByText("线上计算已停用", { exact: true }).waitFor();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].path, path + "/policy-view");
  assert.equal(sent[0].stopRunning, undefined);
});
