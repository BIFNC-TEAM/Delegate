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
function isHandoffRequest(method, pathname, payload) {
  return method === "POST" && pathname === path + "/handoff" && payload.action === "request"
    && /^[a-f0-9-]{36}$/i.test(payload.requestId) && Object.keys(payload).length === 2;
}
const workflowHeaders = { "X-Delegate-Checkout-Scope": "page-visitor", "X-Delegate-Draft-Scope": "chat-session" };
const question = "怎么预约咨询？";
const usage = {
  accessMode: "TRIAL_THEN_CREDITS", freeRepliesUsed: 4, freeRepliesRemaining: 0,
  serviceCreditsPurchased: 5000, serviceCreditsAvailable: 0, serviceCreditsReserved: 0,
  unlimitedFreeAccess: false, passUnlocked: false, deepHelpUnlocked: false,
};
const props = {
  representativeSlug: slug, representativeName: "咨询顾问", ownerName: "林",
  checkoutScope: "page-visitor", audienceAuthenticated: true, humanInLoop: true, accessMode: usage.accessMode,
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
        import { VisitorRequests } from "./app/reps/[slug]/requests/visitor-requests";
        createRoot(document.getElementById("root")).render(location.pathname.endsWith("/requests")
          ? <VisitorRequests slug="${slug}" endpoint="${path}/request-workflow" backHref="${path}" locale="zh" />
          : <RepresentativeChatPanel {...${JSON.stringify(props)}}
          {...(window.guest ? { audienceAuthenticated: false, checkoutScope: null } : {})}/>);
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
        if (url.pathname === path + "/chat") return route.fulfill({ headers: { "X-Delegate-Draft-Scope": "chat-session" }, json: { state: "active", humanActive: false, messages: [], usage } });
        if (url.pathname === path + "/chat/events") return route.fulfill({ status: 204 });
        if (url.pathname === path + "/request-workflow") return route.fulfill({ headers: workflowHeaders, json: { preparations: [], requests: { items: [] } } });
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
    const draft = "我想保留的草稿";
    await page.locator("#representative-chat-input").fill(draft);
    const status = await click("申请人工");
    assert.deepEqual(submissions, scenario === "direct handoff" ? ["human handoff"] : ["AI credit check", "human handoff"]);
    assert.equal(status, 200);
    assert.equal(entitlement.limitedRemainingUses, 0);
    await page.getByText("等待真人接入", { exact: true }).waitFor();
    assert.equal(await page.locator("#representative-chat-input").inputValue(), draft);
    assert.equal(await page.getByText("免费试用已结束", { exact: true }).count(), 0);
  });
}

test("a disabled CSV stays local while a separate FAQ sends only the question", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const posts = [];
  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== "https://delegate.test") return route.abort();
    if (request.method() === "POST") {
      posts.push({ path: url.pathname, body: request.postData() });
      return route.fulfill({ status: 402, json: { code: "service_credit_required", usage } });
    }
    if (url.pathname === path) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    if (url.pathname === path + "/chat") return route.fulfill({
      headers: { "X-Delegate-Draft-Scope": "chat-session" }, json: { state: "active", humanActive: false, messages: [], usage },
    });
    if (url.pathname === path + "/chat/file-tasks") return route.fulfill({ json: {
      session: "current", tasks: [], ...(url.searchParams.get("upload") === "1" ? { upload: "disabled" } : {}),
    } });
    if (url.pathname === path + "/chat/events") return route.fulfill({ status: 204 });
    if (url.pathname === path + "/request-workflow") return route.fulfill({ headers: workflowHeaders, json: { preparations: [], requests: { items: [] } } });
    return route.abort();
  });
  await page.goto("https://delegate.test" + path);
  await page.addScriptTag({ content: bundle });
  const draft = page.locator("#representative-chat-input");
  await page.getByRole("button", { name: question, exact: true }).waitFor();
  await draft.fill("本地草稿");
  await page.locator(".d-public-form input[type=file]").setInputFiles({
    name: "local-only.csv", mimeType: "text/csv", buffer: Buffer.from("title\nlocal-only-value"),
  });
  await page.getByText("此对外代理暂不支持 CSV 计算。", { exact: true }).waitFor();
  const upload = page.getByRole("button", { name: "上传 CSV", exact: true });
  assert.equal(await upload.isDisabled(), true);
  assert.equal(await upload.getAttribute("aria-describedby"), "csv-upload-hint");
  await draft.press("Enter");
  const faq = page.waitForResponse(r => r.request().method() === "POST" && new URL(r.url()).pathname === path + "/chat");
  await page.getByRole("button", { name: question, exact: true }).click();
  await faq;
  assert.equal(posts.length, 1);
  assert.equal(JSON.parse(posts[0].body).message, question);
  assert.doesNotMatch(posts[0].body, /local-only|本地草稿/);
  assert.equal(await draft.inputValue(), "本地草稿");
  await page.getByRole("button", { name: "移除附件 local-only.csv" }).click();
  assert.equal(await page.locator("#csv-upload-hint").count(), 0);
});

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
    if (target.pathname === path + "/request-workflow") return route.fulfill({ headers: workflowHeaders, json: { preparations: [], requests: { items: [] } } });
    if (target.pathname !== path + "/chat") return route.abort();
    if (request.method() === "GET") return route.fulfill({ headers: { "X-Delegate-Draft-Scope": "chat-session" }, json: { state: "waiting_human", humanActive: false, messages: [], usage } });
    if (request.postDataJSON()?.message !== "/status original") return route.abort();
    assert.equal(request.headers()["x-delegate-draft-scope"], "chat-session");
    assert.equal(request.headers()["x-delegate-checkout-scope"], props.checkoutScope);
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

