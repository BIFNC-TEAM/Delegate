// Disposable c018_flow_http_test only. The local endpoint supplies one search
// URI, synthetic model choices and original bytes, never the retrieved text.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { buildRepresentativeVersionResourceRootUri } from "@delegate/openviking";
import { processNextConversationWork } from "../../apps/conversation-worker/src/processor";
import { defaultKnowledgeSettings } from "../../packages/domain/src/representative-knowledge-settings";
import { DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE, signDelegateAuthSession } from "../../packages/web-data/src/auth-session";
import { checksumKnowledgeSource } from "../../packages/web-data/src/knowledge-storage";
import { processRepresentativeOpenVikingSyncJob } from "../../packages/web-data/src/openviking";
import { prisma } from "../../packages/web-data/src/prisma";
import { createRepresentative, saveRepresentativeChannelDraft, updateRepresentativeSetup } from "../../packages/web-data/src/representative-setup";
import { confirmWorkbenchOriginal, reviewWorkbenchOriginal } from "../../packages/web-data/src/workbench-originals";
import { registeredRequestVisitor } from "../../packages/web-data/tests/c008-postgres-fixture";
import { publishWorkbenchRelease } from "../../packages/web-data/tests/workbench-release-fixture";
import { previewVisitorChoices } from "./c018-preview-visitor.mts";

type Input = { rep: Awaited<ReturnType<typeof createRepresentative>>; ownerId: string; secret: string;
  start: (env: NodeJS.ProcessEnv) => Promise<string> };
const title = "orchard 售后规则";
const firstAnswer = "orchard 售后核对码是 ORCHARD_7291。";
const secondAnswer = "凭核对码可以在签收后七天内退货。";
const original = Buffer.from(firstAnswer + "退货期限：" + secondAnswer);

async function publish({ rep, ownerId }: Input) {
  const hash = checksumKnowledgeSource(original);
  const asset = await prisma.knowledgeAsset.create({ data: {
    ownerId, kind: "TEXT", status: "READY", title, extractedText: original.toString(), checksum: hash,
    originalFileName: "orchard.txt", sourceObjectBucket: "c018", sourceObjectKey: "orchard.txt", sourceObjectChecksum: hash,
  } });
  const knowledgeSettings = defaultKnowledgeSettings([asset.id]);
  knowledgeSettings.files[0]!.allowDownload = true;
  knowledgeSettings.channels = { publicMode: true, groupActivation: "always" };
  await updateRepresentativeSetup({ changedBy: ownerId, operationId: randomUUID(), representativeSlug: rep.slug,
    input: { ...rep, knowledgeSettings }, syncOpenViking: false });
  await prisma.representative.update({ where: { id: rep.id }, data: { openvikingEnabled: true } });
  const version = await publishWorkbenchRelease({ representativeSlug: rep.slug, ownerId, publishedBy: ownerId,
    authorizeKnowledgeSync: true });
  const job = await prisma.representativeContextSync.findFirstOrThrow({ where: {
    representativeId: rep.id, requestedByOwnerId: ownerId, requestedVersionId: version.id, trigger: "owner_published_version",
  } });
  const sync = await processRepresentativeOpenVikingSyncJob({ jobId: job.id, syncDocument: async ({ document }) =>
    ({ remoteUri: document.uri, contentHash: checksumKnowledgeSource(Buffer.from(document.content)) }) });
  assert.equal(sync.status, "succeeded");
  // Binding the file queued a separate asset reindex. Simulate its ready state.
  await prisma.knowledgeAsset.update({ where: { id: asset.id }, data: { status: "READY" } });
  const projection = await prisma.publicKnowledgeProjectionItem.findFirstOrThrow({
    where: { publishedVersionId: version.id, knowledgeAssetId: asset.id, contentHash: hash },
  });
  assert.ok(projection.remoteUri);
  return { versionId: version.id, assetId: asset.id, uri: projection.remoteUri, projectionId: projection.id };
}

