// Mount the real onboarding pricing panel. Use the same local browser overrides
// as technical-stop.browser.mjs. All requests are intercepted before navigation.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
const { build } = createRequire(new URL("../../auth-experience/package.json", import.meta.url))("esbuild");
const path = "/api/dashboard/representatives/1234567/billing-products";
const conflict = "5 元和 19 元套餐均不含人工权益。请先给其他在售套餐增加人工权益，或调整人工接待设置。";
const settings = { accessMode: "TRIAL_THEN_CREDITS", freeReplyLimit: 4, tipsEnabled: false,
  humanInLoop: true, handoffAccessMode: "PACKAGE_REQUIRED" };

function product(amount, handoff, revision = 1) {
  const price = { id: "price-" + amount + "-" + revision, version: revision, amountMinor: amount * 100,
    entitlementUnits: amount * 100, handoffAllowance: handoff ? "LIMITED" : "NONE", handoffUnits: handoff ? 2 : null,
    handoffServiceLevel: handoff ? "PRIORITY" : null, handoffValidityDays: handoff ? 30 : null };
  return { id: "product-" + amount, name: amount + " 元套餐", revision, kind: "SERVICE_PACKAGE",
    status: "ACTIVE", sortOrder: amount, activePriceVersion: price, priceVersions: [price] };
}