for (const scenario of ["retry", "expired", "exhausted"]) {
  test(`human handoff ${scenario} keeps AI and human access separate`, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(5000);
    const requests = [];
    const cancellations = [];
    const available = scenario === "expired" ? 10 : 0;
    await page.route("**/*", async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== "https://delegate.test") return route.abort();
      if (url.pathname === path) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      if (url.pathname === path + "/chat/events") return route.fulfill({ status: 204 });
      if (url.pathname === path + "/chat" && request.method() === "GET") {
        return route.fulfill({ headers: { "X-Delegate-Draft-Scope": "chat-session" }, json: { state: "active", humanActive: false, messages: [],
          usage: { ...usage, serviceCreditsAvailable: available } } });
      }
      if (url.pathname === path + "/chat" && request.method() === "POST" && available) {
        return route.fulfill({ json: { reply: { role: "assistant", text: "普通咨询成功" } } });
      }
      if (url.pathname === path + "/handoff" && request.method() === "PATCH") {
        cancellations.push(request.postDataJSON());
        return route.fulfill({ json: { conversationState: "active" } });
      }
      if (url.pathname !== path + "/handoff" || !isHandoffRequest(request.method(), url.pathname, request.postDataJSON())) return route.abort();
      assert.equal(request.headers()["x-delegate-checkout-scope"], "page-visitor");
      requests.push(request.postDataJSON().requestId);
      if (scenario === "retry") {
        if (requests.length === 1) return route.abort();
        return route.fulfill({ json: { status: "waiting_human", replayed: true, handoffId: "first" } });
      }
      return route.fulfill({ status: 402, json: { code: "handoff_entitlement_required" } });
    });
    await page.goto("https://delegate.test" + path);
    await page.addScriptTag({ content: bundle });
    const button = page.getByRole("button", { name: "申请人工", exact: true });
    await button.click();
    if (scenario === "retry") {
      await page.getByText(/未能确认人工申请/).waitFor();
      await button.click();
      await page.getByText("等待真人接入", { exact: true }).waitFor();
      assert.equal(requests.length, 2);
      assert.equal(requests[1], requests[0]);
      await page.getByRole("button", { name: "取消接管请求" }).click();
      await page.getByRole("button", { name: "确认取消", exact: true }).click();
      await button.waitFor();
      assert.deepEqual(cancellations, [{ action: "cancel_request", handoffId: "first" }]);
    } else {
      await page.getByText(/人工权益.*用完或已过期/).waitFor();
      assert.equal(requests.length, 1);
      if (available) {
        await page.getByRole("button", { name: question, exact: true }).click();
        await page.getByText("普通咨询成功", { exact: true }).waitFor();
      } else await page.getByText("免费试用已结束", { exact: true }).waitFor();
    }
  });
}

test("C018 a handoff receipt cannot invent a balance after history fails", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(4000);
  await page.route("**/*", route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== "https://delegate.test") return route.abort();
    if (url.pathname === path) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    if (url.pathname === path + "/chat") return route.fulfill({ status: 503, json: { error: "unavailable" } });
    if (url.pathname === path + "/handoff") return route.fulfill({ json: { status: "waiting_human", handoffId: "A" } });
    return route.fulfill({ status: 204 });
  });
  await page.goto("https://delegate.test" + path);
  await page.addScriptTag({ content: bundle });
  await page.locator("#representative-history-error").waitFor();
  await page.getByRole("button", { name: "申请人工", exact: true }).click();
  await page.getByText("等待真人接入", { exact: true }).waitFor();
  const balance = await page.locator(".d-public-balance").textContent();
  assert.doesNotMatch(balance, /4\/4|0\/0/);
  assert.match(balance, /额度暂不可用/);
});

