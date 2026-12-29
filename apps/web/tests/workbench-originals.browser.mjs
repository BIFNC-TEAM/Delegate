// Use the same local Playwright and Chromium overrides as public-handoff.browser.mjs.
// This mounts the dashboard permission controls. No requests leave the browser.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
const { build } = createRequire(new URL("../../auth-experience/package.json", import.meta.url))("esbuild");

test("owner confirms the reviewed original separately, with cancellation and safe retries", async t => {
  const bundled = await build({
    stdin: {
      contents: `
        import {createRoot} from "react-dom/client";
        import {OriginalPermissions} from "./app/dashboard/representative-originals";
        const file = {id:"A", title:"年报", available:true, allowed:false,
          reason:null, fingerprint:"ab23456789cd", processingVersion:3};
        createRoot(document.getElementById("root")).render(<>
          <input aria-label="草稿" defaultValue="未发布的审批设置" />
          <OriginalPermissions slug="1234567" version={2} restriction={null}
            originals={[file,{...file,id:"B",title:"历史资料",available:false},{...file,id:"D",title:"周报",allowed:true}]}
            onRefresh={message => document.getElementById("status").textContent=message} />
          <OriginalPermissions slug="7654321" version={2} restriction="暂时关闭"
            originals={[{...file,title:"政策"},{...file,id:"C",title:"旧文件",allowed:true}]}
            onRefresh={() => {}} />
        </>);
      `,
      resolveDir: fileURLToPath(new URL("../", import.meta.url)), loader:"tsx",
    },
    bundle:true, write:false, jsx:"automatic", loader:{".css":"empty"},
    define:{ "process.env.NODE_ENV":'"production"', "process.env":"{}" },
  });
  const browser = await chromium.launch({ headless:true, executablePath:process.env.HANDOFF_CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const commands = [];
  const other = [];
  await page.route("**/*", async route => {
    const request = route.request();
    if (request.isNavigationRequest()) {
      return route.fulfill({contentType:"text/html", body:'<meta charset="utf-8"><div id="root"></div><p id="status"></p>'});
    }
    if (request.method() !== "POST" || new URL(request.url()).pathname !== "/api/dashboard/representatives/1234567/originals") {
      if (request.method() !== "GET") other.push(request.url());
      return route.abort();
    }
    const body = request.postDataJSON();
    commands.push(body);
    if (body.action === "preview") {
      return route.fulfill({json:{review:{previewId:"preview-"+commands.length, title:body.assetId === "A" ? "年报" : "周报", versionNumber:2,
        processingVersion:3,fingerprint:"ab23456789cd",allow:body.allow}}});
    }
    if (commands.filter(x => x.action === "confirm" && x.assetId === body.assetId).length === 1) return route.fulfill({status:503,json:{}});
    return route.fulfill({json:{allowed:body.allow}});
  });
  await page.goto("https://dashboard.test/");
  await page.addScriptTag({content:bundled.outputFiles[0].text});
  const button = name => page.getByRole("button",{name,exact:true});
  assert.equal(await button("开放下载 历史资料").isDisabled(),true);
  assert.equal(await button("开放下载 政策").isDisabled(),true);
  assert.equal(await button("停止下载 旧文件").isEnabled(),true);

  await button("开放下载 年报").click();
  await page.getByText("ab23456789cd").waitFor();
  await button("取消").click();
  assert.deepEqual(commands,[{action:"preview",assetId:"A",expectedVersionNumber:2,allow:true}]);

  await button("开放下载 年报").click();
  await button("确认开放下载").evaluate(button => {button.click();button.click();});
  await page.getByRole("alert").waitFor();
  assert.equal(commands.length,3);
  assert.equal(commands[2].previewId,"preview-2");
  assert.ok(commands[2].operationId);
  await button("确认开放下载").click();
  await page.getByText("操作已处理，请以最新读取的下载权限为准。").waitFor();
  assert.deepEqual(commands[3],commands[2]);

  // A lost revoke receipt can be replayed after another window reopens access.
  // Keep the now-active grant visible and never announce stale revocation.
  await page.locator("#status").evaluate(element => { element.textContent = ""; });
  await button("停止下载 周报").click();
  await button("确认停止下载").click();
  await page.getByRole("alert").waitFor();
  await button("确认停止下载").click();
  await page.getByText("操作已处理，请以最新读取的下载权限为准。").waitFor();
  assert.equal(commands[5].allow,false);
  assert.deepEqual(commands[6],commands[5]);
  assert.equal(await button("停止下载 周报").isEnabled(),true);
  assert.doesNotMatch(await page.locator("#status").innerText(),/已停止/);
  assert.equal(await page.getByLabel("草稿").inputValue(),"未发布的审批设置");
  assert.deepEqual(other,[]);
});
