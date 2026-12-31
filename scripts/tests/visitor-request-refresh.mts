// Real visitor component, intercepted HTTP. No login or external service required.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
const { build } = createRequire(new URL("../../apps/auth-experience/package.json", import.meta.url))("esbuild");

test("visitor polling preserves drafts and stops on consecutive session changes", async t => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import { VisitorRequests } from "./app/reps/[slug]/requests/visitor-requests";
        createRoot(document.querySelector("main")).render(
          <VisitorRequests slug="demo" endpoint="/reps/demo/request-workflow" backHref="/reps/demo" />);
      `,
      resolveDir: fileURLToPath(new URL("../../apps/reps/", import.meta.url)), loader: "tsx",
    },
    bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
  });
  const browser = await chromium.launch({ headless: true, executablePath: process.env.HANDOFF_CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: "block" });
  page.setDefaultTimeout(6000);
  let account = "first", conflicts = false, polls = 0, reads = 0;
  await page.route("**/*", async (route: any) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><main></main>' });
    if (path === "/reps/demo/request-workflow") {
      reads++;
      if (reads > 15) return route.abort();
      return route.fulfill({ headers: { "X-Delegate-Checkout-Scope": account, "X-Delegate-Draft-Scope": "browser" },
        json: { preparations: [], requests: { items: [] } } });
    }
    if (path !== "/reps/demo/chat") return route.abort();
    polls++;
    return conflicts
      ? route.fulfill({ status: 409, json: { code: "chat_scope_changed" } })
      : route.fulfill({ json: { messages: [] } });
  });
  await page.goto("https://visitor.test/");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const input = page.locator("#sr-chat");
  await input.fill("未提交");
  await page.waitForTimeout(5200);
  assert.ok(polls >= 3);
  assert.equal(await input.inputValue(), "未提交");
  assert.ok(await input.evaluate((el: HTMLElement) => document.activeElement === el));
  account = "second";
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>("#sr-chat")?.value === "");
  await input.fill("第二个账号");
  conflicts = true;
  await page.getByRole("button", { name: "重新验证" }).waitFor();
  assert.equal(await input.count(), 0);
  const stopped = reads;
  await page.waitForTimeout(2800);
  assert.equal(reads, stopped);
  conflicts = false;
  await page.getByRole("button", { name: "重新验证" }).click();
  assert.equal(await input.inputValue(), "");
});