for (const operation of ["request", "cancel_request"]) {
  test("stream wins over a late " + operation + " receipt", async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(4000);
    const active = { state: "active", humanActive: false, messages: [], usage };
    const waiting = { ...active, state: "needs_human", handoffId: "A" };
    const cancel = operation === "cancel_request";
    let snapshot = cancel ? waiting : active;
    let unblock;
    const delayed = new Promise(resolve => { unblock = resolve; });
    await page.route("**/*", async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (url.origin !== "https://delegate.test") return route.abort();
      if (url.pathname === path) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      if (url.pathname === path + "/chat") return route.fulfill({ headers: { "X-Delegate-Draft-Scope": "chat-session" }, json: snapshot });
      if (url.pathname !== path + "/handoff") return route.abort();
      await delayed;
      return route.fulfill({ json: cancel
        ? { conversationState: "active" } : { status: "waiting_human", handoffId: "A" } });
    });
    await page.goto("https://delegate.test" + path);
    await page.evaluate(() => {
      window.EventSource = class extends EventTarget {
        constructor() { super(); window.stream = this; }
        close() {}
      };
    });
    await page.addScriptTag({ content: bundle });
    const button = name => page.getByRole("button", { name, exact: true });
    const sent = page.waitForRequest(r => r.url().endsWith("/handoff"));
    if (cancel) await button("取消接管请求").click();
    await button(cancel ? "确认取消" : "申请人工").click();
    await sent;
    snapshot = cancel ? { ...waiting, handoffId: "B" } : active;
    await page.evaluate(states => {
      for (const state of states) {
        window.stream.dispatchEvent(new MessageEvent("conversation", { data: JSON.stringify(state) }));
      }
    }, [cancel ? active : waiting, snapshot]);
    unblock();
    const expected = button(cancel ? "取消接管请求" : "申请人工");
    await expected.waitFor();
    await page.waitForFunction(() => !document.querySelector("button.representative-handoff-control-trigger:disabled")
      && ![...document.querySelectorAll("button:disabled")].some(b => b.textContent.includes("申请人工")));
    assert.equal(await expected.isVisible(), true);
    if (!cancel) assert.equal(await page.getByText("免费试用已结束", { exact: true }).isVisible(), true);
  });
}