let browser, bundle;
before(async () => {
  const result = await build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import { RepresentativePricing } from "./app/dashboard/representative-pricing";
        const root = createRoot(document.getElementById("root"));
        window.showPricing = visible => root.render(<div hidden={!visible}><RepresentativePricing
          visible={visible} slug="1234567" locale="zh" draftDirty={false} onPending={() => {}}
          onSaved={() => { window.saved = true }} onBack={() => {}} /></div>);
        window.showPricing(true);
      `,
      resolveDir: fileURLToPath(new URL("../", import.meta.url)), loader: "tsx",
    },
    bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
  });
  bundle = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, executablePath: process.env.HANDOFF_CHROMIUM_PATH });
});
after(async () => browser?.close());

async function mount(t, { denyReload = 0, failRefresh = false, stale = false, handoffFree = false, aiFree = false,
  paused = false, failSwitch = false, tipsEnabledElsewhere = false } = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(4000);
  const writes = [];
  let reads = 0;
  const initial = { ...settings, humanInLoop: !paused,
    ...(aiFree ? { accessMode: "FREE" } : {}), ...(handoffFree ? { handoffAccessMode: "FREE" } : {}) };
  let switched = false;
  await page.route("**/*", route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== "https://dashboard.test") return route.abort();
    if (req.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div>' });
    if (!url.pathname.startsWith(path)) return route.abort();
    if (req.method() === "GET") {
      reads++;
      if (denyReload && reads > 1) return route.fulfill({ status: denyReload, json: { error: "Denied." } });
      if (failRefresh && reads === 2) return route.fulfill({ status: 503, json: {} });
      const products = [product(5, false), product(19, switched || (!handoffFree && reads === 1),
        switched || (handoffFree && stale && reads > 1) ? 2 : 1), product(49, !handoffFree, stale && reads > 1 ? 2 : 1)];
      const representative = { ...(switched ? settings : initial), tipsEnabled: tipsEnabledElsewhere && reads > 1 };
      return route.fulfill({ json: { products, representative } });
    }
    writes.push({ path: url.pathname, method: req.method(), body: req.postDataJSON() });
    if (tipsEnabledElsewhere && req.method() === "POST" && req.postDataJSON().kind === "TIP") {
      return route.fulfill({ json: { product: { ...product(6, false), name: "一杯咖啡", kind: "TIP" } } });
    }
    if (handoffFree && !failSwitch) {
      switched = true;
      return route.fulfill({ json: { representative: settings } });
    }
    return route.fulfill({ status: 409, json: { code: "billing_product_conflict",
      error: stale ? "The service package changed. Refresh it before saving." : conflict } });
  });
  await page.goto("https://dashboard.test/");
  await page.addScriptTag({ content: bundle });
  const button = name => page.getByRole("button", { name, exact: true });
  const row = amount => page.getByRole("row").filter({ hasText: amount + " 元套餐" });
  return { page, button, writes, row, reads: () => reads };
}

test("switching away from pricing preserves unsaved settings after rechecking access", async t => {
  const { page, reads, writes } = await mount(t);
  const replies = page.getByLabel("免费回复次数");
  await replies.fill("8");
  await page.evaluate(() => window.showPricing(false));
  await replies.waitFor({ state: "hidden" });
  await page.evaluate(() => window.showPricing(true));
  await replies.waitFor({ state: "visible" });
  assert.equal(await replies.inputValue(), "8");
  assert.equal(reads(), 2);
  assert.deepEqual(writes, []);
});

for (const status of [401, 403]) test("a denied return to pricing hides the last catalog " + status, async t => {
  const { page, row, reads, writes } = await mount(t, { denyReload: status });
  await row(49).waitFor();
  await page.evaluate(() => window.showPricing(false));
  await row(49).waitFor({ state: "hidden" });
  assert.doesNotMatch(await page.locator("#root").textContent(), /49 元套餐/);
  await page.evaluate(() => window.showPricing(true));
  await page.getByRole("button", { name: "重试" }).waitFor();
  assert.doesNotMatch(await page.locator("#root").textContent(), /49 元套餐/);
  assert.equal(reads(), 2);
  assert.deepEqual(writes, []);
});

test("archive conflict keeps the catalog and unsaved policy edits, then refreshes after a failed read", async t => {
  const { page, row, button, writes, reads } = await mount(t, { failRefresh: true });
  await page.getByLabel("免费回复次数").fill("8");
  await row(49).getByText("更多设置").click();
  await button("归档套餐").click();
  await button("确认归档").evaluate(el => { el.click(); el.click(); });
  await page.getByRole("alert").filter({ hasText: conflict }).waitFor();
  await button("重新读取套餐").click();
  await page.getByRole("alert").filter({ hasText: "已更新在售套餐" }).waitFor();
  await button("取消").click();
  assert.match(await row(19).innerText(), /不含人工/);
  assert.equal(await page.getByLabel("免费回复次数").inputValue(), "8");
  assert.equal(reads(), 3);
  assert.deepEqual(writes, [{ path: path + "/product-49/archive", method: "POST", body: { expectedRevision: 1 } }]);
  assert.equal(await page.evaluate(() => window.saved), undefined);
});

test("a rejected new price preserves inputs without rebasing on an unseen version", async t => {
  const { page, row, button, writes } = await mount(t, { stale: true });
  await row(49).getByText("调价").click();
  await page.getByLabel("价格（元）").fill("55");
  await page.getByLabel("人工接管权益").selectOption("NONE");
  await button("查看并确认新版本").click();
  await button("确认发布价格版本").click();
  await page.getByRole("alert").filter({ hasText: "套餐已被其他操作更新" }).waitFor();
  assert.equal(await button("确认发布价格版本").isDisabled(), true);
  await button("返回修改").click();
  assert.equal(await page.getByLabel("价格（元）").inputValue(), "55");
  assert.equal(await page.getByLabel("人工接管权益").inputValue(), "NONE");
  await button("取消").click();
  assert.match(await row(49).innerText(), /价格版本 2/);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, "PUT");
  assert.equal(writes[0].body.priceVersion.price.handoffAllowance, "NONE");
});

test("rejected free access preserves pending settings, then cancel restores current sales", async t => {
  const { page, row, button, writes } = await mount(t);
  await page.getByLabel("访问方式").selectOption("FREE");
  await page.getByText(/AI 免费后访客无法购买套餐/).waitFor();
  await button("保存并立即生效").click();
  await page.getByRole("alert").filter({ hasText: conflict }).waitFor();
  assert.equal(await page.getByLabel("访问方式").inputValue(), "FREE");
  assert.match(await row(19).innerText(), /不含人工/);
  await button("取消修改").click();
  assert.equal(await page.getByLabel("访问方式").inputValue(), "TRIAL_THEN_CREDITS");
  assert.deepEqual(writes, [{ path, method: "PATCH", body: { accessMode: "FREE" } }]);
});

for (const paused of [false, true]) {
  test("restoring paid handoff needs explicit terms, keeps unrelated edits and sends one request (paused=" + paused + ")", async t => {
    const { page, button, row, writes } = await mount(t, { handoffFree: true, paused });
    const mode = page.getByLabel("人工服务收费方式");
    await page.getByLabel("免费回复次数").fill("8");
    await mode.selectOption("PACKAGE_REQUIRED");
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    const selected = dialog.getByLabel("在售套餐");
    assert.equal(await selected.inputValue(), "");
    assert.equal(await dialog.getByLabel("人工接管次数").inputValue(), "");
    assert.equal(await dialog.getByLabel("人工权益有效期（天）").inputValue(), "");
    assert.equal(await dialog.getByLabel("人工服务级别").inputValue(), "");
    await selected.selectOption("product-19");
    await button("取消").click();
    assert.equal(writes.length, 0);
    assert.equal(await mode.inputValue(), "FREE");
    await mode.selectOption("PACKAGE_REQUIRED");
    assert.equal(await selected.inputValue(), "");
    await selected.selectOption("product-19");
    await dialog.getByLabel("人工接管次数").fill("3");
    await dialog.getByLabel("人工权益有效期（天）").fill("45");
    const confirm = button("确认切换并发布");
    assert.equal(await confirm.isDisabled(), true);
    await dialog.getByLabel("人工服务级别").selectOption("PRIORITY");
    if (paused) {
      assert.equal(await confirm.isDisabled(), true);
      await dialog.getByLabel("同时开启人工接待").check();
    }
    await confirm.evaluate(node => { node.click(); node.click(); });
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(writes, [{ path, method: "PATCH", body: {
      handoffAccessMode: "PACKAGE_REQUIRED", ...(paused ? { humanInLoop: true } : {}),
      addHandoffTo: { expectedHumanInLoop: !paused, productId: "product-19", expectedRevision: 1, expectedActivePriceVersionId: "price-19-1",
        handoffAllowance: "LIMITED", handoffUnits: 3, handoffValidityDays: 45, handoffServiceLevel: "PRIORITY" },
    } }]);
    assert.equal(await mode.inputValue(), "PACKAGE_REQUIRED");
    assert.match(await row(19).innerText(), /价格版本 2/);
    assert.equal(await page.getByLabel("免费回复次数").inputValue(), "8");
  });
}

test("restoring paid handoff cannot silently switch free AI to paid", async t => {
  const { page, writes } = await mount(t, { handoffFree: true, aiFree: true });
  await page.getByLabel("人工服务收费方式").selectOption("PACKAGE_REQUIRED");
  await page.getByRole("alert").filter({ hasText: /先.*收费或试用/ }).waitFor();
  assert.equal(await page.getByLabel("访问方式").inputValue(), "FREE");
  assert.equal(await page.getByLabel("人工服务收费方式").inputValue(), "FREE");
  assert.deepEqual(writes, []);
});

for (const handoffFree of [false, true]) {
  test("tips enabled elsewhere require a separate confirmation after " + (handoffFree ? "restoring handoff" : "a conflict"), async t => {
    const { page, button, writes } = await mount(t, { handoffFree, tipsEnabledElsewhere: true });
    const dialog = page.getByRole("dialog");
    await page.getByLabel("免费回复次数").fill("8");
    await page.getByLabel("允许访客打赏").check();
    await button("管理打赏档位").click();
    await button("添加打赏档位").click();
    await dialog.getByLabel("档位名称").fill("一杯咖啡");
    await dialog.getByLabel("价格（元）").fill("6");
    await button("查看并确认").click();
    await button("添加至待保存档位").click();
    await dialog.getByText("关闭", { exact: true }).click();
    assert.equal(writes.length, 0);
    if (handoffFree) {
      await page.getByLabel("人工服务收费方式").selectOption("PACKAGE_REQUIRED");
      await dialog.getByLabel("在售套餐").selectOption("product-19");
      await dialog.getByLabel("人工接管次数").fill("3");
      await dialog.getByLabel("人工权益有效期（天）").fill("45");
      await dialog.getByLabel("人工服务级别").selectOption("STANDARD");
      await button("确认切换并发布").click();
      await dialog.waitFor({ state: "hidden" });
      assert.equal(writes[0].body.pendingTips, undefined);
    } else {
      await button("保存并立即生效").click();
      await page.getByRole("alert").filter({ hasText: "已更新在售套餐" }).waitFor();
      assert.equal(writes[0].body.tipsEnabled, true);
      assert.equal(writes[0].body.pendingTips.length, 1);
    }
    assert.equal(await button("保存并立即生效").isDisabled(), true);
    await page.getByText(/打赏已.*开启.*逐一核对/).waitFor();
    await button("管理打赏档位").click();
    assert.doesNotMatch(await dialog.innerText(), /开关与新增档位将一起生效/);
    await button("核对并发布").click();
    assert.match(await dialog.innerText(), /一杯咖啡.*¥6/);
    await button("取消").click();
    assert.equal(writes.length, 1);
    await button("核对并发布").click();
    await button("确认发布").evaluate(el => { el.click(); el.click(); });
    await dialog.getByText("在售", { exact: true }).waitFor();
    await dialog.getByText("关闭", { exact: true }).click();
    assert.equal(writes.length, 2);
    assert.equal(writes[1].method, "POST");
    assert.equal(writes[1].body.kind, "TIP");
    assert.equal(writes[1].body.name, "一杯咖啡");
    assert.deepEqual(writes[1].body.price, { amountMinor: 600 });
    assert.equal(await page.getByLabel("免费回复次数").inputValue(), "8");
    assert.equal(await button("保存并立即生效").isEnabled(), true);
  });
}

test("a concurrent price change requires a new selection before restoring handoff", async t => {
  const { page, button, writes } = await mount(t, { handoffFree: true, failSwitch: true, stale: true });
  await page.getByLabel("人工服务收费方式").selectOption("PACKAGE_REQUIRED");
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("在售套餐").selectOption("product-19");
  await dialog.getByLabel("人工接管次数").fill("3");
  await dialog.getByLabel("人工权益有效期（天）").fill("45");
  await dialog.getByLabel("人工服务级别").selectOption("STANDARD");
  await button("确认切换并发布").click();
  await dialog.getByRole("alert").filter({ hasText: "套餐已被其他操作更新" }).waitFor();
  assert.equal(await button("确认切换并发布").isDisabled(), true);
  assert.equal(await dialog.getByLabel("在售套餐").inputValue(), "");
  assert.equal(await dialog.getByLabel("人工接管次数").inputValue(), "3");
  assert.equal(writes.length, 1);
});

test("switching to free shows the exact revised list before another confirmation", async t => {
  const { page, button, writes } = await mount(t, { stale: true });
  await page.getByLabel("人工服务收费方式").selectOption("FREE");
  const modal = page.getByRole("dialog");
  await modal.getByText(/19 元套餐/).waitFor();
  await button("确认切换").click();
  await modal.getByRole("alert").waitFor();
  assert.doesNotMatch(await modal.innerText(), /19 元套餐/);
  assert.match(await modal.innerText(), /49 元套餐.*价格版本 2/);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body.removeHandoffFrom.length, 2);
  await button("取消").click();
  assert.equal(writes.length, 1);
  assert.equal(await page.getByLabel("人工服务收费方式").inputValue(), "PACKAGE_REQUIRED");
});
