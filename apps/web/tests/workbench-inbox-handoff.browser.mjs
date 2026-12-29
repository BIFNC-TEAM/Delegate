// Mount both inboxes against intercepted HTTP. The task list and the detail
// may be refreshed independently, so a task can outlive its application.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
const { build } = createRequire(new URL("../../auth-experience/package.json", import.meta.url))("esbuild");
const base = "/api/dashboard/representatives/1234567/conversations";
let browser, bundle;
before(async () => {
  const result = await build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import { WorkbenchInbox } from "./app/dashboard/workbench-inbox";
        import { InboxThread } from "./app/dashboard/workbench-inbox-thread";
        import { DashboardInbox } from "./app/dashboard/dashboard-inbox";
        const { base, legacy, detail, task } = window.fixture;
        const noop = () => {};
        const snapshot = { representative: { displayName:"测试", timeZone:"Asia/Shanghai" },
          metrics:{}, conversations:[], pending:[], leads:[] };
        createRoot(document.getElementById("root")).render(window.fixture.inbox
          ? <WorkbenchInbox initial={window.fixture.inbox} initialDetail={null} ownerId="owner" locale="zh" />
          : legacy
          ? <DashboardInbox activeSlug="1234567" locale="zh" initialSnapshot={snapshot} initialDetail={detail} />
          : <InboxThread base={base} contact={{id:"c", contactName:"访客", channel:"web"}}
              zone="Asia/Shanghai" locale="zh" initial={null} ownerId="owner" revision={0} refresh={noop}
              draft={undefined} onEdit={noop} onSent={noop} pending={task ? [task] : []} handled={[]} mobileOpen markRead={false}
              selectedTask={task?.id} onBack={noop} onTask={noop} onConversation={noop} />);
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

test("refreshes search results when the inbox changes and clears them after a failed retry", async t => {
  const page = await browser.newPage({ viewport: { width: 390, height: 700 } });
  t.after(() => page.close());
  page.setDefaultTimeout(8000);
  const inbox = { representative: { slug: "1234567", displayName: "测试", timeZone: "Asia/Shanghai" },
    metrics: { unread: 0, pending: 0 }, pending: [], leads: [], conversations: [{
      id: "c", contactName: "访客", channel: "web", lastMessage: "最近的消息",
      lastMessageAt: "2026-12-28T00:00:00Z", lastSenderType: "audience", unreadCount: 0,
    }] };
  let polls = 0, hits = true, fail = false;
  await page.route("**/*", route => {
    const r = route.request(), url = new URL(r.url());
    if (r.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div>' });
    if (url.pathname === base + "/c") return route.fulfill({ json: {
      id: "c", contact: { displayName: "访客" }, episode: { status: "active" }, messages: [], runs: [], notes: [],
    } });
    if (url.pathname !== base) return route.abort();
    if (url.searchParams.has("messageQuery")) return fail
      ? route.fulfill({ status: 500, json: {} }) : route.fulfill({ json: hits ? ["c"] : [] });
    polls++;
    return route.fulfill({ json: inbox });
  });
  await page.goto("https://dashboard.test/");
  await page.evaluate(inbox => { window.fixture = { inbox }; }, inbox);
  await page.addScriptTag({ content: bundle });
  const input = page.getByLabel("搜索用户或消息");
  const match = page.locator(".d-inbox-contact-preview");
  await input.fill("历史唯一词");
  await match.waitFor({ state: "hidden" });
  await match.waitFor();
  await match.click();
  const thread = await page.getByRole("region", { name: "访客的会话" }).elementHandle();
  // A poll that still matches must not remount the open editor.
  await page.waitForResponse(r => r.url().includes("messageQuery=") && polls >= 2);
  const stayedOpen = await thread.evaluate(element => element.isConnected);
  hits = false;
  await page.waitForResponse(r => r.url().includes("messageQuery=") && polls >= 3);
  await page.getByText("没有符合条件的会话").waitFor();
  assert.deepEqual([stayedOpen, await page.locator(".d-inbox-workspace").getAttribute("data-detail")],
    [true, "closed"]);
  hits = true;
  await input.fill("另一次搜索");
  await match.waitFor();
  fail = true;
  await input.fill("");
  await input.fill("另一次搜索");
  await page.getByText("历史消息搜索失败，请重试。").waitFor();
  assert.equal(await match.count(), 0);
});

async function click(t, name, { legacy, human, resolved, task, activeHandoffId }) {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(4000);
  const detail = {
    id: "c", contact: { displayName: "访客" }, episode: { status: resolved ? "resolved" : "active" },
    ...(human ? { assignment: { operatorId: "owner", operatorName: "Owner" } } : {}),
    activeHandoffId, messages: [], runs: [], notes: [],
  };
  const writes = [];
  await page.route("**/*", route => {
    const request = route.request();
    if (request.isNavigationRequest()) return route.fulfill({ contentType: "text/html", body: '<meta charset="utf-8"><div id="root"></div>' });
    if (new URL(request.url()).pathname !== base + "/c") return route.abort();
    if (request.method() === "GET") return route.fulfill({ json: detail });
    writes.push({ method: request.method(), body: request.postDataJSON() });
    return route.fulfill({ status: 409, json: { error: "申请已变化，请刷新。" } });
  });
  await page.goto("https://dashboard.test/");
  await page.evaluate(fixture => { window.fixture = fixture; }, { base, legacy, detail, task });
  await page.addScriptTag({ content: bundle });
  await page.getByRole("button", { name, exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "申请已变化" }).waitFor();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].method, "PATCH");
  return writes[0].body;
}

for (const [legacy, name, action] of [
  [false, "人工接管", "assign"], [false, "交还对外代理", "return_to_ai"],
  [true, "人工接管", "assign"], [true, "归还 AI", "return_to_ai"],
  [true, "解决", "resolve"], [true, "重新打开", "reopen"],
]) {
  test((legacy ? "legacy" : "workbench") + " binds " + action + " to the displayed detail", async t => {
    const body = await click(t, name, { legacy, human: action === "return_to_ai", resolved: action === "reopen", activeHandoffId: "viewed" });
    assert.deepEqual(body, { action, handoffId: "viewed" });
  });
}

const task = { id: "older", kind: "handoff", status: "open", summary: "申请人工",
  createdAt: "2026-01-01T00:00:00Z", directHandoff: true };
test("a handoff card keeps its own request when detail polling finds a newer one", async t => {
  const body = await click(t, "接管会话", { task, activeHandoffId: "newer" });
  assert.deepEqual(body, { action: "assign", handoffId: "older" });
});

test("returning from a selected handoff does not release a newer one", async t => {
  const body = await click(t, "交还对外代理", { task: { ...task, status: "accepted" }, activeHandoffId: "newer", human: true });
  assert.deepEqual(body, { action: "return_to_ai", handoffId: "older" });
});

test("an approval is not a handoff receipt", async t => {
  const approval = { ...task, id: "approval", kind: "approval", directHandoff: false };
  const body = await click(t, "先接管沟通", { task: approval, activeHandoffId: "viewed" });
  assert.deepEqual(body, { action: "assign", handoffId: "viewed" });
});

test("a legacy handoff card never targets a newer direct request", async t => {
  const body = await click(t, "接管会话", { task: { ...task, directHandoff: false }, activeHandoffId: "newer" });
  assert.deepEqual(body, { action: "assign" });
});

test("completing a historical task still references the selected task", async t => {
  const body = await click(t, "标记已处理", { task: { ...task, status: "closed" }, activeHandoffId: "newer", human: true });
  assert.deepEqual(body, { action: "complete_handoff", handoffId: "older" });
});

async function mountInbox(t, { mobile = false, reply } = {}) {
  const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 780 } : { width: 1240, height: 840 } });
  t.after(() => page.close());
  page.setDefaultTimeout(8000);
  const conversations = ["甲", "乙"].map((name, index) => ({
    id: index === 0 ? "a" : "b", contactName: "访客" + name, channel: "web", lastMessage: "上一条消息",
    lastMessageAt: task.createdAt, lastSenderType: "audience", unreadCount: 0,
    ...(!mobile || index === 1 ? { assignedOperatorName: "Owner" } : {}),
  }));
  const inbox = {
    representative: { slug: "1234567", displayName: "测试", timeZone: "Asia/Shanghai" },
    metrics: { unread: 0, pending: mobile ? 2 : 0 }, conversations, leads: [],
    pending: mobile ? conversations.map(c => ({
      ...task, id: "request-" + c.id, conversationId: c.id, contactName: c.contactName,
      status: c.assignedOperatorName ? "accepted" : "open",
    })) : [],
  };
  await page.route("**/*", route => {
    const request = route.request(), url = new URL(request.url());
    if (request.isNavigationRequest()) return route.fulfill({ contentType: "text/html",
      body: '<meta charset="utf-8"><div id="root" class="representative-workbench"></div>' });
    if (url.pathname === base) return route.fulfill({ json: inbox });
    const contact = conversations.find(c => url.pathname === base + "/" + c.id);
    if (!contact) return route.abort();
    if (request.method() === "POST" && reply) return reply(route, contact.id);
    if (request.method() !== "GET") return route.abort();
    return route.fulfill({ json: {
      id: contact.id, contact: { displayName: contact.contactName }, episode: { status: "active" },
      ...(contact.assignedOperatorName ? { assignment: { operatorId: "owner", operatorName: "Owner" } } : {}),
      messages: [], runs: [], notes: [],
    } });
  });
  await page.goto("https://dashboard.test/");
  await page.evaluate(inbox => { window.fixture = { inbox }; }, inbox);
  if (mobile) await page.addStyleTag({ path: fileURLToPath(new URL("../app/dashboard/workbench-inbox.css", import.meta.url)) });
  await page.addScriptTag({ content: bundle });
  const choose = async name => {
    await page.locator(".d-inbox-contact").filter({ hasText: "访客" + name }).click();
    await page.getByRole("region", { name: "访客" + name + "的会话" }).waitFor();
  };
  return { page, inbox, choose };
}

