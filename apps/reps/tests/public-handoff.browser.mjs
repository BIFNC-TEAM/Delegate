// HANDOFF_PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node --test apps/reps/tests/public-handoff.browser.mjs
// Optionally set HANDOFF_CHROMIUM_PATH to a local Chromium executable.
// Mount the real chat panel in an isolated browser. All network access is intercepted.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
const { build } = createRequire(new URL("../../auth-experience/package.json", import.meta.url))("esbuild");
const slug = "1234567";
const path = `/reps/${slug}`;
// Provisional transport adapter. A chat message, tracking field, or PATCH
// that cancels an existing handoff cannot consume a new entitlement.
function isHandoffRequest(method, pathname, payload) {
  if (method !== "POST") return false;
  if (pathname === path + "/handoff") return !payload.action || payload.action === "request";
  return pathname === path + "/chat" &&
    [payload.action, payload.intent, payload.kind].includes("request_handoff");
}
const question = "怎么预约咨询？";
const usage = {
  accessMode: "TRIAL_THEN_CREDITS", freeRepliesUsed: 4, freeRepliesRemaining: 0,
  serviceCreditsPurchased: 5000, serviceCreditsAvailable: 0, serviceCreditsReserved: 0,
  unlimitedFreeAccess: false, passUnlocked: false, deepHelpUnlocked: false,
};
const props = {
  representativeSlug: slug, representativeName: "咨询顾问", ownerName: "林",
  audienceAuthenticated: true, humanInLoop: true, accessMode: usage.accessMode,
  service: { slug, name: "咨询顾问", intro: "咨询预约", owner: "林", zh: true, handoff: true, avatar: null, offers: [] },
  faqQuestions: [question], hasPublicCommerce: true, hasServicePackages: true, locale: "zh",
  freeReplyLimit: 4, computeEnabled: false, serviceCreditPurchaseEnabled: true,
  governedMemoryDisclosure: {
    enabled: false, shortTermMemoryEnabled: false, contactMemoryEnabled: false,
    contactMemoryCrossChannelEnabled: false, representativeExperienceEnabled: false,
    automaticExtractionEnabled: false, retentionDays: null, expiryAction: null, policyRevision: null,
    fingerprint: "fixture",
  },
};

let browser, bundle;
before(async () => {
  const result = await build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import { RepresentativeChatPanel } from "./app/reps/[slug]/representative-chat-panel";
        createRoot(document.getElementById("root")).render(<RepresentativeChatPanel {...${JSON.stringify(props)}}/>);
      `,
      resolveDir: fileURLToPath(new URL("../", import.meta.url)), loader: "tsx",
    },
    bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
    // public-chat.ts also exports server-only cookie utilities.
    plugins: [{ name: "omit-unused-server-import", setup(builder) {
      builder.onResolve({ filter: /^node:crypto$/ }, ({ path }) => ({ path, external: true, sideEffects: false }));
    } }],
  });
  bundle = result.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, executablePath: process.env.HANDOFF_CHROMIUM_PATH });
});
after(async () => browser?.close());

for (const scenario of ["FAQ only", "direct handoff", "handoff after a rejected FAQ"]) {
  test(`${scenario} with one priority handoff left and no AI credits`, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(4000);
    const submissions = [];
    const entitlement = { limitedRemainingUses: 1, highestServiceLevel: "PRIORITY" };
    await page.route("**/*", async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== "https://delegate.test") return route.abort();
      if (request.method() === "GET") {
        if (url.pathname === path) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
        if (url.pathname === path + "/chat") return route.fulfill({ json: { state: "active", humanActive: false, messages: [], usage } });
        if (url.pathname === path + "/chat/events") return route.fulfill({ status: 204 });
        if (url.pathname === path + "/request-workflow") return route.fulfill({ json: { preparations: [], requests: { items: [] } } });
        return route.abort();
      }
      // Chat text alone never authorizes a handoff. The fixture grants one
      // priority slot only for an explicit operation, regardless of wording.
      const explicit = isHandoffRequest(request.method(), url.pathname, request.postDataJSON() ?? {});
      if (url.pathname === path + "/chat" && !explicit) {
        submissions.push("AI credit check");
        return route.fulfill({ status: 402, json: { code: "service_credit_required", usage } });
      }
      if (url.pathname.startsWith(path + "/") && explicit && entitlement.limitedRemainingUses > 0) {
        entitlement.limitedRemainingUses--;
        submissions.push("human handoff");
        return route.fulfill({ json: { status: "waiting_human", heldForOperator: true, usage } });
      }
      return route.abort();
    });

    await page.goto("https://delegate.test" + path);
    await page.addScriptTag({ content: bundle });
    const click = async name => {
      const response = page.waitForResponse(r => r.request().method() === "POST" &&
        [path + "/chat", path + "/handoff"].includes(new URL(r.url()).pathname));
      await page.getByRole("button", { name, exact: true }).click();
      return (await response).status();
    };
    if (scenario !== "direct handoff") {
      assert.equal(await click(question), 402);
      assert.deepEqual(submissions, ["AI credit check"]);
      assert.equal(entitlement.limitedRemainingUses, 1);
      if (scenario === "FAQ only") return;
    }
    const status = await click("申请人工");
    assert.deepEqual(submissions, scenario === "direct handoff" ? ["human handoff"] : ["AI credit check", "human handoff"]);
    assert.equal(status, 200);
    assert.equal(entitlement.limitedRemainingUses, 0);
    await page.getByText("等待真人接入", { exact: true }).waitFor();
  });
}

test("queries an original task without changing the active handoff", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const url = path + "/chat/artifacts/original/download";
  await page.route("**/*", async route => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.origin !== "https://delegate.test") return route.abort();
    if (target.pathname === path) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    if (target.pathname === path + "/chat/events") return route.fulfill({ status: 204 });
    if (target.pathname === path + "/chat/file-tasks") return route.fulfill({ json: { session: "mock", tasks: [] } });
    if (target.pathname === path + "/request-workflow") return route.fulfill({ json: { preparations: [], requests: { items: [] } } });
    if (target.pathname !== path + "/chat") return route.abort();
    if (request.method() === "GET") return route.fulfill({ json: { state: "waiting_human", humanActive: false, messages: [], usage } });
    if (request.postDataJSON()?.message !== "/status original") return route.abort();
    return route.fulfill({ json: {
      status: "completed", taskControl: { outcome: "status", tasks: [{ id: "original", status: "completed" }] },
      reply: { role: "assistant", text: "原任务已完成，可下载结果。", attachments: [{ id: "original", fileName: "任务文件", url }] },
    } });
  });
  await page.goto("https://delegate.test" + path);
  await page.addScriptTag({ content: bundle });
  const waiting = page.getByText("等待真人接入", { exact: true });
  await waiting.waitFor();
  const input = page.locator("#representative-chat-input");
  await input.fill("/status original");
  await input.press("Enter");
  await page.locator(`a[href="${url}"]`).waitFor();
  assert.equal(await waiting.isVisible(), true);
});
