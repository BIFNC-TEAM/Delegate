// Run through c018-flow-http.mts --inbox. The two browser profiles use separate
// proof-bound Web IDs on the same synthetic registered account.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { prisma } from "../../packages/web-data/src/prisma";
import { DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE, signDelegateAuthSession } from "../../packages/web-data/src/auth-session";
import { registeredRequestVisitor } from "../../packages/web-data/tests/c008-postgres-fixture";

const question = "培训计划安排多少人参加？";
const answer = "我们计划安排十二人参加";
const initial = "团队培训可以给八折报价吗？";
const unrelated = "想预约下周六线下见面";
const updated = "十二人团队培训申请八折报价";
type RequestPrompt = { question?: string; businessHistory?: unknown; ownerQuestion?: string; actualReply?: { text: string } };
export function requestModelFixture() {
  const prompts: RequestPrompt[] = [];
  return { prompts, reply(input: RequestPrompt) {
    prompts.push(input);
    if (input.question) return { options: ["十人", "二十人"] };
    return { turns: [{ speaker: "visitor", text: initial }, { speaker: "owner", text: input.ownerQuestion },
      { speaker: "visitor", text: input.actualReply?.text }], summary: updated };
  } };
}

async function api(url: string, cookie: string, expected: number, body?: object, method = body ? "POST" : "GET") {
  const response = await fetch(url, { method, signal: AbortSignal.timeout(60_000),
    headers: { cookie, origin: new URL(url).origin, "content-type": "application/json" },
    ...(body && { body: JSON.stringify(body) }) });
  const op = new URL(url).pathname.split("/").pop();
  console.log(method, op, response.status);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/, method + " " + op + " expected JSON");
  const result = await response.json();
  assert.equal(response.status, expected, op + " " + (result.error ?? response.status));
  return result;
}