test("C018 ordinary attachment retries keep the request id after a lost receipt without overwriting edits", { timeout: 25000 }, async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  const ids = [];
  const markers = [];
  let scope = "chat-session";
  let drop = true;
  let started;
  const held = new Promise(resolve => { started = resolve; });
  let release;
  const delayed = new Promise(resolve => { release = resolve; });
  const late = Promise.withResolvers();
  const accepted = Promise.withResolvers();
  await page.route("**/*", async route => {
    const request = route.request();
    const target = new URL(request.url());
    if (target.origin !== "https://delegate.test") return route.abort();
    if (target.pathname === path) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    if (target.pathname === path + "/chat/events") return route.fulfill({ status: 204 });
    if (target.pathname === path + "/chat/file-tasks") return route.fulfill({ json: { session: "mock", tasks: [] } });
    if (target.pathname === path + "/request-workflow") return route.fulfill({ headers: workflowHeaders, json: { preparations: [], requests: { items: [] } } });
    if (target.pathname !== path + "/chat") return route.abort();
    if (request.method() === "GET") return route.fulfill({ headers: { "X-Delegate-Draft-Scope": scope },
      json: { state: "new", humanActive: false, messages: [], usage } });
    const raw = request.postDataBuffer().toString();
    const id = raw.match(/name="clientMessageId"\r\n\r\n([^\r\n]+)/)?.[1];
    ids.push(id);
    markers.push([request.headers()["x-delegate-draft-scope"], request.headers()["x-delegate-checkout-scope"]]);
    // The fixture records acceptance first. The response is lost afterwards.
    if (ids.length === 3) { started(); await delayed; }
    if (ids.length === 8) { accepted.resolve(id); await late.promise; }
    if (drop) return route.abort("connectionreset");
    return route.fulfill({ json: { status: "completed", reply: { role: "assistant", text: "已收到文件" } } });
  });
  const input = page.locator("#representative-chat-input");
  const send = page.getByRole("button", { name: "发送", exact: true });
  const attach = text => page.locator('input[type="file"]').first().setInputFiles({
    name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from(text),
  });
  const open = async () => {
    await page.goto("https://delegate.test" + path);
    await page.addScriptTag({ content: bundle });
    await input.waitFor();
    await attach("AAA");
  };
  const failed = async count => {
    await send.click();
    await page.getByText(/请检查网络后重试/).waitFor();
    assert.equal(ids.length, count);
    assert.ok(ids.at(-1), "the multipart request must contain a clientMessageId");
  };

  await open();
  await failed(1);
  drop = false;
  await send.click();
  await page.getByText("已收到文件", { exact: true }).waitFor();
  assert.equal(ids[1], ids[0], "a retry must replay the accepted message");
  assert.equal(await page.locator(".d-public-message.is-visitor").count(), 1);
  assert.equal(await page.locator(".d-public-attachments").count(), 0);

  drop = true;
  await attach("AAA");
  await send.click();
  await held;
  await input.fill("第二条问题");
  release();
  await page.getByText(/请检查网络后重试/).waitFor();
  assert.notEqual(ids[2], ids[1], "a new submission after acceptance must get a fresh id");
  assert.equal(await input.inputValue(), "第二条问题");
  await failed(4);
  assert.notEqual(ids[3], ids[2], "an edited prompt must not reuse the previous id");
  await page.locator(".d-public-attachments button").click();
  await attach("BBB");
  await failed(5);
  assert.notEqual(ids[4], ids[3], "a same-name, same-size replacement has different bytes");
  await open();
  await input.fill("第二条问题");
  await failed(6);
  assert.equal(ids[5], ids[3], "reselecting the original content after reload should replay its lost receipt");
  scope = "another-session";
  await open();
  await input.fill("第二条问题");
  await failed(7);
  assert.notEqual(ids[6], ids[5], "replays are scoped to the current audience session");

  // A matching server event can settle a request before its HTTP response.
  // A subsequent network error must not restore that old draft over a new one.
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget {
      constructor(url) { super(); if (url.endsWith("/chat/events")) window.chatEvents = this; }
      close() {}
    };
  });
  await open();
  await input.fill("回执会迟到");
  await send.click();
  const acceptedId = await accepted.promise;
  await page.waitForFunction(() => !!window.chatEvents);
  const confirm = id => page.evaluate(payload => window.chatEvents.dispatchEvent(
    new MessageEvent("conversation", { data: JSON.stringify(payload) }),
  ), { state: "active", humanActive: false, usage, messages: [
    { role: "assistant", id: "reply", status: "sent", text: "流式回执", senderType: "representative",
      generationInputClientMessageId: id, createdAt: new Date().toISOString() },
  ] });
  await confirm(acceptedId);
  await page.getByText("流式回执", { exact: true }).waitFor();
  await page.locator(".d-public-attachments").waitFor({ state: "detached" });
  await input.fill("新的草稿");
  await attach("CCC");
  const failedRequest = page.waitForEvent("requestfailed", r => r.url().endsWith("/chat") && r.method() === "POST");
  late.resolve();
  await failedRequest;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await input.inputValue(), "新的草稿");
  assert.equal(await page.locator(".d-public-attachments").count(), 1);
  assert.equal(await page.getByText(/请检查网络后重试/).count(), 0);

  // In the opposite order, the failed attempt still owns its attachment.
  await failed(9);
  assert.equal(await input.inputValue(), "新的草稿");
  await confirm(ids[8]);
  await page.locator(".d-public-attachments").waitFor({ state: "detached" });
  assert.equal(await input.inputValue(), "");
  assert.equal(await page.getByText(/请检查网络后重试/).count(), 0);
  await attach("CCC");
  await input.fill("新的草稿");
  await failed(10);
  assert.notEqual(ids[9], ids[8], "the delayed event must acknowledge the original retry id");
  await input.fill("下一条问题");
  await confirm(ids[9]);
  await page.locator(".d-public-attachments").waitFor({ state: "detached" });
  assert.equal(await input.inputValue(), "下一条问题");
  assert.deepEqual(markers[0], ["chat-session", props.checkoutScope]);
  assert.deepEqual(markers[9], ["another-session", props.checkoutScope]);

  await attach("DDD");
  await failed(11);
  await input.fill("这份附件的新问题");
  await failed(12);
  await confirm(ids[10]);
  assert.equal(await input.inputValue(), "这份附件的新问题");
  assert.equal(await page.locator(".d-public-attachments").count(), 1);
  await page.getByText(/请检查网络后重试/).waitFor();
  await confirm(ids[11]);
  await page.locator(".d-public-attachments").waitFor({ state: "detached" });
  assert.equal(await input.inputValue(), "");

  await page.addInitScript(() => { window.guest = true; });
  await open();
  await failed(13);
  assert.deepEqual(markers[12], ["another-session", "anonymous"]);

  // Reselecting a file creates a new File object. The previous request can
  // complete while the browser is still checking whether its bytes changed.
  const retryDuringReceipt = async (bytes, id) => {
    await page.locator(".d-public-attachments button").click();
    await attach(bytes);
    await page.evaluate(() => {
      const digest = crypto.subtle.digest.bind(crypto.subtle);
      const gate = Promise.withResolvers();
      window.hashStarted = false;
      window.resumeHash = gate.resolve;
      crypto.subtle.digest = async (...args) => {
        crypto.subtle.digest = digest;
        window.hashStarted = true;
        await gate.promise;
        return digest(...args);
      };
    });
    await send.click();
    await page.waitForFunction(() => window.hashStarted);
    await confirm(id);
    await input.fill("之后键入的新问题");
    await page.evaluate(() => window.resumeHash());
    await page.waitForFunction(() => !document.querySelector(".d-public-compose-actions button[type=submit]").disabled);
    assert.equal(await input.inputValue(), "之后键入的新问题");
  };
  await retryDuringReceipt("AAA", ids[12]);
  assert.equal(ids.length, 13, "a confirmed request must not be sent again after the digest finishes");
  assert.equal(await page.locator(".d-public-attachments").count(), 0);
  await input.fill("");
  await attach("AAA");
  await failed(14);
  assert.notEqual(ids[13], ids[12], "a deliberate resend after confirmation uses a fresh id");
  drop = false;
  await retryDuringReceipt("BBB", ids[13]);
  assert.equal(ids.length, 15, "a new file must still be submitted after an unrelated confirmation");
  assert.notEqual(ids[14], ids[13]);
  await page.getByText("已收到文件", { exact: true }).waitFor();

  scope = "";
  await open();
  await send.click();
  await page.getByText(/无法核验当前会话/).waitFor();
  assert.equal(ids.length, 15, "the panel must not post an unscoped attachment after a failed history read");
});

