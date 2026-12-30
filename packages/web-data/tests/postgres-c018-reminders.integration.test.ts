import { afterAll, afterEach, describe, expect, it } from "vitest";
import { c008Fixture, serviceRequestPostgresEnabled } from "./c008-postgres-fixture";
import { prisma } from "../src/prisma";
import {
  claimNextConversationMessageDeliveryWorkItem,
  checkFollowUpBeforeDispatch,
  getPublicConversationHistory,
  recordConversationMessageProviderAcceptance,
  completeConversationMessageDelivery as complete,
  retryConversationMessageDelivery as retry,
} from "../src/conversation-platform";
import { createServiceRequest, createServiceRequestSuccessor, resolveServiceRequest } from "../src/service-requests";
import { flushServiceRequestNotification as flush } from "../src/service-request-notifications";

// claimNext... consumes a global queue. Run in a fresh, dedicated database only.
const enabled = serviceRequestPostgresEnabled() && new URL(process.env.DATABASE_URL!).pathname === "/c018_reminders_test";
afterAll(async () => { if (enabled) await prisma.$disconnect(); });

const conversations: string[] = [];
afterEach(async () => {
  // Never let a previous case's unconsumed outbox affect the next claim.
  if (conversations.length) await prisma.outboxEvent.updateMany({
    where: { conversationId: { in: conversations.splice(0) } },
    data: { availableAt: new Date("2099-01-01") },
  });
});

async function claim() {
  // Expose only this case's queued work, independently of host/DB clock skew.
  await prisma.outboxEvent.updateMany({
    where: { conversationId: { in: conversations }, status: "PENDING" },
    data: { availableAt: new Date(0) },
  });
  return claimNextConversationMessageDeliveryWorkItem();
}

async function scenario(channel: "web" | "telegram" = "web") {
  const f = await c008Fixture();
  const { conversationId, actor: visitor, representativeVersionId } = f.context;
  conversations.push(conversationId);
  if (channel === "telegram") {
    await prisma.conversation.update({ where: { id: conversationId }, data: { sourceChannel: channel } });
    const connectionId = "70" + Date.now();
    const bot = await prisma.telegramBotConnection.create({ data: {
      ownerId: f.owner.id, scope: "OWNER_MANAGED", botId: connectionId, username: "synthetic_" + connectionId + "_bot",
      displayName: "合成测试", status: "ACTIVE", healthStatus: "HEALTHY", credentialRevision: 1,
    } });
    const binding = await prisma.representativeChannelBinding.create({ data: {
      representativeId: f.rep.id, kind: "TELEGRAM", transport: "TELEGRAM", sourceProvider: "TELEGRAM", connectionId,
      status: "CONNECTED", healthStatus: "HEALTHY", desiredState: "ACTIVE", endpointAssignmentRevision: 1,
      endpointLifecycleRevision: 1, telegramBotConnectionId: bot.id,
    } });
    await prisma.conversationChannelBinding.create({ data: {
      conversationId, kind: "TELEGRAM", externalConversationId: "synthetic", connectionId,
      representativeBindingId: binding.id, representativeAssignmentRevision: 1, transport: "TELEGRAM", sourceProvider: "TELEGRAM",
    } });
  }
  const base = { kind: "discount", ruleIds: ["discount"], representativeVersionId };
  const first = await createServiceRequest({ ...base, actor: visitor, conversationId, content: "申请八折", summary: "八折", idempotencyKey: "first" });
  if (channel === "web") {
    const initial = await claim();
    expect(initial?.conversationId).toBe(conversationId);
    expect(await complete(initial!)).toBe(true);
  }
  const ask = async () => {
    const request = await createServiceRequestSuccessor({
      ...base, actor: f.ownerActor, parentId: first.id, mode: "follow_up",
      content: "需要多少件", summary: "确认数量", options: [], reply: { action: "follow_up" }, idempotencyKey: "ask",
    });
    const notification = await prisma.serviceRequestNotification.findUniqueOrThrow({ where: { requestId: request.id } });
    const withdraw = () => resolveServiceRequest(f.ownerActor, request.id, "withdraw");
    const answer = () => createServiceRequestSuccessor({
      ...base, actor: visitor, parentId: request.id, mode: "answer", content: "一百件", summary: "100",
      options: [], reply: { action: "answer", text: "100" }, idempotencyKey: "answer",
    });
    return { request, notification, withdraw, answer };
  };
  const history = async () => (await getPublicConversationHistory({
    representativeSlug: f.rep.slug, audienceIdentityId: f.audience.id, audienceId: f.audienceId,
  })).messages.map(message => message.id);
  return { ...f, first, conversationId, ask, history };
}

