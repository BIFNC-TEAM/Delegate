import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { afterAll, describe, expect, it, vi, type TestContext } from "vitest";
import { processNextConversationWork } from "../../apps/conversation-worker/src/processor";
import {
  assignConversationOperator, claimNextOperatorMessageWorkItem, completeOperatorMessageDelivery,
  claimNextConversationMessageDeliveryWorkItem, recordConversationMessageProviderAcceptance, recordOperatorMessageProviderAcceptance,
  returnConversationToAi, sendOperatorConversationMessage,
} from "../../packages/web-data/src/conversation-platform";
import { createServiceRequest, createServiceRequestSuccessor, resolveServiceRequest } from "../../packages/web-data/src/service-requests";
import { flushServiceRequestNotification } from "../../packages/web-data/src/service-request-notifications";
import { prisma } from "../../packages/web-data/src/prisma";
import { encryptTelegramBotToken } from "../../packages/web-data/src/telegram-bot-credentials";
import { createPrivateChannelFixture } from "../../packages/web-data/tests/private-channel-fixture";

// The worker claims the oldest global job. Only run it against a fresh dedicated database.
const enabled = process.env.DELEGATE_C018_CHANNEL_TEST === "1";
if (enabled) {
  const target = new URL(process.env.DATABASE_URL ?? "");
  if (target.hostname !== "127.0.0.1" || target.pathname !== "/c018_channels_test") {
    throw new Error("Use the isolated loopback c018_channels_test database.");
  }
}
afterAll(async () => { if (enabled) await prisma.$disconnect(); });