for (const scenario of ["missing scope", "stop button", "late response after logout"]) {
  test("C018 text and task control use the displayed conversation: " + scenario, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(5000);
    const posts = [];
    const late = Promise.withResolvers();
    t.after(() => late.resolve());
    await page.route("**/*", async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== "https://delegate.test") return route.abort();
      if (url.pathname === path) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      if (url.pathname === path + "/chat/file-tasks") return route.fulfill({ json: { session: "mock", tasks: [] } });
      if (url.pathname === path + "/request-workflow") return route.fulfill({ headers: workflowHeaders, json: { preparations: [], requests: { items: [] } } });
      if (url.pathname !== path + "/chat") return route.fulfill({ status: 204 });
      if (request.method() === "GET") return route.fulfill({
        headers: scenario === "missing scope" ? {} : { "X-Delegate-Draft-Scope": "shown" },
        json: { state: "active", humanActive: false, messages: [], usage: { ...usage, serviceCreditsAvailable: 30 } },
      });
      posts.push([request.postDataJSON().message, request.headers()["x-delegate-draft-scope"], request.headers()["x-delegate-checkout-scope"]]);
      if (scenario === "late response after logout") {
        await late.promise;
        return route.fulfill({ status: 409, json: { code: "chat_scope_changed" } });
      }
      if (posts.length === 1) return route.fulfill({ status: 202, json: { status: "queued", runId: "original" } });
      return route.fulfill({ status: 409, json: { code: "chat_scope_changed" } });
    });
    await page.goto("https://delegate.test" + path);
    await page.addScriptTag({ content: bundle });
    const input = page.locator("#representative-chat-input");
    await input.fill("上一条草稿");
    const send = page.getByRole("button", { name: "发送", exact: true });
    if (scenario === "missing scope") {
      await send.click();
      await page.getByText(/无法核验当前会话/).first().waitFor();
      assert.equal(await input.inputValue(), "上一条草稿");
      assert.deepEqual(posts, []);
      return;
    }
    const submitted = page.waitForRequest(r => r.url().endsWith("/chat") && r.method() === "POST");
    await send.click();
    await submitted;
    if (scenario === "late response after logout") {
      await page.evaluate(() => window.dispatchEvent(new Event("delegate:file-logout")));
      const response = page.waitForResponse(r => r.url().endsWith("/chat") && r.status() === 409);
      late.resolve();
      await response;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await input.inputValue(), "");
      assert.equal(await page.getByText(/访客身份已变化/).count(), 0);
      assert.deepEqual(posts, [["上一条草稿", "shown", props.checkoutScope]]);
      return;
    }
    await page.getByRole("button", { name: "停止任务", exact: true }).click();
    await page.getByText(/访客身份已变化/).first().waitFor();
    assert.deepEqual(posts, [["上一条草稿", "shown", props.checkoutScope], ["/cancel original", "shown", props.checkoutScope]]);
  });
}