describe.skipIf(!enabled)("C018 service notification delivery", () => {
  it.each(["withdraw", "answer", "reject"] as const)("skips a stale follow-up before private-channel enqueue after %s", async action => {
    const f = await scenario("telegram");
    const { request, notification, withdraw, answer } = await f.ask();
    if (action === "withdraw") await withdraw();
    if (action === "answer") await answer();
    if (action === "reject") await resolveServiceRequest(f.context.actor, request.id, "rejected");
    expect(await flush(notification.id)).toMatchObject({ processed: true, status: "canceled" });
    expect(await prisma.outboxEvent.count({ where: { conversationId: f.conversationId } })).toBe(0);
    expect(await flush(notification.id)).toEqual({ processed: false });
  });
  it("does not queue the original follow-up against another conversation", async () => {
    const f = await scenario("telegram");
    const { notification } = await f.ask();
    const other = await scenario("telegram");
    await prisma.serviceRequestNotification.update({ where: { id: notification.id }, data: { conversationId: other.conversationId } });
    expect(await flush(notification.id)).toMatchObject({ status: "canceled" });
    expect(await prisma.outboxEvent.count({ where: { conversationId: other.conversationId } })).toBe(0);
  });
  it("revalidates an external follow-up before dispatch without canceling another lease", async () => {
    const f = await scenario("telegram");
    const { notification, withdraw, request } = await f.ask();
    await flush(notification.id);
    const work = (await claim())!;
    expect(work).toMatchObject({ channel: "telegram", followUpRequestId: request.id });
    expect(await checkFollowUpBeforeDispatch(work)).toBe(true);
    await withdraw();
    expect(await checkFollowUpBeforeDispatch({ ...work, leaseAttempt: work.leaseAttempt + 1 })).toBe(false);
    const status = async () => (await prisma.message.findUniqueOrThrow({ where: { id: work.messageId } })).deliveryStatus;
    expect(await status()).toBe("PROCESSING");
    expect(await checkFollowUpBeforeDispatch(work)).toBe(false);
    expect(await status()).toBe("CANCELED");
  });
  it("preserves an external receipt even when the visitor answered during dispatch", async () => {
    const f = await scenario("telegram");
    const { notification, answer } = await f.ask();
    await flush(notification.id);
    const work = (await claim())!;
    expect(await checkFollowUpBeforeDispatch(work)).toBe(true);
    await answer();
    const accepted = { ...work, externalMessageId: "test-channel-receipt" };
    await recordConversationMessageProviderAcceptance(accepted);
    expect(await checkFollowUpBeforeDispatch(work)).toBe(false);
    expect(await complete(accepted)).toBe(true);
    expect(await claim()).toBeNull();
    expect(await prisma.message.findUniqueOrThrow({ where: { id: work.messageId } }))
      .toMatchObject({ deliveryStatus: "SENT", externalMessageId: accepted.externalMessageId });
  });
  it("limits public history to delivered Web follow-ups and preserves the receipt after an answer", async () => {
    const f = await scenario();
    const { notification, answer } = await f.ask();
    await flush(notification.id);
    const { messageId } = await prisma.serviceRequestNotification.findUniqueOrThrow({ where: { id: notification.id } });
    expect(messageId).toBeTruthy();
    expect.soft(await f.history()).not.toContain(messageId);
    const work = (await claim())!;
    expect(work.messageId).toBe(messageId);
    expect.soft(await f.history()).not.toContain(messageId);
    expect(await complete(work)).toBe(true);
    expect(await f.history()).toContain(messageId);
    await answer();
    expect(await f.history()).toContain(messageId);
    await prisma.message.update({ where: { id: work.messageId }, data: { retentionExpiresAt: new Date(0) } });
    expect.soft(await f.history()).not.toContain(messageId);
  });
  it("excludes a canceled reminder from public history", async () => {
    const f = await scenario();
    const { withdraw } = await f.ask();
    const work = (await claim())!;
    await withdraw();
    expect(await complete(work)).toBe(false);
    expect(await f.history()).not.toContain(work.messageId);
  });
  it("ignores a withdrawn web follow-up already queued by the event writer", async () => {
    const f = await scenario();
    const { request, withdraw } = await f.ask();
    await withdraw();
    expect(await claim()).toBeNull();
    const event = await prisma.message.findUniqueOrThrow({ where: { conversationId_clientMessageId: {
      conversationId: f.conversationId, clientMessageId: "request:" + request.id + ":pending",
    } } });
    expect(event.deliveryStatus).toBe("CANCELED");
  });
  it("skips a reminder whose message expired in the outbox", async () => {
    const f = await scenario();
    const { notification } = await f.ask();
    await flush(notification.id);
    const queued = await prisma.serviceRequestNotification.findUniqueOrThrow({ where: { id: notification.id } });
    await prisma.message.update({ where: { id: queued.messageId! }, data: { retentionExpiresAt: new Date(0) } });
    expect(await claim()).toBeNull();
    expect((await prisma.message.findUniqueOrThrow({ where: { id: queued.messageId! } })).deliveryStatus).toBe("CANCELED");
  });
  it("stops a withdrawn follow-up after claim, before web visibility", async () => {
    const f = await scenario();
    const { notification, withdraw } = await f.ask();
    await flush(notification.id);
    const work = (await claim())!;
    await withdraw();
    expect(await complete(work)).toBe(false);
    expect((await prisma.message.findUniqueOrThrow({ where: { id: work.messageId } })).deliveryStatus).toBe("CANCELED");
  });
  it("keeps a claimed message in flight when the notification worker catches up", async () => {
    const f = await scenario();
    const { notification } = await f.ask();
    const work = await claim();
    expect(work?.conversationId).toBe(f.conversationId);
    const results = await Promise.all([flush(notification.id), flush(notification.id)]);
    expect(results.filter(result => result.processed)).toHaveLength(1);
    expect(await complete(work!)).toBe(true);
    expect(await claim()).toBeNull();
  });
  it("does not redeliver a follow-up after a failed attempt and withdrawal", async () => {
    const f = await scenario();
    const { withdraw, notification } = await f.ask();
    await flush(notification.id);
    const work = (await claim())!;
    await retry({ ...work, errorMessage: "pre-send failure" });
    await withdraw();
    await prisma.outboxEvent.update({ where: { id: work.outboxId }, data: { availableAt: new Date(0) } });
    expect(await claim()).toBeNull();
    expect((await prisma.message.findUniqueOrThrow({ where: { id: work.messageId } })).deliveryStatus).toBe("CANCELED");
  });
  it("leaves a provider-unknown attempt unresolved after withdrawal", async () => {
    const f = await scenario();
    const { withdraw, notification } = await f.ask();
    await flush(notification.id);
    const work = (await claim())!;
    await withdraw();
    await prisma.outboxEvent.update({ where: { id: work.outboxId }, data: { availableAt: new Date(0) } });
    expect(await claim()).toBeNull();
    expect(await prisma.message.findUniqueOrThrow({ where: { id: work.messageId } })).toMatchObject({
      deliveryStatus: "FAILED", failureCode: "provider_outcome_unknown_after_lease_expiry",
    });
  });
  it("delivers the final decision once and preserves its receipt", async () => {
    const f = await scenario();
    await resolveServiceRequest(f.ownerActor, f.first.id, "accepted");
    const notification = await prisma.serviceRequestNotification.findUniqueOrThrow({ where: { requestId: f.first.id } });
    const work = (await claim())!;
    expect(work.text).toContain("同意");
    expect(await complete(work)).toBe(true);
    await flush(notification.id);
    expect(await claim()).toBeNull();
    expect((await prisma.message.findUniqueOrThrow({ where: { id: work.messageId } })).deliveryStatus).toBe("SENT");
  });
});