async function arrangeMatrixRoom(t: TestContext, snapshot?: Parameters<typeof createPrivateChannelFixture>[1]) {
  const f = await createPrivateChannelFixture("matrix", snapshot);
  await prisma.conversationParticipant.createMany({ data: [
    { conversationId: f.principal.conversationId, kind: "AUDIENCE", participantId: f.senderId },
    { conversationId: f.principal.conversationId, kind: "REPRESENTATIVE", participantId: f.representativeMatrixUserId },
  ] });
  const sent: { path: string; sender: string | null; body: unknown }[] = [];
  const token = randomUUID(), eventId = "$" + randomUUID();
  const room = "/_matrix/client/v3/rooms/" + f.externalConversationId;
  let beforeJoined: (() => Promise<void>) | undefined;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    const path = decodeURIComponent(url.pathname);
    response.setHeader("Content-Type", "application/json");
    if (request.headers.authorization !== "Bearer " + token) return response.writeHead(401).end("{}");
    if (path === room + "/joined_members") {
      await beforeJoined?.();
      return response.end(JSON.stringify({ joined: { [f.senderId]: {}, [f.representativeMatrixUserId]: {} } }));
    }
    if (path === room + "/state/m.room.encryption/") return response.writeHead(404).end("{}");
    if (request.method !== "PUT") return response.writeHead(400).end("{}");
    let body = "";
    for await (const chunk of request) body += chunk;
    sent.push({ path, sender: url.searchParams.get("user_id"), body: JSON.parse(body) });
    return respond(response);
  });
  let respond = (response: import("node:http").ServerResponse) => response.end(JSON.stringify({ event_id: eventId }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.onTestFinished(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected local TCP address.");
  const work = () => processNextConversationWork({
    port: 4040, pollMs: 500, matrixHomeserverUrl: "http://127.0.0.1:" + addr.port,
    matrixApplicationServiceToken: token, outboxProcessingLeaseMs: 300_000,
  });
  return { ...f, room, sent, eventId, work,
    onJoined(fn: () => Promise<void>) { beforeJoined = fn; },
    onSend(fn: typeof respond) { respond = fn; } };
}

async function queueOperatorReply(f: Awaited<ReturnType<typeof createPrivateChannelFixture>>) {
  await assignConversationOperator(f.operator);
  const reply = { ...f.operator, text: "周六见", clientMessageId: randomUUID() };
  const message = await sendOperatorConversationMessage(reply);
  const outbox = () => prisma.outboxEvent.findUniqueOrThrow({
    where: { idempotencyKey: "operator.message.requested:" + message.id },
  });
  const { read, attempts } = await readyForWorker(message, outbox);
  return { reply, message, outbox, read, attempts };
}

async function arrangeMatrixReply(t: TestContext) {
  const f = await arrangeMatrixRoom(t);
  const { reply, message, outbox, read, attempts } = await queueOperatorReply(f);
  const expected = {
    path: f.room + "/send/m.room.message/delegate-operator-" + message.id,
    sender: f.representativeMatrixUserId,
    body: { msgtype: "m.text", body: reply.operatorName + ": " + reply.text, "com.delegate.sender_mode": "human_operator" },
  };
  return { ...f, reply, message, outbox, read, attempts, expected };
}

async function readyForWorker(message: { id: string }, outbox: () => Promise<{ id: string }>) {
  // The database VM and test process can disagree on the current wall clock.
  const { id: outboxId } = await outbox();
  await prisma.outboxEvent.update({ where: { id: outboxId }, data: { availableAt: new Date(0) } });
  const read = () => prisma.message.findUniqueOrThrow({ where: { id: message.id } });
  const attempts = () => prisma.messageDeliveryAttempt.findMany({
    where: { messageId: message.id }, orderBy: { attemptNumber: "asc" },
  });
  return { read, attempts };
}

async function arrangeMatrixFollowUp(t: TestContext) {
  const boundaries = ["appointment", "discount", "scope", "dispute", "human"].map(id => ({
    id, request: "", action: id === "human" ? "handoff" : id === "dispute" ? "decline" : "approve",
  }));
  const f = await arrangeMatrixRoom(t, { knowledge: { serviceBoundaries: { version: 1, boundaries } } });
  const { conversationId } = f.principal;
  const { representativeId, contactId, audienceIdentityId } = await prisma.conversation.findUniqueOrThrow({
    where: { id: conversationId },
  });
  const { ownerId, activeVersionId } = await prisma.representative.findUniqueOrThrow({ where: { id: representativeId } });
  const visitor = { role: "visitor" as const, representativeId, contactId, audienceIdentityId: audienceIdentityId! };
  const owner = { role: "owner" as const, ownerId, representativeId };
  const account = await prisma.account.create({ data: { authIdentities: { create: {
    provider: "LOGTO", issuer: "https://synthetic.invalid", subject: randomUUID(),
    verifiedAt: new Date(), lastAuthenticatedAt: new Date(),
  } } } });
  await prisma.audienceIdentity.update({ where: { id: visitor.audienceIdentityId }, data: { accountId: account.id } });
  const base = { kind: "discount", ruleIds: ["discount"], representativeVersionId: activeVersionId! };
  const first = await createServiceRequest({
    ...base, actor: visitor, conversationId, content: "申请八折", summary: "八折", idempotencyKey: "first",
  });
  const request = await createServiceRequestSuccessor({
    ...base, actor: owner, parentId: first.id, mode: "follow_up",
    content: "需要多少件", summary: "确认数量", options: [], reply: { action: "follow_up" }, idempotencyKey: "ask",
  });
  const where = { requestId: request.id };
  const notification = await prisma.serviceRequestNotification.update({ where, data: { availableAt: new Date(0) } });
  expect(await flushServiceRequestNotification(notification.id)).toMatchObject({ status: "queued" });
  const { messageId } = await prisma.serviceRequestNotification.findUniqueOrThrow({ where });
  const message = { id: messageId! };
  const outbox = () => prisma.outboxEvent.findUniqueOrThrow({
    where: { idempotencyKey: "conversation.message.requested:" + message.id },
  });
  const { read, attempts } = await readyForWorker(message, outbox);
  const withdraw = () => resolveServiceRequest(owner, request.id, "withdraw");
  const answer = () => createServiceRequestSuccessor({
    ...base, actor: visitor, parentId: request.id, mode: "answer", content: "一百件", summary: "100",
    options: [], reply: { action: "answer", text: "100" }, idempotencyKey: "answer",
  });
  return { ...f, read, attempts, message, outbox, withdraw, answer };
}

describe.skipIf(!enabled)("C018 Matrix follow-up dispatch", () => {
  it.for(["withdraw", "answer"] as const)("skips a follow-up if %s completes during joined_members", async (action, t) => {
    const f = await arrangeMatrixFollowUp(t);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let arrived!: () => void;
    const started = new Promise<void>(resolve => { arrived = resolve; });
    f.onJoined(async () => { arrived(); await pending; });
    const working = f.work();
    await Promise.race([started, working.then(result => { throw new Error("Matrix GET did not start: " + JSON.stringify(result)); })]);
    try { await f[action](); } finally { release(); }
    const result = await working;
    expect(f.sent).toEqual([]);
    expect(result).toMatchObject({ runId: f.message.id, status: "skipped" });
    expect(await f.read()).toMatchObject({
      deliveryStatus: "CANCELED", externalMessageId: null, failureCode: "service_request_notification_obsolete",
    });
    expect(await f.attempts()).toMatchObject([{ status: "CANCELED" }]);
  });

  it("skips a stale worker during joined_members without canceling a newer lease", async t => {
    const f = await arrangeMatrixFollowUp(t);
    f.onJoined(async () => {
      await prisma.outboxEvent.update({
        where: { id: (await f.outbox()).id },
        data: { attemptCount: { increment: 1 } },
      });
    });
    const result = await f.work();
    expect(f.sent).toEqual([]);
    expect(result).toMatchObject({ runId: f.message.id, status: "skipped" });
    expect(await f.read()).toMatchObject({ deliveryStatus: "PROCESSING", externalMessageId: null });
    expect(await f.outbox()).toMatchObject({ status: "PROCESSING", attemptCount: 2 });
  });

  it("respects Matrix Retry-After on reminders and rechecks the pending question before retry", async t => {
    const f = await arrangeMatrixFollowUp(t);
    f.onSend(res => res.writeHead(429, { "Retry-After": "30" }).end('{"errcode":"M_LIMIT_EXCEEDED"}'));
    const started = Date.now();
    expect(await f.work()).toMatchObject({ runId: f.message.id, status: "failed" });
    const failed = await f.outbox();
    expect(failed).toMatchObject({ status: "FAILED", attemptCount: 1 });
    expect.soft(failed.availableAt.getTime()).toBeGreaterThanOrEqual(started + 30_000);
    await f.answer();
    await prisma.outboxEvent.update({ where: { id: failed.id }, data: { availableAt: new Date(0) } });
    await f.work();
    expect(f.sent).toHaveLength(1);
    expect(await f.read()).toMatchObject({ deliveryStatus: "CANCELED", failureCode: "service_request_notification_obsolete" });
  });

  it("allows an answer during PUT and preserves the external receipt", async t => {
    const f = await arrangeMatrixFollowUp(t);
    let signal!: () => void;
    const pending = new Promise<void>(resolve => { signal = resolve; });
    let accept!: () => void;
    f.onSend(res => {
      accept = () => res.end(JSON.stringify({ event_id: f.eventId }));
      signal();
      return res;
    });
    const working = f.work();
    await Promise.race([pending, working.then(() => { throw new Error("Matrix PUT did not start"); })]);
    try { await f.answer(); } finally { accept(); }
    expect(await working).toMatchObject({ runId: f.message.id, status: "completed" });
    expect(f.sent).toHaveLength(1);
    expect(await f.read()).toMatchObject({ deliveryStatus: "SENT", externalMessageId: f.eventId });
    expect(await f.attempts()).toMatchObject([{ status: "PROVIDER_ACCEPTED", externalMessageId: f.eventId }]);
  });
});

describe.skipIf(!enabled)("C018 Telegram operator delivery", () => {
  it.for(["mismatched", "valid"] as const)("checks the chat ID in a %s Telegram receipt", async (kind, t) => {
    const f = await createPrivateChannelFixture("telegram");
    const { message, read, attempts, outbox } = await queueOperatorReply(f);
    const botId = f.binding.connectionId!;
    const telegramBotConnectionId = f.binding.telegramBotConnectionId!;
    const token = botId + ":" + randomUUID();
    const send = vi.fn(async () => Response.json({
      ok: true, result: { message_id: 321, chat: { id: Number(f.externalConversationId) + (kind === "valid" ? 0 : 1) } },
    }));
    vi.stubGlobal("fetch", send);
    vi.stubEnv("CHANNEL_CREDENTIAL_MASTER_KEY", randomBytes(32).toString("base64"));
    vi.stubEnv("CHANNEL_CREDENTIAL_MASTER_KEY_VERSION", "v1");
    t.onTestFinished(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
    const encrypted = encryptTelegramBotToken({ token, telegramBotConnectionId, botId, credentialVersion: 1 });
    const credential = await prisma.telegramBotCredential.create({ data: {
      ...encrypted, telegramBotConnectionId, version: 1, createdBy: f.operator.operatorId,
      ciphertext: Uint8Array.from(encrypted.ciphertext), iv: Uint8Array.from(encrypted.iv), authTag: Uint8Array.from(encrypted.authTag),
      requestId: randomUUID(), idempotencyKey: randomUUID(), activatedAt: new Date(),
    } });
    await prisma.telegramBotConnection.update({ where: { id: telegramBotConnectionId }, data: { activeCredentialId: credential.id } });
    const result = await processNextConversationWork({
      port: 4040, pollMs: 500, telegramConversationPlatformMode: "worker", outboxProcessingLeaseMs: 300_000,
    });
    expect(send).toHaveBeenCalledOnce();
    expect(await claimNextOperatorMessageWorkItem({ telegramWorkerEnabled: true })).toBeNull();
    if (kind === "valid") {
      expect(result).toMatchObject({ runId: message.id, status: "completed" });
      expect(await read()).toMatchObject({ deliveryStatus: "SENT", externalMessageId: "321" });
      expect(await attempts()).toMatchObject([{ status: "PROVIDER_ACCEPTED", externalMessageId: "321" }]);
    } else {
      expect(result).toMatchObject({ runId: message.id, status: "failed" });
      expect(await read()).toMatchObject({
        deliveryStatus: "FAILED", externalMessageId: null, failureCode: "telegram_provider_outcome_unknown",
      });
      expect(await outbox()).toMatchObject({ status: "DEAD_LETTER" });
      expect(await attempts()).toMatchObject([{ status: "DEAD_LETTER", externalMessageId: null }]);
    }
  });
});

describe.skipIf(!enabled)("C018 Matrix receipt persistence", () => {
  it.for([
    ["operator", 1], ["follow-up", 1], ["operator", 5], ["follow-up", 5],
  ] as const)("reconciles the accepted %s lease on attempt %s without fabricating another attempt", async ([kind, attempt], t) => {
    const operator = kind === "operator";
    const f = operator ? await arrangeMatrixReply(t) : await arrangeMatrixFollowUp(t);
    f.onSend(res => res.writeHead(429).end('{"errcode":"M_LIMIT_EXCEEDED"}'));
    const outboxId = (await f.outbox()).id;
    const expire = () => prisma.outboxEvent.update({ where: { id: outboxId }, data: { availableAt: new Date(0) } });
    for (let i = 1; i < attempt; i++) {
      expect(await f.work()).toMatchObject({ runId: f.message.id, status: "failed" });
      await expire();
    }
    const claim = operator ? claimNextOperatorMessageWorkItem : claimNextConversationMessageDeliveryWorkItem;
    const record = operator ? recordOperatorMessageProviderAcceptance : recordConversationMessageProviderAcceptance;
    const receipt = { outboxId, messageId: f.message.id, leaseAttempt: attempt, externalMessageId: f.eventId };
    expect(await claim()).toMatchObject({ outboxId, leaseAttempt: attempt });
    await record(receipt);
    // Model a stopped worker immediately after persisting provider evidence.
    await expire();
    expect(await claim()).toBeNull();
    expect(await claim()).toBeNull();
    expect(await f.read()).toMatchObject({ deliveryStatus: "SENT", externalMessageId: f.eventId, failureCode: null });
    expect(await f.outbox()).toMatchObject({ status: "PROCESSED", attemptCount: attempt });
    expect(await f.attempts()).toHaveLength(attempt);
    expect(f.sent).toHaveLength(attempt - 1);
  });

  it.for(["operator", "follow-up"] as const)("does not reconcile a %s receipt from another connection", async (kind, t) => {
    const operator = kind === "operator";
    const f = operator ? await arrangeMatrixReply(t) : await arrangeMatrixFollowUp(t);
    const claim = operator ? claimNextOperatorMessageWorkItem : claimNextConversationMessageDeliveryWorkItem;
    const record = operator ? recordOperatorMessageProviderAcceptance : recordConversationMessageProviderAcceptance;
    const work = await claim();
    await record({ outboxId: work!.outboxId, messageId: f.message.id, leaseAttempt: 1, externalMessageId: f.eventId });
    await prisma.outboxEvent.update({
      where: { id: work!.outboxId }, data: { availableAt: new Date(0), connectionId: "mismatched-connection" },
    });
    expect(await claim()).toBeNull();
    expect(await f.read()).toMatchObject({ deliveryStatus: "FAILED", externalMessageId: f.eventId });
    expect(await f.outbox()).toMatchObject({ status: "DEAD_LETTER", attemptCount: 1 });
    expect(await f.attempts()).toMatchObject([{ status: "PROVIDER_ACCEPTED", externalMessageId: f.eventId }]);
    expect(f.sent).toEqual([]);
  });

  it.for(["operator", "follow-up"] as const)("only retries the local write for an accepted %s message", async (kind, t) => {
    const f = kind === "operator" ? await arrangeMatrixReply(t) : await arrangeMatrixFollowUp(t);
    const transaction = vi.spyOn(prisma, "$transaction");
    t.onTestFinished(() => { transaction.mockRestore(); });
    f.onSend(res => {
      // The channel transaction is already in progress. The next transaction
      // is the local record*ProviderAcceptance write after the response.
      transaction.mockRejectedValueOnce(new Error("Transient receipt storage failure"));
      return res.end(JSON.stringify({ event_id: f.eventId }));
    });
    expect(await f.work()).toMatchObject({ runId: f.message.id, status: "completed" });
    expect(f.sent).toHaveLength(1);
    expect(await f.read()).toMatchObject({ deliveryStatus: "SENT", externalMessageId: f.eventId });
    expect(await f.attempts()).toMatchObject([{ status: "PROVIDER_ACCEPTED", externalMessageId: f.eventId }]);
    expect(await f.outbox()).toMatchObject({ status: "PROCESSED", attemptCount: 1 });
  });
});

describe.skipIf(!enabled)("C018 Matrix operator delivery", () => {
  it("honors provider backoff and retries the same transaction exactly once", async t => {
    const f = await arrangeMatrixReply(t);
    f.onSend(res => res.writeHead(429, { "Retry-After": "30" }).end('{"errcode":"M_LIMIT_EXCEEDED"}'));
    const started = Date.now();
    expect(await f.work()).toMatchObject({ runId: f.message.id, status: "failed" });
    expect(f.sent, (await f.read()).failureReason ?? "").toEqual([f.expected]);
    const failed = await f.outbox();
    expect(failed).toMatchObject({ status: "FAILED", attemptCount: 1 });
    expect.soft(failed.availableAt.getTime()).toBeGreaterThanOrEqual(started + 30_000);
    expect(await claimNextOperatorMessageWorkItem()).toBeNull();
    expect(await f.read()).toMatchObject({ deliveryStatus: "FAILED", externalMessageId: null });
    await prisma.outboxEvent.update({ where: { id: failed.id }, data: { availableAt: new Date(0) } });
    f.onSend(res => res.end(JSON.stringify({ event_id: f.eventId })));
    expect(await f.work()).toMatchObject({ runId: f.message.id, status: "completed" });
    expect(f.sent).toEqual([f.expected, f.expected]);
    expect(await f.read()).toMatchObject({ deliveryStatus: "SENT", externalMessageId: f.eventId });
    expect(await f.attempts()).toMatchObject([
      { status: "FAILED", attemptNumber: 1 }, { status: "PROVIDER_ACCEPTED", attemptNumber: 2, externalMessageId: f.eventId },
    ]);
    expect(await completeOperatorMessageDelivery({
      outboxId: failed.id, leaseAttempt: 1, messageId: f.message.id, externalMessageId: "$late",
    })).toBe(false);
    expect(await sendOperatorConversationMessage(f.reply)).toMatchObject({ id: f.message.id, externalMessageId: f.eventId });
    expect(await claimNextOperatorMessageWorkItem()).toBeNull();
    expect(await f.outbox()).toMatchObject({ status: "PROCESSED", attemptCount: 2 });
  });

  it("cannot claim or enqueue again while the first send awaits its receipt", async t => {
    const f = await arrangeMatrixReply(t);
    let signal!: () => void;
    const pending = new Promise<void>(resolve => { signal = resolve; });
    let accept!: () => void;
    f.onSend(res => {
      accept = () => res.end(JSON.stringify({ event_id: f.eventId }));
      signal();
      return res;
    });
    const working = f.work();
    await Promise.race([pending, working.then(() => { throw new Error("Matrix send did not start"); })]);
    try {
      expect(await f.read()).toMatchObject({ deliveryStatus: "PROCESSING", externalMessageId: null });
      expect(await claimNextOperatorMessageWorkItem()).toBeNull();
      expect(await sendOperatorConversationMessage(f.reply)).toMatchObject({ id: f.message.id });
    } finally { accept(); }
    expect(await working).toMatchObject({ runId: f.message.id, status: "completed" });
    expect(f.sent).toEqual([f.expected]);
    expect(await f.outbox()).toMatchObject({ status: "PROCESSED", attemptCount: 1 });
  });

  it("keeps a single queued reply through a repeated handback and rejects a late completion", async t => {
    const f = await arrangeMatrixReply(t);
    await Promise.all([returnConversationToAi(f.operator), returnConversationToAi(f.operator)]);
    expect(await prisma.outboxEvent.count({ where: { conversationId: f.principal.conversationId,
      eventType: "operator.message.requested" } })).toBe(1);
    expect(await f.work()).toMatchObject({ runId: f.message.id, status: "completed" });
    const outbox = await f.outbox();
    expect(await completeOperatorMessageDelivery({
      outboxId: outbox.id, leaseAttempt: 1, messageId: f.message.id, externalMessageId: f.eventId,
    })).toBe(false);
    expect(await sendOperatorConversationMessage(f.reply)).toMatchObject({ id: f.message.id, externalMessageId: f.eventId });
    expect(await claimNextOperatorMessageWorkItem()).toBeNull();
    expect(f.sent).toEqual([f.expected]);
    expect(await f.attempts()).toMatchObject([{ status: "PROVIDER_ACCEPTED", externalMessageId: f.eventId }]);
  });

  it("does not retry a successful HTTP response missing its Matrix event ID", async t => {
    const f = await arrangeMatrixReply(t);
    f.onSend(res => res.end("{}"));
    expect(await f.work()).toMatchObject({ runId: f.message.id, status: "failed" });
    expect(await f.read()).toMatchObject({ deliveryStatus: "FAILED", externalMessageId: null, failureCode: "matrix_provider_outcome_unknown" });
    expect(await f.outbox()).toMatchObject({ status: "DEAD_LETTER" });
    expect(await claimNextOperatorMessageWorkItem()).toBeNull();
    expect(f.sent).toEqual([f.expected]);
  });

  it("prevents dispatch if the Matrix audience proof is revoked between attempts", async t => {
    const f = await arrangeMatrixReply(t);
    f.onSend(res => res.writeHead(429).end('{"errcode":"M_LIMIT_EXCEEDED"}'));
    expect(await f.work()).toMatchObject({ runId: f.message.id, status: "failed" });
    await prisma.identityLinkConnectionProof.update({ where: { id: f.proofId }, data: { revokedAt: new Date() } });
    await prisma.outboxEvent.update({ where: { id: (await f.outbox()).id }, data: { availableAt: new Date(0) } });
    expect(await f.work()).toMatchObject({ runId: f.message.id, status: "failed" });
    expect(await f.read()).toMatchObject({ deliveryStatus: "FAILED", externalMessageId: null });
    expect(f.sent).toEqual([f.expected]);
    // No other test should pick up this deliberately parked job.
    await prisma.outboxEvent.update({ where: { id: (await f.outbox()).id }, data: { availableAt: new Date("2099-01-01") } });
  });

  it("rejects the original operator delivery after the channel is reactivated", async t => {
    const f = await arrangeMatrixReply(t);
    await prisma.representativeChannelBinding.update({ where: { id: f.binding.id }, data: { endpointLifecycleRevision: { increment: 1 } } });
    expect(await claimNextOperatorMessageWorkItem()).toBeNull();
    expect(await f.outbox()).toMatchObject({ status: "DEAD_LETTER" });
    expect(await f.read()).toMatchObject({ deliveryStatus: "CANCELED", externalMessageId: null, failureCode: "matrix_channel_lifecycle_reactivated" });
    expect(f.sent).toEqual([]);
  });
});
