// Run only on a migrated disposable database. No cloud, model or external sign-in.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { DELEGATE_OWNER_AUTH_SESSION_COOKIE, DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE,
  signDelegateAuthSession } from "../../packages/web-data/src/auth-session";
import { createRepresentative, saveRepresentativeChannelDraft } from "../../packages/web-data/src/representative-setup";
import { publicCheckoutScope } from "../../apps/reps/app/reps/[slug]/public-checkout-scope";
import { prisma } from "../../packages/web-data/src/prisma";
import { publishWorkbenchRelease } from "../../packages/web-data/tests/workbench-release-fixture";

import { buildWebAudienceKey, resolveWebAudienceContact, resolveWebAudienceConversation } from "../../packages/web-data/src/web-audience";
import { resolvePublicAudienceWalletExternalUserId } from "../../packages/web-data/src/public-audience-principal";
import { createMockRechargeOrder, completeMockRechargeAndPurchaseAgentTokens } from "../../packages/web-data/src/agent-wallet-recharge";
import { AGENT_WALLET_SERVICE_CREDIT_PRODUCT_CODE } from "../../packages/web-data/src/service-entitlements";
import { reserveConversationWalletUsage, settleConversationWalletUsage } from "../../packages/web-data/src/agent-wallet-usage-charge";