for (const next of ["另一条回复", "原回复", null]) {
  test("C018 delayed reply after remount with " + (next ?? "unchanged draft"), async t => {
    const gate = Promise.withResolvers();
    t.after(() => gate.resolve());
    const writes = [];
    const { page, choose } = await mountInbox(t, { reply: async (route, id) => {
      writes.push({ id, ...route.request().postDataJSON() });
      if (writes.length === 1) await gate.promise;
      else if (writes.length === 2) return route.fulfill({ status: 500, json: { error: "回复失败" } });
      return route.fulfill({ status: 201, json: { message: { id: "sent" } } });
    } });
    const editor = page.getByLabel("以本人身份回复");
    const send = page.getByRole("button", { name: "发送", exact: true });
    await choose("甲");
    await editor.fill("原回复");
    const posted = page.waitForRequest(r => r.method() === "POST");
    await send.evaluate(button => { button.click(); button.click(); });
    await posted;
    await choose("乙");
    await editor.fill("乙的草稿");
    await choose("甲");
    assert.equal(await editor.inputValue(), "原回复");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].id, "a");
    assert.ok(writes[0].clientMessageId);
    if (next) {
      await editor.fill("正在改写");
      await editor.fill(next);
      // Observe the new draft's key before the delayed receipt. A later
      // retry must use the exact same key, even for identical text.
      await send.click();
      await page.getByRole("alert").filter({ hasText: "回复失败" }).waitFor();
      assert.equal(writes[1].id, "a");
      assert.equal(writes[1].text, next);
      assert.ok(writes[1].clientMessageId);
      assert.notEqual(writes[1].clientMessageId, writes[0].clientMessageId);
    }
    const refreshed = page.waitForResponse(r => r.url().includes("?poll=1"));
    gate.resolve();
    await refreshed;
    assert.equal(await editor.inputValue(), next ?? "");
    await choose("乙");
    assert.equal(await editor.inputValue(), "乙的草稿");
    await choose("甲");
    assert.equal(await editor.inputValue(), next ?? "");
    if (!next) return;
    await send.click();
    await page.waitForFunction(() => document.querySelector("#workbench-inbox-reply")?.value === "");
    assert.equal(writes.length, 3);
    assert.deepEqual(writes[2], writes[1]);
  });
}

for (const change of ["completion", "filter"]) {
  test("C018 mobile pending detail returns to the list on " + change, async t => {
    const { page, inbox, choose } = await mountInbox(t, { mobile: true });
    await page.getByRole("navigation", { name: "会话视图" }).getByRole("button", { name: /待处理/ }).click();
    await choose("甲");
    const list = page.getByRole("complementary", { name: "会话列表" });
    const takeover = page.getByRole("button", { name: "接管会话", exact: true });
    await takeover.waitFor();
    assert.equal(await list.isVisible(), false);
    if (change === "completion") {
      inbox.handled = [inbox.pending.shift()];
      inbox.metrics.pending = 1;
      await page.waitForResponse(r => r.url().includes("?poll=1"));
    } else {
      await page.getByLabel("筛选会话").selectOption("human");
    }
    await list.waitFor();
    assert.equal(await takeover.count(), 0);
    assert.equal(await list.locator(".d-inbox-contact").count(), 1);
    await choose("乙");
    await page.getByRole("button", { name: "标记已处理" }).waitFor();
  });
}