async function mountLiveTranscript(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(4000);
  const receipt = Promise.withResolvers();
  const nextReceipt = Promise.withResolvers();
  let sends = 0;
  t.after(() => { receipt.resolve(); nextReceipt.resolve(); });
  const initial = { state: "new", humanActive: false, messages: [], usage: { ...usage, serviceCreditsAvailable: 10 } };
  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== "https://delegate.test") return route.abort();
    if (url.pathname === path) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    if (url.pathname === path + "/chat/file-tasks") return route.fulfill({ json: { session: "mock", tasks: [] } });
    if (url.pathname === path + "/request-workflow") return route.fulfill({ headers: workflowHeaders, json: { preparations: [], requests: { items: [] } } });
    if (url.pathname !== path + "/chat") return route.abort();
    if (request.method() === "GET") return route.fulfill({ headers: { "X-Delegate-Draft-Scope": "shown" }, json: initial });
    await (++sends === 1 ? receipt : nextReceipt).promise;
    return route.fulfill({ status: 202, json: { status: "queued", runId: "original" } });
  });
  await page.addInitScript(() => {
    window.EventSource = class extends EventTarget {
      constructor(url) {
        super();
        if (url.endsWith("/chat/events")) window.conversation = this;
        if (url.includes("/chat/runs/original/events")) window.run = this;
      }
      close() {}
    };
  });
  await page.goto("https://delegate.test" + path);
  await page.addScriptTag({ content: bundle });
  await page.waitForFunction(() => window.conversation);
  const emit = async (kind, payload) => {
    await page.evaluate(({ kind, payload }) => {
      window[kind].dispatchEvent(new MessageEvent(kind, { data: JSON.stringify(payload) }));
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, { kind, payload });
  };
  const send = async () => {
    const sent = page.waitForRequest(r => r.url().endsWith("/chat") && r.method() === "POST");
    await page.locator("#representative-chat-input").fill("本地未确认提问");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await sent;
  };
  return { page, emit, initial, send, receipt, log: page.getByRole("log") };
}

test("C018 live transcript drops withdrawn history on an empty snapshot but keeps an in-flight local send", async t => {
  const { page, emit, initial, send, receipt, log } = await mountLiveTranscript(t);
  await emit("conversation", initial);
  assert.match(await log.textContent(), /你好，我是咨询顾问/);
  const active = { state: "active", humanActive: false, usage: initial.usage };
  const base = { role: "assistant", status: "sent", createdAt: new Date().toISOString() };
  await emit("conversation", { ...active, messages: [
    { ...base, id: "old", senderType: "representative", text: "已送达正文", corrected: true },
    { ...base, id: "notice", senderType: "system", text: "修正通知",
      correctionNotice: { sequence: 1, before: "撤回前", after: "撤回后", note: "已过期备注" },
      attachments: [{ id: "old-file", fileName: "旧文件", url: path + "/chat/artifacts/old-file/download" }] },
    { ...base, id: "server-user", role: "user", senderType: "audience", status: "accepted", text: "已接收旧提问" },
  ] });
  await log.getByText("查看修正详情").click();
  await emit("conversation", active); // No message list is not an empty list.
  for (const text of ["已送达正文", "已过期备注", "旧文件", "已接收旧提问"]) assert.ok((await log.textContent()).includes(text));
  await send();
  await emit("conversation", { ...active, messages: [] });
  assert.match(await log.textContent(), /本地未确认提问/);
  assert.doesNotMatch(await log.textContent(), /已送达正文|修正通知|撤回前|撤回后|已过期备注|旧文件|已接收旧提问|你好，我是/);
  assert.equal(await log.locator("a, details").count(), 0);
  receipt.resolve();
  await page.waitForFunction(() => window.run);
  await emit("conversation", { ...active, messages: [] });
  assert.doesNotMatch(await log.textContent(), /本地未确认提问/);
  // A previous task can still be awaiting approval while the next POST is in flight.
  await emit("run", { status: "waiting_approval", statusOnly: true });
  await send();
  await emit("conversation", { ...active, messages: [] });
  assert.match(await log.textContent(), /本地未确认提问/);
});

