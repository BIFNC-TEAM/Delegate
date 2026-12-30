// Run only on a migrated disposable database. Model traffic is served by the local stub.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

async function main() {
  const db = new URL(process.env.DATABASE_URL || "");
  assert.equal(db.hostname, "127.0.0.1");
  assert.equal(db.pathname, "/c018_flow_http_test");
  assert.equal(process.env.DELEGATE_WORKBENCH_PUBLICATION, "true");
  const secret = randomBytes(32).toString("hex");
  type Prompt = { representative?: { name: string; description: string }; sources: { id: string; text: string }[]; count: number };
  const prompts: Prompt[] = [];
  const attachmentTest = process.argv.includes("--attachments")
    ? await (await import("./c018-attachment-http.mts")).attachmentFixture() : null;
  // The artifact client reads its endpoint at first import. Pin the disposable
  // store before loading any application module, including indirect imports.
  if (attachmentTest) Object.assign(process.env, attachmentTest.env);
  const { requestModelFixture, verifyInbox } = await import("./c018-inbox-http.mts");
  const { DELEGATE_OWNER_AUTH_SESSION_COOKIE, DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE,
    signDelegateAuthSession } = await import("../../packages/web-data/src/auth-session");
  const { createRepresentative, getRepresentativeSetupSnapshot, saveRepresentativeChannelDraft } = await import("../../packages/web-data/src/representative-setup");
  const { prisma } = await import("../../packages/web-data/src/prisma");
  const { publishWorkbenchRelease } = await import("../../packages/web-data/tests/workbench-release-fixture");
  const { registeredRequestVisitor } = await import("../../packages/web-data/tests/c008-postgres-fixture");
  const { setServiceBoundaryDraft } = await import("../../packages/web-data/src/service-requests");
  const { prepareInitialRequestTool, publishConfirmedInitial } = await import("../../packages/web-data/src/service-request-preparations");
  const plazaTest = process.argv.includes("--plaza")
    ? (await import("./c018-plaza-http.mts")).plazaFixture() : null;
  const inboxModel = process.argv.includes("--inbox") ? requestModelFixture() : null;
  let outcome: "success" | "empty" | "invalid" | "failure" = "success";
  const model = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url !== "/v1/chat/completions") return res.writeHead(404).end("{}");
    let body = "";
    for await (const chunk of req) body += chunk;
    if (attachmentTest) return attachmentTest.reply(JSON.parse(body).messages, res);
    const input = JSON.parse(JSON.parse(body).messages[1].content);
    if (inboxModel || plazaTest) {
      const content = JSON.stringify(plazaTest ? await plazaTest.reply(input) : inboxModel!.reply(input));
      return res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content } }] }));
    }
    prompts.push(input);
    if (outcome === "failure") return res.writeHead(500).end('{"error":"synthetic-provider-detail"}');
    const id = outcome === "invalid" ? "unapproved" : input.sources[0]?.id ?? "representative";
    const suggestions = outcome === "empty" ? [] : [{ question: "可以咨询什么？", answer: "测试产品", sourceIds: [id] }];
    res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ suggestions }) } }] }));
  }).listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  assert(address && typeof address !== "string");
  const provider = "http://127.0.0.1:" + address.port + "/v1";
  const children: ChildProcess[] = [];
  const stop = () => {
    attachmentTest?.close();
    model.close();
    for (const child of children) {
      if (child.pid && child.exitCode === null && !child.signalCode) {
        try { process.kill(-child.pid, "SIGTERM"); } catch { /* already closed */ }
      }
    }
  };
  process.once("exit", stop);
  async function start(app: string, fixtureEnv: NodeJS.ProcessEnv = {}) {
    const probe = createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const bound = probe.address();
    assert(bound && typeof bound !== "string");
    const origin = "http://127.0.0.1:" + bound.port;
    probe.close();
    await once(probe, "close");
    const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(bound.port)], {
      cwd: "apps/" + app, detached: true, stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, ...attachmentTest?.env, DELEGATE_MODEL_PROVIDER: "agicto", DELEGATE_MODEL_FALLBACK_PROVIDER: "",
        DELEGATE_V2_MODEL_BASE_URL: provider, DELEGATE_V2_MODEL_ID: "c018-stub", DELEGATE_V2_MODEL_API_KEY: "test",
        DELEGATE_AGICTO_BASE_URL: provider, DELEGATE_AGICTO_MODEL: "c018-stub", DELEGATE_AGICTO_API_KEY: "test",
        DELEGATE_ACCOUNT_SESSION_MODE: "legacy", DELEGATE_AUTH_SESSION_SECRET: secret,
        DELEGATE_DASHBOARD_AUTH_MODE: "required", DELEGATE_AUTH_DEV_LOGIN: "false", NEXT_TELEMETRY_DISABLED: "1",
        NEXT_PUBLIC_DASHBOARD_URL: origin, NEXT_PUBLIC_REPRESENTATIVE_URL: origin, DELEGATE_LOCAL_TRACE_ENABLED: "0",
        ...fixtureEnv },
    });
    children.push(child);
    let ready = false;
    child.stdout.on("data", line => { if (String(line).includes("Ready")) ready = true; });
    for (let i = 0; !ready && i < 500 && child.exitCode === null; i++) await delay(100);
    assert(ready, app + " did not start");
    return origin;
  }
  try {
    const owner = await prisma.owner.create({ data: { displayName: "Synthetic owner" } });
    const rep = await createRepresentative({ ownerName: owner.displayName, representativeName: "测试顾问",
      onboarding: { version: 1, requestId: randomUUID(), step: 3, name: "测试顾问", services: "测试产品",
        tone: 2, fields: ["产品"], customField: "", avatarUrl: "" } }, { ownerId: owner.id });
    if (process.argv.includes("--citations")) {
      const { verifyCitations } = await import("./c018-citations-http.mts");
      await verifyCitations({ start: env => start("reps", env), secret, ownerId: owner.id, rep });
      return;
    }
    const draft = await saveRepresentativeChannelDraft(rep.slug, rep.knowledgePackRevision,
      { publicMode: true, groupActivation: "always" }, owner.id);
    await setServiceBoundaryDraft({ role: "owner", ownerId: owner.id, representativeId: rep.id },
      { version: 1, boundaries: draft.knowledgeSettings!.boundaries });
    await publishWorkbenchRelease({ representativeSlug: rep.slug, ownerId: owner.id, publishedBy: owner.id });
    const other = await prisma.owner.create({ data: { displayName: "Other owner" } });
    const privateRep = await createRepresentative({ ownerName: other.displayName, representativeName: "内部顾问",
      onboarding: { version: 1, requestId: randomUUID(), step: 3, name: "内部顾问", services: "内部产品",
        tone: 2, fields: ["产品"], customField: "", avatarUrl: "" } }, { ownerId: other.id });
    if (plazaTest) {
      await plazaTest.verify({ origin: await start("reps"), rep, ownerId: owner.id, hiddenSlug: privateRep.slug });
      return;
    }
    const asset = (ownerId: string, text: string, status: "READY" | "FAILED" = "READY") =>
      prisma.knowledgeAsset.create({ data: { ownerId, kind: "TEXT", status, extractedText: text,
        title: "合成资料", processingVersion: 1, checksum: randomUUID() } });
    const blank = await asset(owner.id, " \n ");
    const valid = await asset(owner.id, "测试产品介绍");
    const foreign = await asset(other.id, "private-foreign");
    const failed = await asset(owner.id, "not-ready", "FAILED");
    const now = Math.floor(Date.now() / 1000);
    const session = { version: 1, provider: "logto", issuedAt: now - 5, expiresAt: now + 1200 } as const;
    const ownerLogin = DELEGATE_OWNER_AUTH_SESSION_COOKIE + "=" + signDelegateAuthSession({ ...session,
      actor: "owner", subject: owner.id, ownerId: owner.id }, secret);
    if (attachmentTest) {
      await attachmentTest.verify({ origin: await start("reps"), secret, provider, rep, ownerId: owner.id });
      return;
    }
    const web = await start("web");
    if (inboxModel) {
      await verifyInbox({ web, reps: await start("reps"), rep, ownerLogin, secret, model: inboxModel });
      return;
    }
    const endpoint = web + "/api/dashboard/faq-suggestions";
    async function check(label: string, url: string, cookie: string, status: number, body?: object) {
      const start = Date.now();
      const response = await fetch(url, {
        method: body ? "POST" : "GET", signal: AbortSignal.timeout(60_000),
        headers: { origin: new URL(url).origin, cookie, "content-type": "application/json" },
        ...(body && { body: JSON.stringify(body) }),
      });
      console.log(body ? "POST" : "GET", label, response.status, Date.now() - start, "ms");
      assert.equal(response.status, status, label + " status");
      return response.json();
    }
    const original = await getRepresentativeSetupSnapshot(rep.slug);
    const representative = { name: "测试顾问", description: "测试产品" };
    const input = { assetIds: [] as string[], representative, count: 3 };
    const optIn = { ...input, generateFromDescription: true };
    const faq = (body: object, status = 200) => check("FAQ", endpoint, ownerLogin, status, body);
    await check("anonymous FAQ", endpoint, "", 401, optIn);
    for (const assetIds of [[], [blank.id]]) {
      const data = await faq({ ...input, assetIds });
      assert.equal(data.status, "no_usable_sources");
      assert.deepEqual(data.suggestions, [{ question: "当前代表有什么功能或作用？", answer: "测试产品", sourceIds: ["representative"] }]);
    }
    assert.deepEqual((await faq({ assetIds: [] })).suggestions, []);
    await faq({ ...optIn, representative: { description: "  " } }, 400);
    for (const assetIds of [[valid.id, foreign.id], [blank.id, failed.id]]) {
      const rejected = await faq({ ...optIn, assetIds }, 400);
      assert.equal(rejected.suggestions, undefined);
      assert(!JSON.stringify(rejected).includes("private-foreign"));
    }
    assert.equal(prompts.length, 0);
    const generated = await faq(optIn);
    assert.equal(generated.status, "success");
    assert.deepEqual(generated.suggestions[0].sourceIds, ["representative"]);
    assert.equal(prompts.length, 1);
    assert.deepEqual(prompts[0]?.sources, []);
    assert.deepEqual(prompts[0]?.representative, representative);
    await faq(input);
    assert.equal(prompts.length, 1);
    for (const [mode, status] of [["failure", "model_failure"], ["invalid", "no_valid_suggestions"], ["empty", "insufficient_material"]] as const) {
      outcome = mode;
      const data = await faq({ ...optIn, assetIds: [blank.id] });
      assert.equal(data.results.at(-1).status, status);
      assert.deepEqual(data.suggestions, []);
      assert(!JSON.stringify(data).includes("synthetic-provider-detail"));
    }
    outcome = "success";
    const files = await faq({ ...input, assetIds: [valid.id] });
    assert.deepEqual(files.suggestions.map((item: { sourceIds: string[] }) => item.sourceIds), [["representative"], [valid.id]]);
    assert.equal(prompts.length, 5);
    assert.equal(prompts.at(-1)?.sources[0]?.text, valid.extractedText);
    const after = await getRepresentativeSetupSnapshot(rep.slug);
    assert.deepEqual(after?.knowledgePack.faq, original?.knowledgePack.faq);
    assert.equal(after?.knowledgePackRevision, original?.knowledgePackRevision);
    assert.equal(await prisma.representativeVersion.count({ where: { representativeId: rep.id } }), 1);
    console.log("FAQ input, calls and unchanged draft verified");
    const reps = await start("reps");
    async function plaza(task: string, bytes: number, expected: number) {
      const json = JSON.stringify({ task });
      const data = Buffer.from(json + " ".repeat(bytes - Buffer.byteLength(json)));
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(data.subarray(0, 11));
          controller.enqueue(data.subarray(11, 4999));
          controller.enqueue(data.subarray(4999));
          controller.close();
        },
      });
      const init: RequestInit & { duplex: "half" } = { method: "POST", duplex: "half", body: stream,
        headers: { origin: reps, "content-type": "application/json" }, signal: AbortSignal.timeout(60_000) };
      const response = await fetch(reps + "/plaza/recommend", init);
      console.log("POST plaza", bytes, response.status);
      assert.equal(response.status, expected);
      return response.json();
    }
    await plaza(rep.slug, 5001, 400);
    await plaza("问".repeat(601), 5000, 400);
    assert.equal((await plaza(rep.slug, 5000, 200)).results[0]?.card.slug, rep.slug);
    assert.deepEqual((await plaza(privateRep.slug, 5000, 200)).results, []);
    assert.equal(prompts.length, 5);

    const { context, source, item, audienceId, audience } = await registeredRequestVisitor(rep);
    const visitorLogin = (audienceId: string, audienceIdentityId: string) =>
      DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE + "=" + signDelegateAuthSession({ ...session,
        actor: "audience", issuer: "https://synthetic.invalid", subject: audienceId, audienceIdentityId, audienceId }, secret);
    const login = visitorLogin(audienceId, audience.id);
    const workflow = reps + "/reps/" + rep.slug + "/request-workflow";
    const conversations = web + "/api/dashboard/representatives/" + rep.slug + "/conversations";
    const detail = conversations + "/" + context.conversationId;
    const search = (text: string) => check("owner search", conversations + "?messageQuery=" + encodeURIComponent(text), ownerLogin, 200);
    const inbox = () => check("inbox", conversations, ownerLogin, 200);
    const before = await inbox();
    const draftOnly = "草稿" + randomUUID().slice(0, 6), visible = "摘要" + randomUUID().slice(0, 6);
    const prep = await prepareInitialRequestTool(context, source.id, { overflow: false,
      items: [{ ...item, content: item.content + draftOnly + visible, summary: item.summary + visible }] });
    assert.deepEqual(await search(draftOnly), []);
    assert.deepEqual(await search(visible), []);
    const prepared = await inbox();
    assert.deepEqual(prepared.pending, before.pending);
    assert(!JSON.stringify(prepared).includes(draftOnly));
    assert(!JSON.stringify(await check("detail", detail, ownerLogin, 200)).includes(draftOnly));
    const draftMessage = await prisma.message.findFirstOrThrow({ where: {
      conversationId: context.conversationId, clientMessageId: "service:draft:" + prep.id + ":" + prep.revision,
    } });
    const targeted = await check("hidden message", detail + "?message=" + draftMessage.id, ownerLogin, 200);
    assert.deepEqual(targeted.messages, []);
    const own = await check("visitor draft", workflow, login, 200);
    assert(JSON.stringify(own).includes(draftOnly));
    await check("confirm draft", workflow, login, 200, { operation: "confirm", id: prep.id, revision: prep.revision });
    const confirmed = await prisma.serviceRequestPreparation.findUniqueOrThrow({ where: { id: prep.id } });
    assert(confirmed.confirmationMessageId);
    // Invoke the worker's publish operation without starting a model worker.
    await publishConfirmedInitial(context, prep.id, confirmed.confirmationMessageId);
    assert.deepEqual(await search(visible), [context.conversationId]);
    assert.deepEqual(await search(draftOnly), []);
    assert.equal((await inbox()).pending.length, 1);
    assert.equal(prompts.length, 5);

    const visit = await registeredRequestVisitor(rep);
    await prisma.message.update({ where: { id: visit.source.id }, data: {
      text: "下周日不行，改成周六见面可以吗", createdAt: new Date("2026-12-17T01:00:00Z"),
    } });
    const appointment = { ...visit.item, ruleIds: ["appointment"], content: "2026-12-26（周六）见面", summary: "12月26日周六见面" };
    const proposed = await prepareInitialRequestTool(visit.context, visit.source.id, { overflow: false, items: [appointment] });
    const visitor = visitorLogin(visit.audienceId, visit.audience.id);
    const readBack = JSON.stringify(await check("visitor appointment", workflow, visitor, 200));
    assert(readBack.includes(proposed.id) && readBack.includes(appointment.content) && readBack.includes(appointment.summary));
    assert(!JSON.stringify(await check("other visitor", workflow, login, 200)).includes(proposed.id));
    const c = await registeredRequestVisitor(rep);
    const clarificationLogin = visitorLogin(c.audienceId, c.audience.id);
    const question = "哪个时段" + randomUUID().slice(0, 8);
    const answer = "下午" + randomUUID().slice(0, 8);
    const clarification = await prepareInitialRequestTool(c.context, c.source.id, { overflow: false, items: [c.item], question });
    assert(JSON.stringify(await check("visitor question", workflow, clarificationLogin, 200)).includes(question));
    const receipt = await check("answer question", workflow, clarificationLogin, 200, {
      operation: "clarify", id: clarification.id, revision: clarification.revision, key: randomUUID(), text: answer,
    });
    assert.equal(receipt.status, "accepted");
    const ownerView = JSON.stringify([await inbox(), await check("clarification detail",
      conversations + "/" + c.context.conversationId, ownerLogin, 200)]);
    for (const word of [question, answer]) {
      assert.deepEqual(await search(word), []);
      assert(!ownerView.includes(word), "unsubmitted clarification exposed to owner");
    }

    const expired = "到期记录" + randomUUID().slice(0, 8);
    const last = await prisma.message.create({ data: {
      conversationId: context.conversationId, senderType: "AUDIENCE", text: expired,
    } });
    assert.deepEqual(await search(expired), [context.conversationId]);
    assert(JSON.stringify(await inbox()).includes(expired));
    await prisma.message.update({ where: { id: last.id }, data: { retentionExpiresAt: new Date(Date.now() - 1000) } });
    assert.deepEqual(await search(expired), []);
    assert(!JSON.stringify(await inbox()).includes(expired));
    assert(!JSON.stringify(await check("expired detail", detail, ownerLogin, 200)).includes(expired));
    assert.equal(prompts.length, 5);
    console.log("C018 FAQ, plaza, inbox and appointment HTTP passed");
  } finally {
    stop();
    await prisma.$disconnect();
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
