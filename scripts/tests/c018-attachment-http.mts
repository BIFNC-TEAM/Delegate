// Run only from c018-core.sh --attachments. S3 and chat completions stay on loopback.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, type ServerResponse } from "node:http";

type Input = { origin: string; secret: string; provider: string; rep: { id: string; slug: string }; ownerId: string };

export async function attachmentFixture() {
  const db = new URL(process.env.DATABASE_URL!);
  assert.equal(db.hostname, "127.0.0.1");
  assert.equal(db.pathname, "/c018_flow_http_test");
  const objects = new Map<string, Buffer>();
  const calls: string[] = [];
  let objectReads = 0;
  let attachmentId: string | undefined;
  let receivedPage = false;
  const store = createServer(async (req, res) => {
    const path = new URL(req.url!, "http://127.0.0.1").pathname;
    if (!path.startsWith("/c018/conversation-inputs/")) return res.writeHead(403).end();
    if (req.method === "PUT") {
      const chunks = [];
      for await (const data of req) chunks.push(data);
      objects.set(path, Buffer.concat(chunks));
      return res.writeHead(200).end();
    }
    if (req.method === "DELETE") {
      objects.delete(path);
      return res.writeHead(204).end();
    }
    const bytes = objects.get(path);
    if (!bytes) return res.writeHead(404).end();
    objectReads++;
    res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": bytes.length }).end(bytes);
  }).listen(0, "127.0.0.1");
  await once(store, "listening");
  store.unref();
  const env = { ARTIFACT_STORE_ENDPOINT: "http://127.0.0.1:" + (store.address() as { port: number }).port,
    ARTIFACT_STORE_BUCKET: "c018", ARTIFACT_STORE_ACCESS_KEY: "test", ARTIFACT_STORE_SECRET_KEY: "test",
    OPENVIKING_ENABLED: "false", OPENVIKING_INTERNAL_BASE_URL: "http://127.0.0.1:1" };
  return {
    env, close: () => { store.closeAllConnections(); store.close(); },
    reply: (messages: unknown, res: ServerResponse) => {
      calls.push(JSON.stringify(messages));
      const previous = Array.isArray(messages) ? messages.at(-1) : undefined;
      if (previous?.role === "tool" && typeof previous.content === "string") {
        receivedPage = previous.content.includes("ABC") && previous.content.includes("nextOffset");
      }
      const choices = calls.length === 1
        ? [{ delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_" + randomUUID(), type: "function",
            function: { name: "read_message_attachment", arguments: JSON.stringify({ attachmentId }) } }] },
          finish_reason: "tool_calls" }]
        : [{ delta: { role: "assistant", content: "收到附件。希望我做什么？" }, finish_reason: null },
          { delta: {}, finish_reason: "stop" }];
      const frames = choices.map(choice => "data: " + JSON.stringify({
          id: "c018", object: "chat.completion.chunk", created: 1, model: "c018-stub", choices: [{ index: 0, ...choice }],
        }) + "\n\n");
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(frames.join("") + "data: [DONE]\n\n");
    },
    async verify({ origin, secret, provider, rep, ownerId }: Input) {
      assert.equal(new URL(provider).hostname, "127.0.0.1");
      Object.assign(process.env, env, { DELEGATE_V2_MODEL_BASE_URL: provider, DELEGATE_V2_MODEL_ID: "c018-stub",
        DELEGATE_V2_MODEL_API_KEY: "test" });
      const { processV2ConversationTurn } = await import("../../apps/conversation-worker/src/processor-v2");
      const { startGenerationLeaseHeartbeat } = await import("../../apps/conversation-worker/src/generation-lease");
      const { claimNextGenerationWorkItem, pinGenerationAgentVariant } = await import("../../packages/web-data/src/conversation-platform");
      const { DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE, signDelegateAuthSession } = await import("../../packages/web-data/src/auth-session");
      const { getRepresentativeRuntimeSetupSnapshot } = await import("../../packages/web-data/src/representative-setup");
      const { prisma } = await import("../../packages/web-data/src/prisma");
      const { readWorkspaceDraft, saveWorkspaceDraft } = await import("../../packages/web-data/src/workspace/editor");
      const { previewInstructions, confirmInstructions } = await import("../../packages/web-data/src/workspace/activation");
      const { registeredRequestVisitor } = await import("../../packages/web-data/tests/c008-postgres-fixture");
      const visitor = await registeredRequestVisitor(rep);
      const { conversationId } = visitor.context;
      const base = origin + "/reps/" + rep.slug;
      const chat = base + "/chat";
      const issuedAt = Math.floor(Date.now() / 1000) - 1;
      const value = signDelegateAuthSession({ actor: "audience", provider: "logto", version: 1,
        issuedAt, expiresAt: issuedAt + 1200, issuer: "https://synthetic.invalid", subject: visitor.audienceId,
        audienceId: visitor.audienceId, audienceIdentityId: visitor.audience.id }, secret);
      const { chromium } = await import(process.env.HANDOFF_PLAYWRIGHT_MODULE || "playwright");
      const browser = await chromium.launch({ headless: true, executablePath: process.env.HANDOFF_CHROMIUM_PATH });
      try {
        const context = await browser.newContext({ locale: "zh-CN" });
        const signed = DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE + "=" + value;
        const post = async (files: [string, string][], login: boolean, text: string, expected: number,
          key: string = randomUUID(), disclosure?: string) => {
          const form = new FormData();
          form.set("clientMessageId", key);
          form.set("message", text);
          if (disclosure) form.set("memoryDisclosure", disclosure);
          for (const [name, type] of files) form.append("attachments", new Blob(["XYZ"], { type }), name);
          const response = await fetch(chat, { method: "POST", headers: { origin, ...(login ? { cookie: signed } : {}) },
            body: form, signal: AbortSignal.timeout(60_000) });
          const result = await response.json();
          assert.equal(response.status, expected, "chat " + response.status + " " + result.code);
          return result;
        };
        const logs = [["notes.txt", "text/plain"]] as [string, string][];
        await post(logs, true, "/cancel", 400);
        for (const auth of [false, true]) {
          assert.equal((await post([["notes.CSV", "text/plain"]], auth, "帮我读首行", 400)).code, "csv_requires_file_task");
          assert.equal((await post([...logs, ["rates.txt", "text/csv;charset=utf-8"]], auth, "", 400)).code, "csv_requires_file_task");
        }
        assert.equal(objects.size, 0);
        assert.equal(await prisma.generationRun.count(), 0);
        console.log("CSV bypass and controls with files rejected before enqueue");
        await context.route("**/*", (route: any) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
        await context.addCookies([{ name: DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE, value, url: origin, httpOnly: true }]);
        // The user drafted in one account, then switched accounts in a different tab.
        const previous = await context.newPage();
        await previous.goto(base + "?lang=zh", { timeout: 60_000 });
        const staleInput = previous.locator("#representative-chat-input");
        await staleInput.fill("原访客的草稿");
        const next = await registeredRequestVisitor(rep);
        const nextSession = signDelegateAuthSession({ actor: "audience", provider: "logto", version: 1,
          issuedAt, expiresAt: issuedAt + 1200, issuer: "https://synthetic.invalid", subject: next.audienceId,
          audienceId: next.audienceId, audienceIdentityId: next.audience.id }, secret);
        await context.addCookies([{ name: DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE, value: nextSession, url: origin, httpOnly: true }]);
        const counts = async () => Promise.all([prisma.message.count(), prisma.generationRun.count(), prisma.agentUsageCharge.count()]);
        const baseline = await counts();
        for (const text of ["原访客的草稿", "/cancel"]) {
          await staleInput.fill(text);
          const submitted = previous.waitForResponse((r: any) => r.url() === chat && r.request().method() === "POST");
          await previous.getByRole("button", { name: "发送", exact: true }).click();
          const response = await submitted;
          assert.equal(response.status(), 409);
          assert.equal((await response.json()).code, "chat_scope_changed");
          await previous.getByText(/访客身份已变化/).first().waitFor();
          assert.equal(await staleInput.inputValue(), text);
          assert.deepEqual(await counts(), baseline);
        }
        await previous.close();
        await context.addCookies([{ name: DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE, value, url: origin, httpOnly: true }]);
        console.log("Account change preserved text and blocked stale chat and control submissions");
        const page = await context.newPage();
        page.setDefaultTimeout(25_000);
        const sent: { id: string; runId: string; disclosure: string; status: number }[] = [];
        await page.route(chat, async (route: any) => {
          if (route.request().method() !== "POST") return route.fallback();
          const raw = route.request().postDataBuffer().toString();
          const id = raw.match(/name="clientMessageId"\r\n\r\n([^\r\n]+)/)?.[1];
          const disclosure = raw.match(/name="memoryDisclosure"\r\n\r\n([^\r\n]+)/)?.[1];
          const result = await route.fetch();
          const data = await result.json();
          sent.push({ id, runId: data.runId, disclosure, status: result.status() });
          console.log("Attachment receipt", sent.length, result.status(), data.code || data.status);
          if (sent.length === 1) return route.abort("connectionreset");
          return route.fulfill({ response: result });
        });
        await page.goto(base + "?lang=zh", { timeout: 60_000 });
        await page.locator("#representative-chat-input").waitFor();
        const send = page.getByRole("button", { name: "发送", exact: true });
        await page.locator('.d-public-compose input[type="file"]').first().setInputFiles({
          name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("ABC"),
        });
        await send.click();
        await page.getByText(/请检查网络后重试/).waitFor();
        const first = sent[0]!;
        assert.ok(first.id && first.runId && first.disclosure);
        assert.equal(first.status, 202);
        const run = await prisma.generationRun.findUniqueOrThrow({ where: { id: first.runId },
          include: { inputMessage: { include: { attachments: true } } } });
        assert.equal(run.conversationId, conversationId);
        assert.equal(run.inputMessage.text, "[附件]");
        assert.ok(run.workspaceSnapshotId && run.representativeVersionId);
        const [file] = run.inputMessage.attachments;
        assert.equal(run.inputMessage.attachments.length, 1);
        assert.ok(file && file.objectKey && file.checksum);
        attachmentId = file.id;
        const target = { ownerId, slug: rep.slug };
        const scope = { ownerId, representativeId: rep.id, versionId: run.representativeVersionId };
        const draft = await readWorkspaceDraft(target);
        await saveWorkspaceDraft(target, { action: "save", scope: "representative", operationId: randomUUID(),
          expectedRevision: draft.representative.revisionId, selection: { representative: true, owner: false },
          text: "[开]\n# 服务规则\nQUEUED_NEW_612" });
        const plan = await prisma.$transaction(tx => previewInstructions(tx, scope, { mode: "personal" }));
        await prisma.$transaction(tx => confirmInstructions(tx, scope, { operationId: randomUUID(), previewId: plan.previewId }));
        const state = await prisma.workspaceVersion.findUniqueOrThrow({ where: { versionId: scope.versionId } });
        assert.notEqual(state.currentId, run.workspaceSnapshotId);
        const retry = page.waitForResponse((response: any) => response.url() === chat && response.request().method() === "POST");
        await send.click();
        await retry;
        assert.deepEqual(sent, [first, first]);
        await post(logs, true, "", 409, first.id, first.disclosure);
        assert.equal(objects.size, 1);
        assert.equal(objects.get("/c018/" + file.objectKey)?.toString(), "ABC");
        assert.equal(await prisma.generationRun.count({ where: { conversationId } }), 1);
        assert.equal(await prisma.message.count({ where: { conversationId, clientMessageId: first.id } }), 1);
        assert.equal(await prisma.messageAttachment.count({ where: { messageId: run.inputMessageId } }), 1);
        // Poll like the Worker. The outbox uses the database clock for eligibility.
        let item = await claimNextGenerationWorkItem();
        for (let i = 0; !item && i < 40; i++) {
          await delay(50);
          item = await claimNextGenerationWorkItem();
        }
        assert.ok(item && item.runId === first.runId && item.workspaceExecution?.snapshotId === run.workspaceSnapshotId);
        assert.deepEqual(item.inputAttachments.map(a => a.id), [file.id]);
        const setup = await getRepresentativeRuntimeSetupSnapshot(rep.slug, run.representativeVersionId);
        assert.ok(setup);
        assert.equal(setup.compute.capabilityModes.read, "allow");
        const workLease = { outboxId: item.outboxId, leaseAttempt: item.leaseAttempt };
        const leaseGuard = startGenerationLeaseHeartbeat(item);
        try {
          assert.equal(await pinGenerationAgentVariant({ runId: item.runId, ...workLease }), "v2");
          assert.equal((await processV2ConversationTurn({ item, setup, workLease, leaseGuard,
            config: { port: 3000, pollMs: 100 } })).status, "completed");
        } finally { leaseGuard.stop(); }
        assert.equal(calls.length, 2, "one attachment tool round and one answer");
        assert.ok(calls[0]!.includes(file.id), "the pinned attachment is visible to the first turn");
        assert.equal(objectReads, 1);
        assert.ok(receivedPage, "the real attachment reader returned the uploaded text to the model");
        assert.ok(!calls.join("").includes("QUEUED_NEW_612"));
        assert.equal((await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } })).freeRepliesUsed, 1);
        assert.equal((await prisma.generationRun.findUniqueOrThrow({ where: { id: run.id } })).status, "COMPLETED");
        assert.equal(await claimNextGenerationWorkItem(), null);
        console.log("One HTTP retry, one original file, one pinned Worker run and one free reply verified");
      } finally { await browser.close(); }
    },
  };
}