type Visitor = Awaited<ReturnType<typeof registeredRequestVisitor>>;
export async function verifyInbox({ web, reps, rep, ownerLogin, secret, model }: {
  web: string; reps: string; rep: { slug: string; id: string }; ownerLogin: string;
  secret: string; model: ReturnType<typeof requestModelFixture>;
}) {
  const one = await registeredRequestVisitor(rep);
  const stranger = await registeredRequestVisitor(rep);
  const webId = randomUUID();
  await prisma.audienceIdentity.create({ data: { audienceKey: "web:" + webId,
    status: "MERGED", mergedIntoId: one.audience.id } });
  const now = Math.floor(Date.now() / 1000);
  const session = (v: Visitor, audienceId: string = v.audienceId) => signDelegateAuthSession({
    actor: "audience", provider: "logto", version: 1, issuedAt: now - 1, expiresAt: now + 1200,
    issuer: "https://synthetic.invalid", subject: v.audienceId, audienceId, audienceIdentityId: v.audience.id,
  }, secret);
  const cookie = (v: Visitor, audienceId?: string) => DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE + "=" + session(v, audienceId);
  const visitorPage = reps + "/reps/" + rep.slug;
  const workflow = visitorPage + "/request-workflow";
  const dashboard = web + "/api/dashboard/representatives/" + rep.slug;
  const ownerWorkflow = dashboard + "/request-workflow";
  const inbox = dashboard + "/conversations";
  const conversationId = one.context.conversationId;
  const detail = inbox + "/" + conversationId;
  const owner = (body: object, expected = 200) => api(ownerWorkflow, ownerLogin, expected, body);
  const first = cookie(one), second = cookie(one, webId), other = cookie(stranger);
  const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, executablePath: process.env.HANDOFF_CHROMIUM_PATH });
  try {
    async function visit(id: string, pausePolling = false) {
      const context = await browser.newContext({ locale: "zh-CN" });
      await context.route("**/*", (route: { request(): { url(): string }; continue(): Promise<void>; abort(): Promise<void> }) => new URL(route.request().url()).origin === reps ? route.continue() : route.abort());
      await context.addCookies([{ name: DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE, value: session(one, id), url: reps, httpOnly: true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(15_000);
      // Model a background tab without freezing React or browser network events.
      if (pausePolling) await page.addInitScript(() => {
        Object.defineProperty(document, "visibilityState", { get: () => "hidden" });
      });
      const result = await page.goto(visitorPage + "/requests?lang=zh", { timeout: 60_000, waitUntil: "domcontentloaded" });
      assert.equal(result?.status(), 200);
      await page.getByRole("tab", { name: /申请记录/ }).waitFor();
      if (pausePolling) await page.locator("#sr-chat").waitFor();
      return page;
    }
    const a = await visit(one.audienceId);
    const form = { operation: "form", key: randomUUID(), items: [
      { content: initial, ruleIds: ["discount"], options: [] },
      { content: unrelated, ruleIds: ["appointment"], options: [] },
    ] };
    const submit = await a.evaluate(async ({ workflow, form }: { workflow: string; form: object }) => {
      const response = await fetch(workflow, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(form) });
      return { status: response.status, data: await response.json() };
    }, { workflow, form });
    assert.equal(submit.status, 200, submit.data.error);
    const [root, untouched] = submit.data.results.map((r: { request: { id: string } }) => r.request.id);
    assert(root && untouched && root !== untouched);
    const requests = () => prisma.serviceRequest.findMany({ where: { representativeId: rep.id } });
    const secondBefore = await prisma.serviceRequest.findUniqueOrThrow({ where: { id: untouched } });
    const replay = await api(workflow, first, 200, form);
    assert.deepEqual(replay.results.map((r: { request: { id: string } }) => r.request.id), [root, untouched]);
    await api(workflow, first, 409, { ...form, items: [form.items[0]] });
    assert.equal((await requests()).length, 2);
    assert.equal((await api(inbox, ownerLogin, 200)).pending.length, 2);
    const preview = { operation: "preview", key: randomUUID(), parentId: root, text: question };
    const proposal = await owner(preview);
    assert.equal((await owner(preview)).id, proposal.id);
    assert(!JSON.stringify(await api(workflow, first, 200)).includes(question));
    const ask = { operation: "confirm", id: proposal.id, revision: proposal.revision };
    const [q, qReplay] = await Promise.all([owner(ask), owner(ask)]);
    assert.equal(q.id, qReplay.id);
    assert.equal(q.parentId, root);
    await owner({ ...preview, key: randomUUID() }, 409);
    await a.getByRole("tab", { name: /申请记录/ }).click();
    await a.getByRole("button", { name: new RegExp(question) }).first().waitFor();
    // A different tab changes the signed-in account while A has a selected
    // request and unsent text. Exercise a manual refresh and a write before
    // the next poll. All HTTP calls are real.
    for (const method of ["GET", "POST"]) {
      const page = await visit(one.audienceId, true);
      const records = page.getByRole("tab", { name: /申请记录/ });
      await records.click();
      const selected = page.waitForResponse(workflow + "?id=" + q.id);
      await page.locator(".sr-request-list button").filter({ hasText: question }).click();
      const detailResponse = await selected;
      assert.equal(detailResponse.status(), 200);
      const account = detailResponse.headers()["x-delegate-checkout-scope"];
      const draft = detailResponse.headers()["x-delegate-draft-scope"];
      assert(account && draft, "selection must read a scoped workflow snapshot");
      await page.getByRole("tab", { name: "与代表对话" }).click();
      const privateText = "只属于原访客的未发送申请" + randomUUID();
      await page.locator("#sr-chat").fill(privateText);
      await page.context().addCookies([{ name: DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE, value: session(stranger), url: reps, httpOnly: true }]);
      const stale = page.waitForResponse((r: { url(): string; request(): { method(): string } }) =>
        r.url() === workflow && r.request().method() === method);
      const recovered = page.waitForResponse((r: { url(): string; status(): number; request(): { method(): string } }) =>
        r.url() === workflow && r.request().method() === "GET" && r.status() === 200);
      await page.getByRole("button", { name: method === "GET" ? "刷新状态" : "让代表准备申请", exact: true }).click();
      const rejected = await stale;
      assert.equal(rejected.status(), 403);
      assert.equal(rejected.request().headers()["x-delegate-checkout-scope"], account);
      assert.equal(rejected.request().headers()["x-delegate-draft-scope"], draft);
      if (method === "POST") assert.equal(rejected.request().postDataJSON().text, privateText);
      const freshRead = await recovered;
      assert.notEqual(freshRead.headers()["x-delegate-checkout-scope"], account);
      assert.equal((await freshRead.json()).conversationId, stranger.context.conversationId);
      console.log("Visitor switch rejected stale", method, "and loaded the new visitor");
      await page.locator("#sr-chat").waitFor();
      assert.equal(await page.locator("#sr-chat").inputValue(), "");
      assert(!((await page.locator(".sr-workbench").innerText()).includes(question)));
      await records.click();
      await page.getByText("还没有正式提交的申请。", { exact: true }).waitFor();
      assert.equal(await page.locator(".sr-request-list button").count(), 0);
      // Remounting aborts obsolete reads. Check the refusal body on a separate
      // request instead of waiting for Chromium to finish an aborted response.
      const staleHeaders = {
        cookie: other, "X-Delegate-Checkout-Scope": account, "X-Delegate-Draft-Scope": draft,
      };
      const staleSelection = await fetch(workflow + "?id=" + q.id, { headers: staleHeaders, signal: AbortSignal.timeout(15_000) });
      assert.equal(staleSelection.status, 403);
      assert.equal((await staleSelection.json()).error, "request_scope_changed");
      const staleHistory = await fetch(visitorPage + "/chat", { headers: staleHeaders, signal: AbortSignal.timeout(15_000) });
      assert.equal(staleHistory.status, 409);
      assert.equal((await staleHistory.json()).code, "chat_scope_changed");
      assert.equal(await prisma.message.count({ where: { text: privateText } }), 0);
      await page.context().close();
    }
    console.log("Visitor switch cleared the selected request and unsent text on both refresh and submit");
    const b = await visit(webId);
    const fresh = await api(workflow, second, 200);
    assert.equal(fresh.conversationId, null);
    assert.deepEqual(fresh.preparations, []);
    assert(fresh.requests.items.some((item: { id: string }) => item.id === q.id));
    const attempt = { operation: "preview", parentId: q.id, selectedOptionId: "other", key: randomUUID(), text: answer };
    await api(workflow, "", 401, attempt);
    await api(workflow, other, 404, attempt);
    assert(!JSON.stringify(await api(workflow, other, 200)).includes(question));
    await b.getByRole("tab", { name: /申请记录/ }).click();
    await b.locator(".sr-request-list button").filter({ hasText: question }).click();
    await b.locator(".sr-detail button[data-action=other]").click();
    await b.getByLabel("请填写你的补充信息").fill(answer);
    const capture = (operation: string) => b.waitForResponse((r: {
      url(): string; request(): { method(): string; postDataJSON(): { operation?: string } };
    }) => r.url() === workflow && r.request().method() === "POST"
      && r.request().postDataJSON().operation === operation, { timeout: 30_000 });
    const draftResponse = capture("preview");
    await b.getByRole("button", { name: "生成草稿，检查后发送" }).click();
    const response = await draftResponse;
    const draft = await response.json();
    assert.equal(response.status(), 200, draft.error);
    assert.equal(draft.parentId, q.id);
    const browserState = await api(workflow, second, 200);
    assert(browserState.conversationId && browserState.conversationId !== conversationId);
    assert(browserState.preparations.some((p: { id: string }) => p.id === draft.id));
    assert(!JSON.stringify(await api(workflow, first, 200)).includes(draft.id));
    assert(!JSON.stringify(await api(ownerWorkflow, ownerLogin, 200)).includes(answer));
    assert.deepEqual(await api(inbox + "?messageQuery=" + encodeURIComponent(answer), ownerLogin, 200), []);
    const confirm = { operation: "confirm", id: draft.id, revision: draft.revision };
    await api(workflow, first, 404, confirm);
    await api(workflow, other, 404, confirm);
    await api(workflow, second, 409, { ...confirm, revision: draft.revision + 1 });
    await b.getByRole("button", { name: /返回对话，继续/ }).click();
    const submitResponse = capture("confirm");
    await b.getByRole("button", { name: "确认并发送申请" }).click();
    const accepted = await submitResponse;
    const child = await accepted.json();
    assert.equal(accepted.status(), 200, child.error);
    assert.equal(child.conversationId, conversationId);
    assert.equal(child.parentId, q.id);
    assert.equal((await api(workflow, second, 200, confirm)).id, child.id);
    await api(workflow, first, 409, attempt);
    const chain = (await api(workflow + "?id=" + q.id, first, 200)).requests.items;
    assert.deepEqual(chain.map((r: { id: string }) => r.id), [root, q.id, child.id]);
    assert.equal((await requests()).length, 4);
    assert.deepEqual(await prisma.serviceRequest.findUnique({ where: { id: untouched } }), secondBefore);
    const list = await api(inbox, ownerLogin, 200);
    assert.deepEqual(list.pending.map((p: { id: string }) => p.id).sort(), ["service:" + untouched, "service:" + child.id].sort());
    assert.equal(model.prompts.length, 2);
    assert.equal(model.prompts[1]?.actualReply?.text, answer);
    assert(!JSON.stringify(model.prompts).includes(unrelated));
    assert.equal(await prisma.generationRun.count(), 0);
    assert.equal(await prisma.agentUsageCharge.count(), 0);
    assert.equal(await prisma.handoffEntitlementLedgerEntry.count(), 0);
    console.log("Two browser profiles, two requests, one confirmed answer and no duplicate charges verified");
  } finally {
    await browser.close();
  }
  await verifyFeedback({ inbox, detail, ownerLogin, visitorPage, first, other, one });
}

async function verifyFeedback({ inbox, detail, ownerLogin, visitorPage, first, other, one }: {
  inbox: string; detail: string; ownerLogin: string; visitorPage: string; first: string; other: string; one: Visitor;
}) {
  const conversationId = one.context.conversationId;
  const episode = await prisma.conversationEpisode.findFirstOrThrow({ where: { conversationId } });
  const target = await prisma.message.create({ data: { conversationId, episodeId: episode.id, senderType: "REPRESENTATIVE",
    deliveryStatus: "SENT", text: "资料可保留六天" } });
  const action = (body: object, expected = 200) => api(detail + "/inbox-actions", ownerLogin, expected, body);
  const history = (login = first) => api(visitorPage + "/chat", login, 200);
  const suggestion = { action: "suggestion", requestKey: randomUUID(), messageId: target.id,
    revision: 0, text: "内部修改方向", note: "仅内部可见的建议" };
  const correction = { ...suggestion, action: "correction", requestKey: randomUUID(), text: "资料可保留七天", note: "" };
  await action(suggestion);
  const [r1, r2] = await Promise.all([action(correction), action(correction)]);
  assert.equal(r1.id, r2.id);
  await action({ ...correction, requestKey: randomUUID(), text: "来自旧页面的修改" }, 409);
  await action({ ...correction, text: "相同请求号不同内容" }, 409);
  const own = JSON.stringify(await history());
  assert(own.includes(correction.text));
  assert(!own.includes(suggestion.note) && !own.includes(suggestion.text));
  assert(!JSON.stringify(await history(other)).includes(correction.text));
  assert(JSON.stringify(await api(detail, ownerLogin, 200)).includes(suggestion.note));
  assert.deepEqual(await api(inbox + "?messageQuery=" + encodeURIComponent(correction.text), ownerLogin, 200), [conversationId]);
  assert.deepEqual(await api(inbox + "?messageQuery=" + encodeURIComponent(suggestion.note), ownerLogin, 200), []);
  const lead = await prisma.lead.findFirstOrThrow({ where: { conversationId, source: "访客消息" } });
  const promote = { action: "promote", leadId: lead.id };
  const [t1, t2] = await Promise.all([action(promote), action(promote)]);
  assert.equal(t1.id, t2.id);
  const task = { action: "finish_lead", taskId: t1.id };
  await action(task, 409);
  // A commercial lead cannot bypass the package gate. Exercise free reception
  // separately with an explicit fixture change, without altering any entitlement.
  await api(detail, ownerLogin, 409, { action: "assign" }, "PATCH");
  await prisma.representative.update({ where: { id: one.context.actor.representativeId }, data: { handoffAccessMode: "FREE" } });
  const assign = () => api(detail, ownerLogin, 200, { action: "assign" }, "PATCH");
  await Promise.all([assign(), assign()]);
  await action(task, 409);
  const manual = { kind: "reply", clientMessageId: randomUUID(), text: "已收到你的培训咨询" };
  const send = () => api(detail, ownerLogin, 201, manual);
  await Promise.all([send(), send()]);
  assert.equal((await history()).messages.filter((m: { text: string }) => m.text === manual.text).length, 1);
  assert.equal((await action(task)).id, t1.id);
  assert.equal((await action(task)).id, t1.id);
  await api(detail, ownerLogin, 200, { action: "return_to_ai" }, "PATCH");
  assert.equal((await history()).messages.filter((m: { text: string }) => m.text === manual.text).length, 1);
  console.log("Feedback privacy, lead completion, takeover, Web reply and handback verified");
}