for (const statusOnly of [false, true]) {
  test("C018 live transcript " + (statusOnly ? "withholds run details after service withdrawal" : "labels a corrected run before the next history refresh"), async t => {
    const { page, emit, receipt, send, log } = await mountLiveTranscript(t);
    receipt.resolve();
    await send();
    await page.waitForFunction(() => window.run);
    await emit("run", { status: "completed", statusOnly, message: {
      id: "corrected", text: "最新更正", corrected: true, status: "sent", citations: [],
    } });
    if (statusOnly) {
      assert.match(await log.textContent(), /当前仅提供任务状态/);
      assert.doesNotMatch(await log.textContent(), /委托人已纠正|最新更正/);
    } else {
      assert.match(await log.textContent(), /最新更正/);
      assert.match(await log.textContent(), /委托人已纠正/);
    }
  });
}

test("C018 chat keeps an unverified confirmation locked until a complete workflow read", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(6000);
  const draft = { id: "draft", revision: 2, status: "draft", mode: "initial", parentId: null,
    payload: { items: [{ itemId: "one", content: "申请预约", options: [] }] } };
  const posts = [];
  let recovered = false;
  await page.route("**/*", route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== "https://delegate.test") return route.abort();
    if (url.pathname === path) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    if (url.pathname === path + "/chat" && request.method() === "GET") return route.fulfill({
      headers: { "X-Delegate-Draft-Scope": "chat-session" }, json: { state: "active", humanActive: false, messages: [], usage },
    });
    if (url.pathname === path + "/chat/file-tasks") return route.fulfill({ json: { session: "current", tasks: [] } });
    if (url.pathname === path + "/chat/events") return route.fulfill({ status: 204 });
    if (url.pathname === path + "/request-workflow") {
      if (request.method() === "POST") {
        posts.push(request.postDataJSON());
        return route.fulfill({ json: {} });
      }
      if (posts.length && !recovered) return route.fulfill({ headers: workflowHeaders, json: { requests: { items: [] } } });
      return route.fulfill({ headers: workflowHeaders, json: { preparations: [draft], requests: { items: [] } } });
    }
    return route.abort();
  });
  await page.goto("https://delegate.test" + path);
  await page.addScriptTag({ content: bundle });
  const confirm = page.getByRole("button", { name: "确认并发送申请", exact: true });
  await confirm.waitFor();
  const input = page.locator("#representative-chat-input");
  await input.fill("确认发送");
  await input.press("Enter");
  await page.getByText(/正在核对提交状态/).first().waitFor();
  await page.getByText(/请先刷新查看申请状态/).first().waitFor();
  assert.equal(await input.inputValue(), "确认发送");
  assert.equal(await confirm.count(), 0);
  recovered = true;
  await confirm.waitFor();
  assert.deepEqual(posts, [{ operation: "confirm", id: draft.id, revision: draft.revision, text: "确认发送" }]);
});