export async function verifyCitations(input: Input) {
  const database = new URL(process.env.DATABASE_URL!);
  assert.equal(database.hostname, "127.0.0.1");
  assert.equal(database.pathname, "/c018_flow_http_test");
  const { rep, ownerId, secret } = input;
  let searches = 0, downloads = 0, turns = 0;
  let number: number | undefined;
  let askedHistory = false, providerError: unknown;
  let unbound = false, historyDenied = false;
  let release: Awaited<ReturnType<typeof publish>>;
  const stub = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url?.startsWith("/c018/orchard.txt")) {
        downloads++;
        return res.writeHead(200, { "content-type": "text/plain", "content-length": original.length }).end(original);
      }
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) raw += chunk;
      const data = JSON.parse(raw);
      if (req.url === "/api/v1/search/search") {
        assert.equal(data.target_uri, buildRepresentativeVersionResourceRootUri(rep.slug, release.versionId));
        searches++;
        return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          status: "ok", result: { resources: [{ uri: release.uri, context_type: "resource", is_leaf: true, score: 1 }] },
        }));
      }
      assert.equal(req.url, "/v1/chat/completions");
      assert.equal(data.model, "c018-stub");
      const instructions = JSON.stringify(data.messages.filter((m: { role: string }) =>
        m.role === "system" || m.role === "developer"));
      assert.ok(instructions.includes("PUBLISHED_CAPABILITY_DATA="));
      for (const label of [title, "orchard.txt", release.assetId]) {
        assert.ok(!instructions.includes(label), "Static capability instructions exposed a knowledge file");
      }
      if (unbound) {
        const messages = JSON.stringify(data.messages);
        for (const value of [title, "orchard.txt", release.assetId, "ORCHARD_7291", "签收后七天"]) {
          assert.ok(!messages.includes(value), "Unbound knowledge appeared in a later model request");
        }
      }
      let choices;
      if (number && !askedHistory) {
        assert.ok(JSON.stringify(data.messages).includes("#" + number));
        askedHistory = true;
        choices = [{ delta: { role: "assistant", tool_calls: [{ id: "call_" + randomUUID(), index: 0, type: "function",
          function: { name: "retrieve_recent_cited_knowledge", arguments: JSON.stringify({ query: "#" + number + " 退货期限" }) } }] },
          finish_reason: "tool_calls" }];
      } else if (unbound) {
        const previous = data.messages.at(-1);
        assert.equal(previous.role, "tool");
        const result = JSON.parse(previous.content);
        assert.equal(result.status, "not_found");
        assert.deepEqual(result.sources, []);
        historyDenied = true;
        choices = previewVisitorChoices(data.messages, { knowledge: false, answer: "<partial>无法核验原引用。</partial>" });
      } else {
        // A missed historical passage must fail this case. Never let the
        // generic preview model silently issue a replacement search instead.
        if (number) {
          const previous = data.messages.at(-1);
          assert.equal(previous.role, "tool");
          const result = JSON.parse(previous.content);
          assert.equal(result.sources?.[0]?.id, String(number), "The historical tool did not return the cited document");
        }
        choices = previewVisitorChoices(data.messages, { answer: number ? secondAnswer : firstAnswer });
        if (choices.some(choice => choice.finish_reason === "stop")) {
          const last = data.messages.at(-1);
          assert.equal(last.role, "tool");
          assert.equal(JSON.parse(last.content).sources[0].title, title);
          assert.ok(JSON.stringify(last.content).includes("ORCHARD_7291"));
          assert.ok(JSON.stringify(last.content).includes("签收后七天"));
          turns++;
        }
      }
      const stream = choices.map(choice => "data: " + JSON.stringify({ id: "c018", object: "chat.completion.chunk",
        model: "c018-stub", created: 1, choices: [{ index: 0, ...choice }] }) + "\n\n");
      res.writeHead(200, { "content-type": "text/event-stream" }).end(stream.join("") + "data: [DONE]\n\n");
    } catch (error) { providerError = error; res.writeHead(500).end(); }
  }).listen(0, "127.0.0.1");
  await once(stub, "listening");
  try {
    const endpoint = "http://127.0.0.1:" + (stub.address() as { port: number }).port;
    const env = { DELEGATE_AGENT_VARIANT: "v2", DELEGATE_V2_MODEL_BASE_URL: endpoint + "/v1",
      DELEGATE_V2_MODEL_ID: "c018-stub", DELEGATE_V2_MODEL_API_KEY: "test", DELEGATE_LOCAL_TRACE_ENABLED: "0",
      OPENVIKING_ENABLED: "true", OPENVIKING_BASE_URL: endpoint, OPENVIKING_INTERNAL_BASE_URL: endpoint,
      OPENVIKING_MODEL_CREDENTIALS_CONFIGURED: "true", OPENVIKING_RESOURCE_SYNC_ENABLED: "true",
      OPENVIKING_API_KEY: "", OPENVIKING_ROOT_API_KEY: "", OPENVIKING_MODEL_API_KEY: "",
      KNOWLEDGE_OBJECT_STORE_ENDPOINT: endpoint, KNOWLEDGE_OBJECT_STORE_REGION: "us-east-1",
      KNOWLEDGE_OBJECT_STORE_ACCESS_KEY: "test", KNOWLEDGE_OBJECT_STORE_SECRET_KEY: "test",
      KNOWLEDGE_OBJECT_STORE_FORCE_PATH_STYLE: "true" };
    Object.assign(process.env, env);
    release = await publish(input);
    // A second public representative makes this a scope check, not an
    // unavailable-page check. Both representatives belong to the same owner.
    const other = await createRepresentative({ ownerName: "Synthetic owner", representativeName: "运费顾问",
      onboarding: { version: 1, requestId: randomUUID(), step: 3, name: "运费顾问", services: "运费查询",
        tone: 2, fields: ["产品"], customField: "", avatarUrl: "" } }, { ownerId });
    await saveRepresentativeChannelDraft(other.slug, other.knowledgePackRevision,
      { publicMode: true, groupActivation: "always" }, ownerId);
    await publishWorkbenchRelease({ representativeSlug: other.slug, ownerId, publishedBy: ownerId });
    const otherPath = "/reps/" + other.slug;
    const origin = await input.start(env);
    assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    const path = "/reps/" + rep.slug;
    const chat = path + "/chat";
    const sign = async () => {
      const { audienceId, audience } = await registeredRequestVisitor(rep);
      const issuedAt = Math.floor(Date.now() / 1000) - 1;
      return signDelegateAuthSession({ actor: "audience", provider: "logto", version: 1, issuedAt, expiresAt: issuedAt + 1200,
        issuer: "https://synthetic.invalid", subject: audienceId, audienceId, audienceIdentityId: audience.id }, secret);
    };
    const login = await sign();
    const stranger = await sign();
    const request = async (url: string, status: number, body?: object, visitor = login) => {
      assert.ok(url.startsWith(path + "/") || url.startsWith(otherPath + "/"));
      const response = await fetch(origin + url, { method: body ? "POST" : "GET", redirect: "manual",
        headers: { origin, "content-type": "application/json", cookie: visitor ? DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE + "=" + visitor : "" },
        ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000) });
      assert.equal(response.status, status, url + " HTTP " + response.status);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      return response;
    };
    const send = async (message: string, expectedStatus: "completed" | "partial") => {
      const turn = { message, clientMessageId: randomUUID() };
      const policy = await (await request(chat, 409, turn)).json();
      const { policyRevision, fingerprint } = policy.governedMemoryDisclosure;
      const { runId } = await (await request(chat, 202, { ...turn, memoryDisclosure: { policyRevision, fingerprint } })).json();
      assert.ok(runId);
      const work = () => processNextConversationWork({ port: 3000, pollMs: 100 });
      let result = await work();
      for (let i = 0; i < 40 && !result.processed; i++) { await delay(50); result = await work(); }
      if (providerError) throw providerError;
      assert.ok(result.processed && result.runId === runId && result.status === expectedStatus, JSON.stringify(result));
      const generation = await prisma.generationRun.findUniqueOrThrow({ where: { id: runId } });
      assert.equal(generation.model, "c018-stub");
      assert.equal(generation.representativeVersionId, release.versionId);
      const history = await (await request(chat, 200)).json();
      const answer = history.messages.find((m: { generationInputClientMessageId?: string }) => m.generationInputClientMessageId === turn.clientMessageId);
      assert.equal(answer?.id, generation.outputMessageId);
      assert.equal(answer.status, "sent");
      return { answer, generation };
    };
    const ask = async (message: string, expected: string) => {
      const { answer, generation } = await send(message, "completed");
      assert.equal(await prisma.memoryUseItem.count({ where: { useRun: { generationRunId: generation.id },
        publicKnowledgeProjectionId: release.projectionId, injectedAt: { not: null }, citedAt: { not: null } } }), 1);
      assert.equal(answer.citationRanges.length, 1);
      const range = answer.citationRanges[0];
      assert.equal(answer.text.slice(range.start, range.end), expected);
      const scope = { messageId: answer.id, rangeId: range.id };
      const card = await (await request(chat + "/citation-sources", 200, scope)).json();
      assert.equal(card.status, "available");
      assert.equal(card.sources.length, 1);
      const source = card.sources[0];
      assert.ok(source.title.includes("orchard") && Number.isSafeInteger(source.number) && source.number > 0);
      const expectedUrl = path + "/knowledge/" + release.assetId + "/download?" + new URLSearchParams({
        versionId: release.versionId, ...scope, ordinal: String(source.number),
      });
      assert.equal(source.downloadUrl, expectedUrl);
      return { scope, source, generation };
    };
    const first = await ask("请查 orchard 的售后核对码", firstAnswer);
    number = first.source.number;
    const next = await ask("引用 #" + number + " 的退货期限是什么？", secondAnswer);
    assert.equal(next.source.number, number);
    assert.notEqual(next.scope.messageId, first.scope.messageId);
    assert.deepEqual({ askedHistory, turns, searches }, { askedHistory: true, turns: 2, searches: 1 });
    console.log("Two Web turns, one authorized search and a numbered history lookup verified");
    const url = first.source.downloadUrl;
    const sources = chat + "/citation-sources";
    const otherHistory = await (await request(otherPath + "/chat", 200)).json();
    assert.ok(!otherHistory.messages.some((m: { id: string }) => m.id === first.scope.messageId));
    await request(otherPath + "/chat/citation-sources", 404, first.scope);
    await request(url.replace(path + "/", otherPath + "/"), 403);
    await request(sources, 404, first.scope, stranger);
    await request(sources, 404, { ...first.scope, rangeId: next.scope.rangeId });
    await request(url, 401, undefined, "");
    await request(url, 403, undefined, stranger);
    const stale = new URL(url, origin);
    stale.searchParams.set("versionId", randomUUID());
    await request(stale.pathname + stale.search, 403);
    assert.equal(downloads, 0);
    await checkCard(origin, path, login, first.scope.rangeId, first.source);
    assert.deepEqual(Buffer.from(await (await request(url, 200)).arrayBuffer()), original);
    assert.equal(downloads, 1);
    const revoke = { ownerId, representativeSlug: rep.slug, assetId: release.assetId, allow: false };
    const { previewId } = await reviewWorkbenchOriginal(revoke);
    await confirmWorkbenchOriginal({ ...revoke, previewId, operationId: randomUUID() });
    const revoked = await (await request(sources, 200, first.scope)).json();
    assert.equal(revoked.status, "available");
    assert.equal(revoked.sources[0].title, first.source.title);
    assert.equal(revoked.sources[0].number, number);
    assert.equal(revoked.sources[0].downloadUrl, undefined);
    await request(url, 403);
    await prisma.knowledgeAssetRepresentative.updateMany({ where: { representativeId: rep.id, assetId: release.assetId },
      data: { enabled: false } });
    assert.deepEqual(await (await request(sources, 200, next.scope)).json(), { status: "unavailable", sources: [] });
    await request(next.source.downloadUrl, 403);
    unbound = true;
    askedHistory = false;
    const followup = await send("请再核查引用 #" + number + " 的退货期限。", "partial");
    assert.equal(followup.generation.conversationId, next.generation.conversationId);
    assert.equal(followup.generation.episodeId, next.generation.episodeId);
    assert.deepEqual({ askedHistory, historyDenied, searches }, { askedHistory: true, historyDenied: true, searches: 1 });
    assert.equal(followup.answer.citationRanges?.length ?? 0, 0);
    assert.ok(!JSON.stringify(followup.answer).includes(title));
    assert.equal(await prisma.memoryUseItem.count({ where: { useRun: { generationRunId: followup.generation.id },
      publicKnowledgeProjectionId: release.projectionId, OR: [{ injectedAt: { not: null } }, { citedAt: { not: null } }] } }), 0);
    console.log("File titles restricted to authorized results and unbound history lookup denied");
    assert.equal(downloads, 1);
    console.log("Citation card, original bytes, cross-visitor isolation and live revocation verified");
  } finally { stub.closeAllConnections(); stub.close(); }
}

async function checkCard(origin: string, path: string, login: string, rangeId: string,
  source: { number: number; title: string; downloadUrl: string }) {
  const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
  const browser = await chromium.launch({ headless: true, executablePath: process.env.HANDOFF_CHROMIUM_PATH });
  try {
    const context = await browser.newContext();
    await context.route("**/*", (route: any) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await context.addCookies([{ name: DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE, value: login, url: origin, httpOnly: true }]);
    const page = await context.newPage();
    for (const entry of [path, path + "/requests"]) {
      await page.goto(origin + entry + "?lang=zh", { timeout: 60_000 });
      await page.locator('[data-citation-range="' + rangeId + '"]').first().click();
      const card = page.getByRole("dialog", { name: "引用来源" });
      const link = card.getByRole("link", { name: /下载原件|登录后下载/ });
      assert.equal(await link.innerText(), "下载原件", entry);
      assert.equal(await link.getAttribute("href"), source.downloadUrl);
      assert.ok((await card.innerText()).includes("[来源 " + source.number + "] " + source.title));
    }
  } finally { await browser.close(); }
}
