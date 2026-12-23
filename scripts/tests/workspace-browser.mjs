import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";

// Optional smoke test against the disposable workspace-http Dashboard.
// Set DELEGATE_TEST_PLAYWRIGHT_ROOT to the folder containing node_modules.
export async function verifyWorkspaceEditor(origin, slug, session) {
  assert.equal(new URL(origin).hostname, "127.0.0.1");
  const require = createRequire(resolve(process.env.DELEGATE_TEST_PLAYWRIGHT_ROOT, "package.json"));
  const browser = await require("playwright-core").chromium.launch({ headless: true });
  let stage = "navigation";
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const [name, value] = session.split("=");
    await context.addCookies([{ name, value, url: origin }]);
    await context.route("**/*", route => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    await page.goto(origin + "/dashboard?view=representatives&repSection=setup&setupSection=basics&lang=zh&rep=" + slug,
      { timeout: 90000, waitUntil: "domcontentloaded" });
    const area = page.locator(".workspace-editor");
    const button = name => area.getByRole("button", { name });
    const open = area.locator("summary").first();
    await open.focus();
    await open.press("Enter");
    stage = "switch sources";
    await button(/^Owner 共享 AGENTS/).press("Enter");
    const code = area.locator("textarea.workspace-code");
    await code.fill("[开]\n# 基础配置\n```yaml\n语气: 清晰\n```\n# 服务\n上级内容");
    await button(/^保存Owner 共享草稿/).click();
    await area.getByText(/共享草稿已保存/).waitFor();
    await button(/^当前代表 AGENTS/).click();
    assert.equal(await area.getByRole("button", { name: /组织|分组/ }).count(), 0);
    stage = "inheritance";
    await area.getByRole("checkbox", { name: /Owner 共享/ }).check();
    const original = "[开]\n# 基础配置\n```yaml\n名称: 售后\n职责: 解答问题\n语气: {继承: Owner}\n回复语言: [zh-CN, en]\n转人工用语: 稍等\n```\n# 自定义\n保留正文";
    await code.fill(original);
    await button("基础表单").press("Enter");
    assert.equal(await area.getByLabel("语气来源").inputValue(), "Owner");
    await area.getByText("Owner 共享 · 清晰").waitFor();
    const role = area.getByLabel("职责", { exact: true });
    await role.fill("处理退换货");
    await button(/^当前代表 AGENTS/).press("Enter");
    assert.match(await code.inputValue(), /处理退换货[\s\S]*保留正文/);
    stage = "search by complete heading path";
    const savedText = await code.inputValue();
    const headings = "\n# 售前\n## 退款\n说明\n# 售后 [关]\n## 退款\n### 时间\n时限";
    await code.fill(savedText + headings);
    await area.locator(".workspace-outline summary").click();
    const search = area.getByRole("searchbox");
    await search.fill("退款");
    assert.equal(await area.locator(".workspace-outline button").count(), 3);
    await search.fill("售后 / 退款 / 时间");
    await button(/随上级暂停/).press("Enter");
    assert.equal(await code.evaluate(input => input.value.slice(input.selectionStart).startsWith("### 时间")), true);
    await code.fill(savedText + headings.replace("售后 [关]", "售后 [开]"));
    await button(/售后 \/ 退款 \/ 时间 · 开启/).waitFor();
    await code.fill(savedText);
    stage = "leave guard";
    let prevented = false;
    page.once("dialog", async dialog => {
      prevented = dialog.type() === "confirm";
      await dialog.dismiss();
    });
    await page.evaluate(() => {
      const link = document.createElement("a");
      link.href = "/dashboard?view=inbox";
      document.body.append(link);
      link.click();
      link.remove();
    });
    assert(prevented);
    assert.match(await code.inputValue(), /处理退换货/);
    stage = "recover from network failure";
    await page.route("**/workspace", route => route.abort(), { times: 1 });
    await button(/^保存当前代表草稿/).click();
    await area.getByText(/无法确认保存结果/).waitFor();
    assert.match(await code.inputValue(), /处理退换货/);
    await button(/^保存当前代表草稿/).click();
    await area.getByText(/当前代表草稿已保存/).waitFor();
    stage = "narrow live preview";
    await page.setViewportSize({ width: 390, height: 844 });
    await button("预览生效内容").click();
    await button("保存并生效").waitFor();
    assert(await area.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    assert(await area.evaluate(node => node.getBoundingClientRect().right <= innerWidth + 1));
    stage = "lost confirmation response";
    await page.route("**/workspace/instructions", async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort();
    }, { times: 1 });
    await button("保存并生效").press("Enter");
    await button("重试确认").click();
    await area.getByText(/指令已生效/).waitFor();
    await button("预览生效内容").click();
    await area.getByText(/没有待生效的变化/).waitFor();
    console.info("Workspace browser passed at 1280 and 390 px");
  } catch (error) {
    console.error("Workspace browser failure at", stage, error.name);
    throw error;
  } finally {
    await browser.close();
  }
}