async function main() {
  const db = new URL(process.env.DATABASE_URL || "");
  assert.equal(db.hostname, "127.0.0.1");
  assert.equal(db.pathname, "/c018_handoff_http_test");
  assert.equal(process.env.DELEGATE_WORKBENCH_PUBLICATION, "true");
  const secret = randomBytes(32).toString("hex");
  const children: ChildProcess[] = [];
  const stop = () => {
    for (const child of children) {
      if (child.pid && child.exitCode === null && !child.signalCode) {
        try { process.kill(-child.pid, "SIGTERM"); } catch { /* already closed */ }
      }
    }
  };
  process.once("exit", stop);
  async function start(app: string) {
    const probe = createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const bound = probe.address();
    assert(bound && typeof bound !== "string");
    const origin = "http://127.0.0.1:" + bound.port;
    probe.close();
    await once(probe, "close");
    const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(bound.port)], {
      cwd: "apps/" + app, detached: true, stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, DELEGATE_ACCOUNT_SESSION_MODE: "legacy", DELEGATE_AUTH_SESSION_SECRET: secret,
        DELEGATE_DASHBOARD_AUTH_MODE: "required", DELEGATE_AUTH_DEV_LOGIN: "false", NEXT_TELEMETRY_DISABLED: "1",
        NEXT_PUBLIC_DASHBOARD_URL: origin, NEXT_PUBLIC_REPRESENTATIVE_URL: origin, DELEGATE_LOCAL_TRACE_ENABLED: "0" },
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
    const representativeId = rep.id;
    const representativeSlug = rep.slug;
    await saveRepresentativeChannelDraft(rep.slug, rep.knowledgePackRevision,
      { publicMode: true, groupActivation: "always" }, owner.id);
    await publishWorkbenchRelease({ representativeSlug, ownerId: owner.id, publishedBy: owner.id });
    const issuer = "https://c018.invalid";
    const now = Math.floor(Date.now() / 1000);
    const session = { version: 1, provider: "logto", issuedAt: now - 5, expiresAt: now + 1200 } as const;
    async function register() {
      const subject = randomUUID();
      const visitor = await prisma.audienceIdentity.create({ data: {
        audienceKey: buildWebAudienceKey(subject), status: "REGISTERED",
        account: { create: { authIdentities: { create: { provider: "LOGTO", issuer, subject,
          verifiedAt: new Date(), lastAuthenticatedAt: new Date() } } } },
      } });
      await prisma.identityLink.create({ data: { audienceIdentityId: visitor.id, provider: "LOGTO", issuer,
        providerSubject: subject, verifiedAt: new Date(), assuranceLevel: "PLATFORM_VERIFIED" } });
      const login = DELEGATE_AUDIENCE_AUTH_SESSION_COOKIE + "=" + signDelegateAuthSession({ ...session,
        actor: "audience", issuer, subject, audienceIdentityId: visitor.id, audienceId: subject }, secret);
      return { login, audienceId: subject, audienceIdentityId: visitor.id };
    }
    const { login, audienceId, audienceIdentityId } = await register();
    const other = await register();
    const contact = await resolveWebAudienceContact({ representativeId, representativeSlug, audienceId });
    const { id: conversationId } = await resolveWebAudienceConversation({ representativeId, contactId: contact.id, audienceId });
    const externalUserId = await resolvePublicAudienceWalletExternalUserId({ representativeSlug, audienceId, audienceIdentityId });
    const price = await prisma.billingPriceVersion.findFirstOrThrow({ where: {
      billingProduct: { representativeId, kind: "SERVICE_PACKAGE", status: "ACTIVE" },
      status: "ACTIVE", handoffAllowance: "LIMITED",
    }, include: { billingProduct: true } });
    const product = price.billingProduct;
    assert(price.entitlementValidityDays === null, "This fixture uses non-expiring AI credits");
    const order = await createMockRechargeOrder({
      externalUserId, audienceIdentityId, representativeId, productCode: AGENT_WALLET_SERVICE_CREDIT_PRODUCT_CODE,
      billingProductId: product.id, billingPriceVersionId: price.id, productNameSnapshot: product.name,
      productKindSnapshot: product.kind, unitNameSnapshot: "credit", entitlementUnitsSnapshot: price.entitlementUnits,
      handoffAllowanceSnapshot: price.handoffAllowance, handoffUnitsSnapshot: price.handoffUnits,
      handoffServiceLevelSnapshot: price.handoffServiceLevel, handoffValidityDaysSnapshot: price.handoffValidityDays,
      creatorRevenueShareBpsSnapshot: price.creatorRevenueShareBps, platformRevenueShareBpsSnapshot: price.platformRevenueShareBps,
      refundPolicySnapshot: price.refundPolicy, expiryPolicySnapshot: price.expiryPolicy,
      entitlementValidityDaysSnapshot: price.entitlementValidityDays, amountCents: price.amountMinor,
      currency: "CNY", idempotencyKey: randomUUID(),
    });
    const ownerLogin = DELEGATE_OWNER_AUTH_SESSION_COOKIE + "=" + signDelegateAuthSession({ ...session,
      actor: "owner", subject: owner.id, ownerId: owner.id }, secret);
    const web = await start("web");
    const api = web + "/api/dashboard/representatives/" + rep.slug;
    const reps = await start("reps");
    const page = reps + "/reps/" + rep.slug;
    const handoff = page + "/handoff";
    const conversation = api + "/conversations/" + conversationId;
    async function check(label: string, url: string, cookie: string, method: string, expected: number, body?: object) {
      const started = Date.now();
      const pageIdentity = cookie === other.login && label !== "changed visitor" ? other.audienceIdentityId : audienceIdentityId;
      const response = await fetch(url, { method, headers: { origin: new URL(url).origin, cookie,
        ...(url === handoff && { "X-Delegate-Checkout-Scope": publicCheckoutScope(rep.slug, pageIdentity) }),
        "content-type": "application/json" }, ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(60_000) });
      const payload = await response.json().catch(() => ({}));
      console.log(method, label, response.status, Date.now() - started, "ms");
      assert.equal(response.status, expected, label + " " + (payload.code || response.status));
      return payload;
    }
    const billing = api + "/billing-products";
    const catalog = () => check("catalog", billing, ownerLogin, "GET", 200);
    const initial = await catalog();
    assert.equal(initial.representative.freeReplyLimit, 4);
    const version = { productId: product.id, expectedRevision: product.revision, expectedActivePriceVersionId: price.id };
    const plain = { amountMinor: price.amountMinor, entitlementUnits: price.entitlementUnits, handoffAllowance: "NONE" };
    const before = await prisma.rechargeOrder.findUniqueOrThrow({ where: { id: order.id } });
    await check("last package", billing + "/" + product.id + "/archive", ownerLogin, "POST", 409, { expectedRevision: product.revision });
    const edit = { expectedRevision: product.revision, expectedActivePriceVersionId: price.id, price: plain };
    await check("last benefit", billing, ownerLogin, "PUT", 409, { productId: product.id, priceVersion: edit });
    await check("last benefit alternative", billing + "/" + product.id + "/price-versions", ownerLogin, "POST", 409, edit);
    assert.deepEqual(await catalog(), initial);
    await check("pause", billing, ownerLogin, "PATCH", 200, {
      humanInLoop: false, handoffAccessMode: "FREE", removeHandoffFrom: [version],
    });
    assert.deepEqual(await prisma.rechargeOrder.findUniqueOrThrow({ where: { id: order.id } }), before);
    // Settle the original version after it leaves sale.
    const where = { rechargeOrderId: order.id };
    await completeMockRechargeAndPurchaseAgentTokens({ ...where, externalUserId, representativeId,
      amountCents: price.amountMinor, providerEventId: randomUUID(), purchaseIdempotencyKey: randomUUID() });
    await prisma.conversation.update({ where: { id: conversationId }, data: { freeRepliesUsed: 4 } });
    const input = await prisma.message.create({ data: {
      conversationId, senderType: "AUDIENCE", senderId: audienceIdentityId, text: "Fixture", clientMessageId: randomUUID(),
    } });
    const run = await prisma.generationRun.create({ data: { conversationId, inputMessageId: input.id, idempotencyKey: randomUUID() } });
    const reservation = await reserveConversationWalletUsage({
      externalUserId, audienceIdentityId, representativeId, conversationId, generationRunId: run.id,
      tokenAmount: price.entitlementUnits, idempotencyKey: randomUUID(),
    });
    await settleConversationWalletUsage({
      usageChargeId: reservation.usageCharge.id, expectedGenerationRunId: run.id, settledTokenAmount: price.entitlementUnits,
      providerCostCents: 0, provider: "postgres-c018", idempotencyKey: randomUUID(),
    });
    await prisma.generationRun.update({ where: { id: run.id }, data: { status: "COMPLETED", completedAt: new Date() } });
    const credits = async () => (await prisma.agentTokenPurchase.findFirstOrThrow({ where })).remainingTokenAmount;
    const grant = () => prisma.handoffEntitlementGrant.findUniqueOrThrow({ where });
    assert.equal(await credits(), 0);
    assert.equal((await grant()).remainingUses, 2);
    const showButton = async (cookie: string) => {
      const response = await fetch(page, { headers: { cookie }, signal: AbortSignal.timeout(60_000) });
      assert.equal(response.status, 200);
      const html = await response.text();
      return /(?:申请人工|Request a human)<\/button>/.test(html);
    };
    assert.equal(await showButton(other.login), false, "paused for a new visitor");
    assert.equal(await showButton(login), true, "honor a late payment on a retired version");
    const offer = (await catalog()).products.find((p: { id: string }) => p.id === product.id);
    const restore = (target: typeof version) => ({
      humanInLoop: true, handoffAccessMode: "PACKAGE_REQUIRED", addHandoffTo: {
        ...target, expectedHumanInLoop: false, handoffAllowance: "LIMITED", handoffUnits: 3, handoffValidityDays: 8, handoffServiceLevel: "STANDARD",
      },
    });
    await check("stale version", billing, ownerLogin, "PATCH", 409, restore(version));
    await check("confirm package", billing, ownerLogin, "PATCH", 200, restore({
      productId: product.id, expectedRevision: offer.revision, expectedActivePriceVersionId: offer.activePriceVersion.id,
    }));
    const updated = (await catalog()).products.find((p: { id: string }) => p.id === product.id).activePriceVersion;
    assert.deepEqual([updated.amountMinor, updated.entitlementUnits, updated.handoffUnits, updated.handoffValidityDays],
      [price.amountMinor, price.entitlementUnits, 3, 8]);
    assert.equal((await grant()).serviceLevel, "PRIORITY");
    const request = () => ({ action: "request", requestId: randomUUID() });
    await check("anonymous", handoff, "", "POST", 401, request());
    await check("forged", handoff, login, "POST", 400, { ...request(), message: "Forged" });
    await check("changed visitor", handoff, other.login, "POST", 409, request());
    await check("other visitor", handoff, other.login, "POST", 402, request());
    const chat = { message: "套餐咨询", clientMessageId: randomUUID() };
    const policy = await check("policy", page + "/chat", login, "POST", 409, chat);
    const { policyRevision, fingerprint } = policy.governedMemoryDisclosure;
    await check("AI exhausted", page + "/chat", login, "POST", 402, { ...chat, memoryDisclosure: { policyRevision, fingerprint } });
    const send = (body: object) => check("request", handoff, login, "POST", 200, body);
    const first = request();
    const both = await Promise.all([send(first), send(first)]);
    assert.deepEqual(both.map(r => r.replayed).sort(), [false, true]);
    assert.equal((await grant()).reservedUses, 1);
    const history = await check("waiting", page + "/chat", login, "GET", 200);
    assert.equal(history.state, "needs_human");
    assert.ok(history.handoffId && both.every(r => r.handoffId === history.handoffId));
    const supplement = async (phase: string) => {
      const held = await check(phase, page + "/chat", login, "POST", 202, {
        message: "补充信息", clientMessageId: randomUUID(), memoryDisclosure: { policyRevision, fingerprint },
      });
      assert.equal(held.heldForOperator, true);
      assert.equal(held.runId, undefined);
    };
    await supplement("waiting message");
    const cancel = { action: "cancel_request", handoffId: history.handoffId };
    await check("cancel", handoff, login, "PATCH", 200, cancel);
    assert.equal((await grant()).reservedUses, 0);
    await check("late retry", handoff, login, "POST", 409, first);
    await send(request());
    await check("stale cancel", handoff, login, "PATCH", 409, cancel);
    await check("untargeted cancel", handoff, login, "PATCH", 409, { action: "cancel_request" });
    assert.equal((await grant()).reservedUses, 1);
    const pending = await prisma.handoffRequest.findFirstOrThrow({ where: { conversationId, status: "OPEN" } });
    await check("decline", api + "/handoffs/" + pending.id, ownerLogin, "PATCH", 200, { status: "declined" });
    assert.equal((await grant()).reservedUses, 0);
    const current = await send(request());
    const detail = await check("current request", conversation, ownerLogin, "GET", 200);
    assert.equal(detail.activeHandoffId, current.handoffId);
    await check("stale assign", conversation, ownerLogin, "PATCH", 409, { action: "assign", handoffId: pending.id });
    await check("missing target", conversation, ownerLogin, "PATCH", 409, { action: "assign" });
    await check("stale resolve", conversation, ownerLogin, "PATCH", 409, { action: "resolve", handoffId: pending.id });
    assert.equal((await grant()).consumedUses, 0);
    for (let i = 0; i < 2; i++) {
      await check("assign", conversation, ownerLogin, "PATCH", 200, { action: "assign", handoffId: detail.activeHandoffId });
    }
    await check("stale handback", conversation, ownerLogin, "PATCH", 409, { action: "return_to_ai", handoffId: pending.id });
    await supplement("active message");
    const taken = await prisma.handoffRequest.findFirstOrThrow({ where: { conversationId, status: "ACCEPTED" } });
    await check("stale close", api + "/handoffs/" + taken.id, ownerLogin, "PATCH", 409, { status: "closed" });
    const reply = { kind: "reply", text: "人工答复已送达", clientMessageId: randomUUID() };
    for (let i = 0; i < 2; i++) {
      await check("reply", conversation, ownerLogin, "POST", 201, reply);
    }
    const result = await check("visible", page + "/chat", login, "GET", 200);
    assert.equal(result.messages.filter((m: {text: string}) => m.text === reply.text).length, 1);
    const balance = await grant();
    assert.deepEqual([balance.reservedUses, balance.consumedUses, balance.remainingUses], [0, 1, 1]);
    const ledger = await prisma.handoffEntitlementLedgerEntry.findMany({ where: { grantId: balance.id } });
    assert.deepEqual(ledger.map(l => l.kind).sort(), ["CONSUME", "GRANT", "RELEASE", "RELEASE", "RESERVE", "RESERVE", "RESERVE"]);
    assert.equal(await credits(), 0);
    assert.equal(await prisma.generationRun.count({ where: { conversationId } }), 1);
    console.log("C018 HTTP paid handoff passed");
  } finally {
    stop();
    await prisma.$disconnect();
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