for (const scenario of ["initial read", "poll", "write", "401", "logout"]) {
  test(`C018 chat discards the old request after visitor change during ${scenario}`, async t => {
    const page = await browser.newPage();
    t.after(() => page.close());
    page.setDefaultTimeout(6500);
    let switched = scenario === "initial read";
    const writes = [];
    const draft = content => ({ id: "draft", revision: 2, status: "draft", mode: "initial", parentId: null,
      payload: { items: [{ itemId: "one", content, options: [] }] } });
    const other = { "X-Delegate-Checkout-Scope": "another-visitor", "X-Delegate-Draft-Scope": "another-session" };
    await page.route("**/*", route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== "https://delegate.test") return route.abort();
      if (url.pathname === path) return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      if (url.pathname === path + "/chat") return route.fulfill({
        headers: workflowHeaders, json: { state: "active", humanActive: false, messages: [], usage },
      });
      if (url.pathname === path + "/chat/file-tasks") return route.fulfill({ json: { session: "current", tasks: [] } });
      if (url.pathname === path + "/chat/events") return route.fulfill({ status: 204 });
      if (url.pathname !== path + "/request-workflow") return route.abort();
      if (request.method() === "POST") {
        const headers = request.headers();
        writes.push([headers["x-delegate-checkout-scope"], headers["x-delegate-draft-scope"]]);
        return route.fulfill({ status: 403, json: { error: "visitor_session_changed" } });
      }
      if (switched && scenario === "401") return route.fulfill({ status: 401, json: { error: "authentication_required" } });
      // Even a stale 200 for a new account must never be installed in this tab.
      return route.fulfill({ headers: switched ? other : workflowHeaders,
        json: { preparations: [draft(switched ? "另一位访客的申请" : "原访客的申请")], requests: { items: [] } } });
    });
    await page.goto("https://delegate.test" + path);
    await page.addScriptTag({ content: bundle });
    if (scenario === "initial read") {
      await page.getByText("当前账号无权继续这条申请。", { exact: true }).waitFor();
      assert.equal(await page.getByText("另一位访客的申请", { exact: true }).count(), 0);
      return;
    }
    await page.getByText("原访客的申请", { exact: true }).waitFor();
    await page.getByRole("button", { name: "修改草稿" }).click();
    const edit = page.locator(".representative-request-prompt textarea");
    await edit.fill("未提交的个人信息");
    switched = true;
    if (scenario === "write") await page.locator(".representative-request-prompt .sr-primary").click();
    if (scenario === "logout") await page.evaluate(() => window.dispatchEvent(new Event("delegate:file-logout")));
    await edit.waitFor({ state: "detached" });
    if (scenario === "401" || scenario === "logout") await page.getByRole("link", { name: /重新登录后继续/ }).waitFor();
    assert.equal(await page.getByText(/另一位访客的申请|原访客的申请/).count(), 0);
    assert.equal(await page.getByRole("button", { name: "确认并发送申请" }).count(), 0);
    const input = page.locator("#representative-chat-input");
    await input.fill("确认发送");
    await input.press("Enter");
    assert.equal(await input.inputValue(), "确认发送");
    assert.deepEqual(writes, scenario === "write" ? [["page-visitor", "chat-session"]] : []);
  });
}

test("visitor request history conflicts wait for refresh and never reopen the previous visitor's form", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  let conflicts = true;
  let reads = 0;
  let visitor = "a";
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== "https://delegate.test") return route.abort();
    if (url.pathname === path + "/requests") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    if (url.pathname === path + "/chat") {
      reads++;
      return conflicts ? route.fulfill({ status: 409, json: { code: "chat_scope_changed" } })
        : route.fulfill({ json: { messages: [] } });
    }
    if (url.pathname !== path + "/request-workflow") return route.abort();
    return route.fulfill({ headers: { "X-Delegate-Checkout-Scope": visitor, "X-Delegate-Draft-Scope": "browser-" + visitor },
      json: { preparations: [], requests: { items: [] } } });
  });
  await page.goto("https://delegate.test" + path + "/requests");
  await page.addScriptTag({ content: bundle });
  await page.getByRole("alert").waitFor();
  const input = page.locator("#sr-chat");
  await page.waitForTimeout(450);
  assert.equal(reads, 1, "a conflict must not restart the initial read in a loop");
  assert.equal(await input.count(), 0);
  conflicts = false;
  const refresh = page.getByRole("button", { name: "刷新状态" });
  await refresh.click();
  await input.fill("private draft");
  await refresh.click();
  await page.waitForFunction(() => document.querySelector("#sr-chat")?.value === "private draft");
  visitor = "b";
  await refresh.click();
  await page.waitForFunction(() => document.querySelector("#sr-chat")?.value === "");
});

test("visitor request form stays closed until the first verified workflow and keeps input on a transient failure", async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  let unavailable = true;
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== "https://delegate.test") return route.abort();
    if (url.pathname === path + "/requests") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    if (url.pathname === path + "/chat") return route.fulfill({ json: { messages: [] } });
    if (url.pathname !== path + "/request-workflow") return route.abort();
    return unavailable ? route.fulfill({ status: 503, json: { error: "request_workflow_unavailable" } })
      : route.fulfill({ headers: { "X-Delegate-Checkout-Scope": "page-visitor", "X-Delegate-Draft-Scope": "chat-session" },
        json: { preparations: [], requests: { items: [] } } });
  });
  await page.goto("https://delegate.test" + path + "/requests");
  await page.addScriptTag({ content: bundle });
  await page.getByRole("alert").waitFor();
  const text = page.locator("#sr-chat");
  assert.equal(await text.count(), 0);
  unavailable = false;
  const refresh = page.getByRole("button", { name: "刷新状态" });
  await refresh.click();
  await text.fill("只属于访客 A 的文字");
  await page.getByRole("alert").waitFor({ state: "detached" });
  unavailable = true;
  await refresh.click();
  await page.getByRole("alert").waitFor();
  assert.equal(await text.inputValue(), "只属于访客 A 的文字");
});
