import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  PaymentProviderOperationLeaseLostError:
    class PaymentProviderOperationLeaseLostError extends Error {
      readonly code = "PAYMENT_PROVIDER_OPERATION_LEASE_LOST";
    },
  PublicServicePackageError: class PublicServicePackageError extends Error {
    readonly code: string;

    constructor(code: string) {
      super(code);
      this.code = code;
    }
  },
  assertAuthenticatedPublicAudiencePrincipal: vi.fn(),
  claimPaymentProviderOperation: vi.fn(),
  completeMockRechargeAndPurchaseAgentTokens: vi.fn(),
  createPaymentProviderOperationScopeKey: vi.fn(),
  createRechargeOrder: vi.fn(),
  createMockRechargeOrder: vi.fn(),
  createWeChatPayApiV3PaymentProviderAdapter: vi.fn(),
  getPublicAgentWalletState: vi.fn(),
  getPurchasedHandoffEntitlementSummary: vi.fn(),
  getPublicRepresentativeRuntime: vi.fn(),
  getUserAgentWalletBalance: vi.fn(),
  loadWeChatPayProcessingConfigFromEnv: vi.fn(),
  listPublicServicePackages: vi.fn(),
  lockPaymentProviderOperationLease: vi.fn(),
  resolveWeChatPayReleaseFlags: vi.fn(),
  isVerifiedPrivateChannelIdentityBinding: vi.fn(),
  listActivePrivateChannelIdentityBindings: vi.fn(),
  resolvePublicAudienceWalletExternalUserId: vi.fn(),
  resolvePublicServicePackage: vi.fn(),
  resolveRepresentativeTelegramBotConnectionId: vi.fn(),
  agentTokenPurchaseFindFirst: vi.fn(),
  rechargeOrderFindFirst: vi.fn(),
  rechargeOrderFindMany: vi.fn(),
  rechargeOrderFindUnique: vi.fn(),
  representativeFindUnique: vi.fn(),
  readWeChatPayCheckoutExpiresAt: vi.fn(),
  releasePaymentProviderOperation: vi.fn(),
  renewPaymentProviderOperationLease: vi.fn(),
  reverseAgentTokenPurchase: vi.fn(),
  resolveWebAudienceContact: vi.fn(),
  publicAudiencePrincipalErrorStatus: vi.fn(),
  resolvePublicAudienceRequestPrincipal: vi.fn(),
  setPublicAudienceSessionCookie: vi.fn(),
  principalRevalidate: vi.fn(),
  cookieGet: vi.fn(),
}));

vi.mock("@delegate/web-data", () => ({
  AGENT_WALLET_SERVICE_CREDIT_PRODUCT_CODE:
    "agent-wallet:service-credit:v1",
  AGENT_WALLET_TIP_PRODUCT_CODE: "agent-wallet:tip:v1",
  AgentWalletReconciliationError: class AgentWalletReconciliationError
    extends Error {},
  PaymentProviderOperationLeaseLostError:
    mocks.PaymentProviderOperationLeaseLostError,
  PublicServicePackageError: mocks.PublicServicePackageError,
  RechargePaymentConflictError: class RechargePaymentConflictError
    extends Error {},
  WeChatPayConfigurationError: class WeChatPayConfigurationError
    extends Error {},
  WeChatPayProtocolError: class WeChatPayProtocolError extends Error {},
  WalletIdempotencyConflictError: class WalletIdempotencyConflictError
    extends Error {},
  claimPaymentProviderOperation: mocks.claimPaymentProviderOperation,
  completeMockRechargeAndPurchaseAgentTokens:
    mocks.completeMockRechargeAndPurchaseAgentTokens,
  createPaymentProviderOperationScopeKey:
    mocks.createPaymentProviderOperationScopeKey,
  createRechargeOrder: mocks.createRechargeOrder,
  createMockRechargeOrder: mocks.createMockRechargeOrder,
  createWeChatPayApiV3PaymentProviderAdapter:
    mocks.createWeChatPayApiV3PaymentProviderAdapter,
  getPublicAgentWalletState: mocks.getPublicAgentWalletState,
  getPurchasedHandoffEntitlementSummary:
    mocks.getPurchasedHandoffEntitlementSummary,
  getPublicRepresentativeRuntime: mocks.getPublicRepresentativeRuntime,
  getUserAgentWalletBalance: mocks.getUserAgentWalletBalance,
  loadWeChatPayProcessingConfigFromEnv:
    mocks.loadWeChatPayProcessingConfigFromEnv,
  listPublicServicePackages: mocks.listPublicServicePackages,
  listPublicCommerceProducts: (...args: unknown[]) =>
    mocks.listPublicServicePackages(...args),
  lockPaymentProviderOperationLease:
    mocks.lockPaymentProviderOperationLease,
  isVerifiedPrivateChannelIdentityBinding:
    mocks.isVerifiedPrivateChannelIdentityBinding,
  listActivePrivateChannelIdentityBindings:
    mocks.listActivePrivateChannelIdentityBindings,
  privateChannelIdentityProviders: {
    telegram: "TELEGRAM",
    matrix: "MATRIX",
  },
  resolvePublicAudienceWalletExternalUserId:
    mocks.resolvePublicAudienceWalletExternalUserId,
  resolvePublicServicePackage: mocks.resolvePublicServicePackage,
  resolvePublicCommerceProduct: (...args: unknown[]) =>
    mocks.resolvePublicServicePackage(...args),
  resolveRepresentativeTelegramBotConnectionId:
    mocks.resolveRepresentativeTelegramBotConnectionId,
  resolveWeChatPayReleaseFlags:
    mocks.resolveWeChatPayReleaseFlags,
  prisma: {
    agentTokenPurchase: {
      findFirst: mocks.agentTokenPurchaseFindFirst,
    },
    rechargeOrder: {
      findFirst: mocks.rechargeOrderFindFirst,
      findMany: mocks.rechargeOrderFindMany,
      findUnique: mocks.rechargeOrderFindUnique,
    },
    representative: {
      findUnique: mocks.representativeFindUnique,
    },
  },
  readWeChatPayCheckoutExpiresAt:
    mocks.readWeChatPayCheckoutExpiresAt,
  releasePaymentProviderOperation: mocks.releasePaymentProviderOperation,
  renewPaymentProviderOperationLease:
    mocks.renewPaymentProviderOperationLease,
  reverseAgentTokenPurchase: mocks.reverseAgentTokenPurchase,
  resolveWebAudienceContact: mocks.resolveWebAudienceContact,
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: mocks.cookieGet,
  }),
}));

vi.mock("../app/reps/[slug]/public-principal", () => ({
  assertAuthenticatedPublicAudiencePrincipal:
    mocks.assertAuthenticatedPublicAudiencePrincipal,
  publicAudiencePrincipalErrorStatus: mocks.publicAudiencePrincipalErrorStatus,
  resolvePublicAudienceRequestPrincipal:
    mocks.resolvePublicAudienceRequestPrincipal,
  setPublicAudienceSessionCookie: mocks.setPublicAudienceSessionCookie,
}));

import {
  GET as readWalletState,
  POST as createRecharge,
} from "../app/reps/[slug]/recharge/route";
import { POST as completeRecharge } from "../app/reps/[slug]/recharge/[id]/mock-success/route";
import { POST as reverseRechargePurchase } from "../app/reps/[slug]/recharge/[id]/mock-reversal/route";
import { publicCheckoutScope } from "../app/reps/[slug]/public-checkout-scope";
import { publicCheckoutTerms } from "../app/reps/[slug]/public-wallet-client";

const originalNodeEnv = process.env["NODE_ENV"];

describe("public commerce security", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    restoreEnv("NODE_ENV", "development");
    enableWeChatPay();
    mocks.loadWeChatPayProcessingConfigFromEnv.mockReturnValue({
      appId: "wx_app",
    });
    mocks.createWeChatPayApiV3PaymentProviderAdapter.mockReturnValue({
      provider: "WECHAT_PAY",
    });
    mocks.createPaymentProviderOperationScopeKey.mockReturnValue(
      "a".repeat(64),
    );
    mocks.claimPaymentProviderOperation.mockResolvedValue({
      claimed: true,
      scopeKey: "a".repeat(64),
      leaseToken: "wechat-create-lease-1",
      leaseExpiresAt: new Date("2026-07-27T12:01:15.000Z"),
      nextAllowedAt: new Date("2026-07-27T12:00:10.000Z"),
    });
    mocks.lockPaymentProviderOperationLease.mockResolvedValue(true);
    mocks.releasePaymentProviderOperation.mockResolvedValue(true);
    mocks.renewPaymentProviderOperationLease.mockResolvedValue(
      new Date("2026-07-27T12:01:15.000Z"),
    );
    mocks.getPublicRepresentativeRuntime.mockResolvedValue({
      status: "available",
      accessMode: "TRIAL_THEN_CREDITS",
      setup: {
        id: "rep-1",
        slug: "delegate",
        humanInLoop: true,
      },
    });
    mocks.resolvePublicAudienceRequestPrincipal.mockResolvedValue({
      principal: {
        mode: "authenticated",
        audienceId: "aud_current_visitor",
        audienceIdentityId: "identity-1",
        businessKey: "audience:identity-1",
      },
      sessionState: {
        audienceId: "aud_current_visitor",
        sessionToken: "session-token",
        expiresAt: "2026-07-30T00:00:00.000Z",
      },
      revalidate: mocks.principalRevalidate,
    });
    mocks.assertAuthenticatedPublicAudiencePrincipal.mockImplementation(
      (principal: { mode?: string }) => {
        if (principal.mode !== "authenticated") {
          const error = new Error("authentication_required");
          Object.assign(error, { code: "authentication_required" });
          throw error;
        }
      },
    );
    mocks.resolvePublicAudienceWalletExternalUserId.mockResolvedValue(
      "web:delegate:aud_current_visitor",
    );
    mocks.listPublicServicePackages.mockResolvedValue([
      {
        productId: "product-1",
        priceVersionId: "price-1",
        kind: "SERVICE_PACKAGE",
        sortOrder: 0,
        isRecommended: false,
        name: "20 次服务包",
        description: null,
        amountCents: 2000,
        currency: "CNY",
        entitlementUnits: 2000,
        unitName: "credit",
        handoffAllowance: "NONE",
        handoffUnits: null,
        handoffServiceLevel: null,
        handoffValidityDays: null,
        refundPolicy: "FULL_WHEN_UNUSED",
        expiryPolicy: "NEVER_EXPIRES",
      },
    ]);
    mocks.resolvePublicServicePackage.mockResolvedValue({
      productId: "product-1",
      priceVersionId: "price-1",
      kind: "SERVICE_PACKAGE",
      sortOrder: 0,
      isRecommended: false,
      name: "20 次服务包",
      description: null,
      amountCents: 2000,
      currency: "CNY",
      entitlementUnits: 2000,
      unitName: "credit",
      handoffAllowance: "NONE",
      handoffUnits: null,
      handoffServiceLevel: null,
      handoffValidityDays: null,
      creatorRevenueShareBps: 2000,
      platformRevenueShareBps: 8000,
      refundPolicy: "FULL_WHEN_UNUSED",
      expiryPolicy: "NEVER_EXPIRES",
      entitlementValidityDays: null,
    });
    mocks.publicAudiencePrincipalErrorStatus.mockImplementation(
      (error: { code?: string }) =>
        error?.code === "authentication_required" ? 401 : null,
    );
    mocks.resolveRepresentativeTelegramBotConnectionId.mockResolvedValue(
      "8718299151",
    );
    mocks.listActivePrivateChannelIdentityBindings.mockResolvedValue([
      {
        provider: "TELEGRAM",
        providerSubject: "123456",
        issuer: "delegate-managed-bot",
        connectionId: "8718299151",
        verifiedAt: "2026-07-27T00:00:00.000Z",
        assuranceLevel: "PLATFORM_VERIFIED",
      },
    ]);
    mocks.isVerifiedPrivateChannelIdentityBinding.mockReturnValue(true);
    mocks.resolveWebAudienceContact.mockResolvedValue({
      audienceIdentityId: "identity-1",
      displayName: "Visitor",
    });
    mocks.rechargeOrderFindUnique.mockResolvedValue(null);
    mocks.rechargeOrderFindFirst.mockResolvedValue(null);
    mocks.rechargeOrderFindMany.mockResolvedValue([]);
    mocks.representativeFindUnique.mockResolvedValue({
      handoffAccessMode: "PACKAGE_REQUIRED",
      tipsEnabled: true,
    });
    mocks.getPurchasedHandoffEntitlementSummary.mockResolvedValue({
      audienceIdentityId: "identity-1",
      representativeId: "rep-1",
      hasUnlimited: false,
      limitedRemainingUses: 2,
      highestServiceLevel: "PRIORITY",
      activeGrants: [{
        id: "grant-secret",
        rechargeOrderId: "order-secret",
        audienceIdentityId: "identity-1",
        representativeId: "rep-1",
        billingPriceVersionId: "price-1",
        allowance: "LIMITED",
        serviceLevel: "PRIORITY",
        grantedUses: 3,
        remainingUses: 2,
        reservedUses: 0,
        consumedUses: 1,
        status: "ACTIVE",
        startsAt: "2026-07-27T00:00:00.000Z",
        expiresAt: "2026-08-27T00:00:00.000Z",
      }],
    });
    mocks.readWeChatPayCheckoutExpiresAt.mockImplementation(
      (value: unknown) => {
        const rawPayload =
          typeof value === "object"
          && value !== null
          && "rawPayload" in value
            ? (value as {
                rawPayload?: { expiresAt?: unknown };
              }).rawPayload
            : null;
        return typeof rawPayload?.expiresAt === "string"
          ? rawPayload.expiresAt
          : null;
      },
    );
    mocks.createMockRechargeOrder.mockResolvedValue({
      id: "order-1",
      status: "requires_payment",
    });
    mocks.createRechargeOrder.mockResolvedValue({
      id: "wechat-order-1",
      amountCents: 2000,
      currency: "CNY",
      provider: "wechat_pay",
      status: "requires_payment",
      checkoutUrl: "weixin://wxpay/bizpayurl?pr=redacted",
      checkoutExpiresAt: "2026-07-30T00:10:00.000Z",
      paidAt: null,
      cashBalanceCents: 0,
      externalUserId: "must-not-leak",
      userWalletId: "must-not-leak",
    });
    mocks.getPublicAgentWalletState.mockResolvedValue({
      summary: {
        currency: "CNY",
        cashBalanceCents: 0,
        serviceCreditsAvailable: 8,
        serviceCreditsReserved: 2,
        serviceCreditsPurchased: 12,
        serviceCreditsConsumed: 2,
      },
      orders: [],
      purchases: [],
      refunds: [],
    });
    mocks.completeMockRechargeAndPurchaseAgentTokens.mockResolvedValue({
      productKind: "SERVICE_PACKAGE",
      rechargeOrder: {
        id: "order-1",
        status: "paid",
        amountCents: 2000,
        currency: "CNY",
        provider: "mock",
        checkoutUrl: null,
        checkoutExpiresAt: null,
        billingProductId: "product-1",
        billingPriceVersionId: "price-1",
        productNameSnapshot: "Starter",
        productKindSnapshot: "SERVICE_PACKAGE",
        entitlementUnitsSnapshot: 2_000,
        unitNameSnapshot: "credit",
        handoffAllowanceSnapshot: "LIMITED",
        handoffUnitsSnapshot: 2,
        handoffServiceLevelSnapshot: "PRIORITY",
        handoffValidityDaysSnapshot: 30,
        userWalletId: "wallet-internal-1",
        externalUserId: "web:delegate:aud_current_visitor",
        representativeId: "rep-1",
        creatorRevenueShareBpsSnapshot: 8_000,
        platformRevenueShareBpsSnapshot: 2_000,
        cashBalanceCents: 0,
      },
      tokenPurchase: {
        id: "purchase-1",
        userWalletId: "wallet-internal-1",
        userAgentWalletId: "user-agent-wallet-internal-1",
        agentWalletId: "agent-wallet-internal-1",
        audienceIdentityId: "identity-1",
        representativeId: "rep-1",
        entitlementAccountId: "entitlement-internal-1",
        creatorEarningId: "earning-internal-1",
        tokenAmount: 2_000,
        remainingTokenAmount: 2_000,
        reservedTokenAmount: 0,
        currency: "CNY",
        cashBalanceCents: 0,
        availableTokenAmount: 2000,
      },
      fulfillment: {
        kind: "SERVICE_PACKAGE",
        tokenPurchase: { id: "purchase-1" },
        handoffEntitlement: { id: "grant-internal-1" },
      },
    });
    mocks.agentTokenPurchaseFindFirst.mockResolvedValue({
      id: "purchase-1",
      userWallet: {
        externalUserId: "web:delegate:aud_current_visitor",
      },
    });
    mocks.reverseAgentTokenPurchase.mockResolvedValue({
      purchaseId: "purchase-1",
      status: "reversed",
      tokenAmount: 2000,
      remainingTokenAmount: 0,
      reversedAmountCents: 2000,
      cashBalanceCents: 2000,
      currency: "CNY",
    });
    mocks.getUserAgentWalletBalance.mockResolvedValue({
      availableTokenAmount: 0,
      reservedTokenAmount: 0,
    });
  });

  afterEach(() => {
    restoreEnv("NODE_ENV", originalNodeEnv);
    vi.restoreAllMocks();
  });

  it("does not expose the mock payment completion route in production", async () => {
    restoreEnv("NODE_ENV", "production");

    const response = await completeRecharge(
      new Request("http://localhost/reps/delegate/recharge/order-1/mock-success", {
        method: "POST",
      }),
      { params: Promise.resolve({ slug: "delegate", id: "order-1" }) },
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.getPublicRepresentativeRuntime).not.toHaveBeenCalled();
    expect(mocks.completeMockRechargeAndPurchaseAgentTokens).not.toHaveBeenCalled();
  });

  it("does not restore or create an order on another tab's newly signed-in account", async () => {
    enableWeChatPay();
    const headers = { "X-Delegate-Checkout-Scope": publicCheckoutScope("delegate", "previous-identity") };
    const url = "http://localhost/reps/delegate/recharge";
    const context = { params: Promise.resolve({ slug: "delegate" }) };
    const read = await readWalletState(new Request(url, { headers }), context);
    const write = await createRecharge(new Request(url, {
      headers, method: "POST", body: JSON.stringify({ billingPriceVersionId: "price-1" }),
    }), context);
    for (const response of [read, write]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "checkout_account_changed" });
    }
    expect(mocks.getPublicAgentWalletState).not.toHaveBeenCalled();
    expect(mocks.claimPaymentProviderOperation).not.toHaveBeenCalled();
    expect(mocks.createRechargeOrder).not.toHaveBeenCalled();
  });

  it.each(["amount", "allowance", "access", "missing product"])("rechecks %s under both owner locks before writing a new order", async change => {
    enableWeChatPay();
    const settings = { accessMode: "CREDITS_ONLY", handoffAccessMode: "PACKAGE_REQUIRED", humanInLoop: true, tipsEnabled: false } as const;
    const product = await mocks.resolvePublicServicePackage();
    // Exclude the fixture factory call from the route's lookup count.
    mocks.resolvePublicServicePackage.mockClear().mockResolvedValueOnce(product).mockResolvedValueOnce({
      ...product,
      ...(change === "amount" ? { amountCents: product.amountCents + 1 } : {}),
      ...(change === "allowance" ? { handoffAllowance: "UNLIMITED" } : {}),
    });
    const tx = {
      $queryRaw: vi.fn()
        .mockResolvedValueOnce([change === "access" ? { ...settings, handoffAccessMode: "FREE" } : settings])
        .mockResolvedValueOnce(change === "missing product" ? [] : [{ id: product.productId }]),
    };
    mocks.createRechargeOrder.mockImplementationOnce(async input => {
      await input.creationFence.lockBeforeLocalCreate(tx);
      throw new Error("unreachable provider create");
    });
    const response = await createRecharge(new Request("http://localhost/reps/delegate/recharge", {
      headers: { "X-Delegate-Checkout-Scope": publicCheckoutScope("delegate", "identity-1") },
      method: "POST", body: JSON.stringify({
        billingPriceVersionId: product.priceVersionId,
        checkoutTerms: publicCheckoutTerms(product, settings),
      }),
    }), { params: Promise.resolve({ slug: "delegate" }) });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    const [settingsLock, productLock] = tx.$queryRaw.mock.calls;
    expect(settingsLock![0].join("?")).toMatch(/FROM "Representative".*FOR SHARE/);
    expect(productLock![0].join("?").replace(/\s+/g, " ")).toContain(
      'FROM "BillingProduct" WHERE "id" = ? AND "representativeId" = ? FOR SHARE',
    );
    expect(productLock!.slice(1)).toEqual([product.productId, settingsLock![1]]);
    expect(mocks.resolvePublicServicePackage).toHaveBeenCalledTimes(change === "missing product" ? 1 : 2);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "checkout_terms_changed" });
    expect(mocks.renewPaymentProviderOperationLease).not.toHaveBeenCalled();
    expect(mocks.releasePaymentProviderOperation).toHaveBeenCalledOnce();
  });

  it("restores only the active principal's representative and currency state", async () => {
    restoreEnv("NODE_ENV", "production");
    mocks.rechargeOrderFindMany.mockResolvedValue([{
      id: "tip-order-public",
      billingProductId: "tip-product-1",
      billingPriceVersionId: "tip-price-1",
      productNameSnapshot: "谢谢支持",
      productKindSnapshot: "TIP",
      entitlementUnitsSnapshot: 0,
      unitNameSnapshot: "tip",
      handoffAllowanceSnapshot: "NONE",
      handoffUnitsSnapshot: null,
      handoffServiceLevelSnapshot: null,
      handoffValidityDaysSnapshot: null,
      amountCents: 100,
      currency: "CNY",
      provider: "WECHAT_PAY",
      status: "PAID",
      checkoutUrl: null,
      providerPayload: null,
      paidAt: new Date("2026-07-27T02:00:00.000Z"),
      refundedAt: null,
      createdAt: new Date("2026-07-27T01:00:00.000Z"),
    }]);

    const request = new Request(
      "http://localhost/reps/delegate/recharge?currency=cny",
    );
    const response = await readWalletState(request, {
      params: Promise.resolve({ slug: "delegate" }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Cookie");
    expect(mocks.principalRevalidate).toHaveBeenCalledOnce();
    expect(mocks.getPublicAgentWalletState).toHaveBeenCalledWith({
      audienceIdentityId: "identity-1",
      representativeId: "rep-1",
      currency: "CNY",
    });
    expect(mocks.setPublicAudienceSessionCookie).toHaveBeenCalledWith(
      response,
      request,
      "delegate",
      expect.objectContaining({
        audienceId: "aud_current_visitor",
      }),
    );
    const body = await response.json() as Record<string, unknown>;
    expect(body).toEqual(expect.objectContaining({
        summary: expect.objectContaining({
          currency: "CNY",
          serviceCreditsAvailable: 8,
        }),
        commerceProducts: [
          expect.objectContaining({
            kind: "SERVICE_PACKAGE",
            priceVersionId: "price-1",
            amountCents: 2000,
          }),
        ],
        commerceSettings: {
          accessMode: "TRIAL_THEN_CREDITS",
          humanInLoop: true,
          handoffAccessMode: "PACKAGE_REQUIRED",
          tipsEnabled: true,
        },
        handoffEntitlement: {
          hasUnlimited: false,
          limitedRemainingUses: 2,
          highestServiceLevel: "PRIORITY",
          nextExpiryAt: "2026-08-27T00:00:00.000Z",
        },
        orders: [expect.objectContaining({
          id: "tip-order-public",
          productKind: "TIP",
          handoffAllowance: "NONE",
          status: "paid",
        })],
      }));
    expect(
      body.summary as Record<string, unknown>,
    ).not.toHaveProperty("cashBalanceCents");
    expect(mocks.listPublicServicePackages).toHaveBeenCalledWith({
      representativeId: "rep-1",
      currency: "CNY",
    });
    expect(mocks.rechargeOrderFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          provider: "WECHAT_PAY",
        }),
      }),
    );
    expect(JSON.stringify(body.handoffEntitlement)).not.toMatch(
      /grant-secret|order-secret|identity-1|rep-1/u,
    );
  });

  it("rejects an unsupported wallet currency without resolving wallet data", async () => {
    const response = await readWalletState(
      new Request("http://localhost/reps/delegate/recharge?currency=EUR"),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.resolvePublicAudienceRequestPrincipal).not.toHaveBeenCalled();
    expect(mocks.getPublicAgentWalletState).not.toHaveBeenCalled();
  });

  it("fails closed when the current wallet identity requires reconciliation", async () => {
    mocks.getPublicAgentWalletState.mockRejectedValue(
      new Error("multiple canonical wallets"),
    );
    mocks.publicAudiencePrincipalErrorStatus.mockReturnValue(409);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await readWalletState(
      new Request("http://localhost/reps/delegate/recharge?currency=CNY"),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await expect(response.text()).resolves.not.toContain(
      "multiple canonical wallets",
    );
  });

  it("does not expose database details from the read-only wallet route", async () => {
    mocks.getPublicAgentWalletState.mockRejectedValue(
      new Error("postgres://wallet:secret@private-host/delegate"),
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await readWalletState(
      new Request("http://localhost/reps/delegate/recharge"),
      { params: Promise.resolve({ slug: "delegate" }) },
    );
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(body).toContain("钱包状态读取失败");
    expect(body).not.toContain("secret");
    expect(body).not.toContain("private-host");
  });

  it.each(["development", "production"])(
    "fails closed without exposing mock recharge creation in %s",
    async (nodeEnv) => {
    restoreEnv("NODE_ENV", nodeEnv);
    disableWeChatPay();

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 1,
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.getPublicRepresentativeRuntime).not.toHaveBeenCalled();
    expect(mocks.createMockRechargeOrder).not.toHaveBeenCalled();
    expect(mocks.createRechargeOrder).not.toHaveBeenCalled();
    },
  );

  it("ignores client price tampering and uses only server-authored package terms", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay();

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 1,
          provider: "MOCK",
          currency: "USD",
          externalUserId: "attacker-selected",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );
    const body = await response.json() as {
      rechargeOrder: Record<string, unknown>;
    };

    expect(response.status).toBe(201);
    expect(mocks.createMockRechargeOrder).not.toHaveBeenCalled();
    expect(
      mocks.createWeChatPayApiV3PaymentProviderAdapter,
    ).toHaveBeenCalledOnce();
    expect(
      mocks.createPaymentProviderOperationScopeKey,
    ).toHaveBeenCalledWith([
      "wechat_pay",
      "recharge_create",
      "identity-1",
    ]);
    expect(mocks.claimPaymentProviderOperation).toHaveBeenCalledWith({
      scopeKey: "a".repeat(64),
      leaseDurationMs: 75_000,
    });
    expect(mocks.createRechargeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        externalUserId: "web:delegate:aud_current_visitor",
        audienceIdentityId: "identity-1",
        representativeId: "rep-1",
        productCode: "agent-wallet:service-credit:v1",
        amountCents: 2000,
        currency: "CNY",
        billingProductId: "product-1",
        billingPriceVersionId: "price-1",
        productNameSnapshot: "20 次服务包",
        unitNameSnapshot: "credit",
        entitlementUnitsSnapshot: 2000,
        creatorRevenueShareBpsSnapshot: 2000,
        platformRevenueShareBpsSnapshot: 8000,
        refundPolicySnapshot: "FULL_WHEN_UNUSED",
        expiryPolicySnapshot: "NEVER_EXPIRES",
        entitlementValidityDaysSnapshot: null,
      }),
      { provider: "WECHAT_PAY" },
    );
    expect(mocks.releasePaymentProviderOperation).toHaveBeenCalledWith({
      scopeKey: "a".repeat(64),
      leaseToken: "wechat-create-lease-1",
    });
    expect(body.rechargeOrder).not.toHaveProperty("externalUserId");
    expect(body.rechargeOrder).not.toHaveProperty("userWalletId");
  });

  it("rejects a cross-representative or inactive price version before checkout", async () => {
    enableWeChatPay();
    mocks.resolvePublicServicePackage.mockRejectedValueOnce(
      new mocks.PublicServicePackageError("SERVICE_PACKAGE_UNAVAILABLE"),
    );

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-from-another-representative",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({
        code: "service_package_unavailable",
      }),
    );
    expect(mocks.createRechargeOrder).not.toHaveBeenCalled();
    expect(mocks.createMockRechargeOrder).not.toHaveBeenCalled();
  });

  it("reuses the same price-version active WeChat checkout without creating another order", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay();
    mocks.rechargeOrderFindFirst.mockResolvedValue(
      activeWeChatCheckout(),
    );

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ billingPriceVersionId: "price-1" }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );
    const body = await response.json() as {
      reused: boolean;
      rechargeOrder: Record<string, unknown>;
    };

    expect(response.status).toBe(200);
    expect(body.reused).toBe(true);
    expect(body.rechargeOrder).toEqual(
      expect.objectContaining({
        id: "active-wechat-order",
        amountCents: 2000,
        status: "requires_payment",
        checkoutExpiresAt: "2099-07-30T00:10:00.000Z",
      }),
    );
    expect(JSON.stringify(body)).not.toContain("private-merchant");
    expect(JSON.stringify(body)).not.toContain("providerPayload");
    expect(mocks.resolvePublicServicePackage).not.toHaveBeenCalled();
    expect(mocks.claimPaymentProviderOperation).not.toHaveBeenCalled();
    expect(mocks.createRechargeOrder).not.toHaveBeenCalled();
  });

  it("rechecks active orders after reclaiming an expired creation gate", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay();
    mocks.rechargeOrderFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(recoveringWeChatOrder());

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 2000,
          idempotencyKey: "new-owner-after-expiry",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({
        reused: true,
        rechargeOrder: expect.objectContaining({
          id: "recovering-wechat-order",
          status: "created",
        }),
      }),
    );
    expect(mocks.claimPaymentProviderOperation).toHaveBeenCalledWith({
      scopeKey: "a".repeat(64),
      leaseDurationMs: 75_000,
    });
    expect(mocks.rechargeOrderFindFirst).toHaveBeenCalledTimes(2);
    expect(mocks.createRechargeOrder).not.toHaveBeenCalled();
    expect(mocks.releasePaymentProviderOperation).toHaveBeenCalledWith({
      scopeKey: "a".repeat(64),
      leaseToken: "wechat-create-lease-1",
    });
  });

  it("reuses a recovering CREATED order and never creates a second order", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay();
    mocks.rechargeOrderFindFirst.mockResolvedValue(
      recoveringWeChatOrder(),
    );

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 2000,
          idempotencyKey: "new-browser-operation",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({
        reused: true,
        rechargeOrder: expect.objectContaining({
          id: "recovering-wechat-order",
          status: "created",
          checkoutUrl: null,
          checkoutExpiresAt: null,
        }),
      }),
    );
    expect(mocks.claimPaymentProviderOperation).not.toHaveBeenCalled();
    expect(mocks.createRechargeOrder).not.toHaveBeenCalled();
  });

  it("blocks a different service package while a CREATED order is recovering", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay();
    mocks.resolvePublicServicePackage.mockResolvedValueOnce({
      productId: "product-1",
      priceVersionId: "price-2",
      name: "5 次服务包",
      description: null,
      amountCents: 500,
      currency: "CNY",
      entitlementUnits: 500,
      unitName: "credit",
      creatorRevenueShareBps: 2000,
      platformRevenueShareBps: 8000,
      refundPolicy: "FULL_WHEN_UNUSED",
      expiryPolicy: "NEVER_EXPIRES",
      entitlementValidityDays: null,
    });
    mocks.rechargeOrderFindFirst.mockResolvedValue(
      recoveringWeChatOrder(),
    );

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-2",
          idempotencyKey: "different-browser-operation",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({
        code: "payment_checkout_active",
        rechargeOrder: expect.objectContaining({
          id: "recovering-wechat-order",
          status: "created",
        }),
      }),
    );
    expect(mocks.createRechargeOrder).not.toHaveBeenCalled();
  });

  it("keeps an expired REQUIRES_PAYMENT order active until a signed close", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay();
    mocks.rechargeOrderFindFirst.mockResolvedValue({
      ...activeWeChatCheckout(),
      providerPayload: {
        rawPayload: {
          mode: "native",
          expiresAt: "2020-07-30T00:10:00.000Z",
        },
      },
    });

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 2000,
          idempotencyKey: "expired-browser-operation",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({
        reused: true,
        rechargeOrder: expect.objectContaining({
          id: "active-wechat-order",
          status: "requires_payment",
          checkoutExpiresAt: "2020-07-30T00:10:00.000Z",
        }),
      }),
    );
    expect(mocks.createRechargeOrder).not.toHaveBeenCalled();
  });

  it("restores the same active checkout while new WeChat collection is paused", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay({ collectionEnabled: false });
    mocks.rechargeOrderFindFirst.mockResolvedValue(
      activeWeChatCheckout(),
    );

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 2000,
          idempotencyKey: "same-active-checkout",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({
        reused: true,
        rechargeOrder: expect.objectContaining({
          id: "active-wechat-order",
        }),
      }),
    );
    expect(mocks.createMockRechargeOrder).not.toHaveBeenCalled();
    expect(mocks.createRechargeOrder).not.toHaveBeenCalled();
    expect(
      mocks.loadWeChatPayProcessingConfigFromEnv,
    ).not.toHaveBeenCalled();
  });

  it("blocks a new order while processing existing WeChat orders remains enabled", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay({ collectionEnabled: false });

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ billingPriceVersionId: "price-1" }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: "微信支付已暂停新收款；已有订单仍会继续查询和入账。",
      code: "payment_collection_paused",
    });
    expect(mocks.createMockRechargeOrder).not.toHaveBeenCalled();
    expect(mocks.createRechargeOrder).not.toHaveBeenCalled();
    expect(mocks.claimPaymentProviderOperation).not.toHaveBeenCalled();
  });

  it("fails closed instead of using mock payment for an invalid split release", async () => {
    mocks.resolveWeChatPayReleaseFlags.mockImplementation(() => {
      throw new Error("collection requires processing");
    });

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ billingPriceVersionId: "price-1" }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: "微信支付发布配置无效，请稍后再试。",
      code: "payment_provider_unavailable",
    });
    expect(mocks.getPublicRepresentativeRuntime).not.toHaveBeenCalled();
    expect(mocks.createMockRechargeOrder).not.toHaveBeenCalled();
    expect(mocks.createRechargeOrder).not.toHaveBeenCalled();
  });

  it("returns a stable conflict instead of reusing an active checkout for another price version", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay();
    mocks.resolvePublicServicePackage.mockResolvedValueOnce({
      productId: "product-1",
      priceVersionId: "price-2",
      name: "另一个服务包",
      description: null,
      amountCents: 2000,
      currency: "CNY",
      entitlementUnits: 1000,
      unitName: "credit",
      creatorRevenueShareBps: 2000,
      platformRevenueShareBps: 8000,
      refundPolicy: "FULL_WHEN_UNUSED",
      expiryPolicy: "NEVER_EXPIRES",
      entitlementValidityDays: null,
    });
    mocks.rechargeOrderFindFirst.mockResolvedValue(
      activeWeChatCheckout(),
    );

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ billingPriceVersionId: "price-2" }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );
    const body = await response.json() as Record<string, unknown>;

    expect(response.status).toBe(409);
    expect(body).toEqual(
      expect.objectContaining({
        code: "payment_checkout_active",
        rechargeOrder: expect.objectContaining({
          id: "active-wechat-order",
          amountCents: 2000,
        }),
      }),
    );
    expect(JSON.stringify(body)).not.toContain("private-merchant");
    expect(JSON.stringify(body)).not.toContain("providerPayload");
    expect(mocks.claimPaymentProviderOperation).not.toHaveBeenCalled();
    expect(mocks.createRechargeOrder).not.toHaveBeenCalled();
  });

  it("rate-limits a new WeChat creation using only the canonical audience identity", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay();
    mocks.claimPaymentProviderOperation.mockResolvedValue({
      claimed: false,
      scopeKey: "a".repeat(64),
      retryAfterSeconds: 9,
    });

    const request = new Request(
      "http://localhost/reps/delegate/recharge",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "203.0.113.9",
        },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 2000,
          idempotencyKey: "rate-limited-operation",
        }),
      },
    );
    const response = await createRecharge(request, {
      params: Promise.resolve({ slug: "delegate" }),
    });

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("9");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Cookie");
    await expect(response.json()).resolves.toEqual({
      error: "下单请求过于频繁，请稍后使用同一操作重试。",
      code: "payment_rate_limited",
    });
    expect(
      mocks.createPaymentProviderOperationScopeKey,
    ).toHaveBeenCalledWith([
      "wechat_pay",
      "recharge_create",
      "identity-1",
    ]);
    expect(
      JSON.stringify(mocks.createPaymentProviderOperationScopeKey.mock.calls),
    ).not.toContain("203.0.113.9");
    expect(mocks.rechargeOrderFindUnique).toHaveBeenCalledTimes(2);
    expect(
      mocks.loadWeChatPayProcessingConfigFromEnv,
    ).not.toHaveBeenCalled();
    expect(
      mocks.createWeChatPayApiV3PaymentProviderAdapter,
    ).not.toHaveBeenCalled();
    expect(mocks.createRechargeOrder).not.toHaveBeenCalled();
    expect(mocks.releasePaymentProviderOperation).not.toHaveBeenCalled();
    expect(mocks.setPublicAudienceSessionCookie).toHaveBeenCalledWith(
      response,
      request,
      "delegate",
      expect.objectContaining({
        audienceId: "aud_current_visitor",
      }),
    );
  });

  it("reuses a durable idempotent WeChat order without occupying the creation gate", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay();
    mocks.rechargeOrderFindUnique.mockResolvedValue({
      status: "REQUIRES_PAYMENT",
    });

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 2000,
          idempotencyKey: "existing-operation",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(201);
    expect(mocks.claimPaymentProviderOperation).not.toHaveBeenCalled();
    expect(mocks.createRechargeOrder).toHaveBeenCalledOnce();
    expect(mocks.releasePaymentProviderOperation).not.toHaveBeenCalled();
  });

  it("claims the creation gate before retrying an unfinished local WeChat order", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay();
    mocks.rechargeOrderFindUnique.mockResolvedValue({
      status: "CREATED",
    });

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 2000,
          idempotencyKey: "unfinished-operation",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(201);
    expect(mocks.claimPaymentProviderOperation).toHaveBeenCalledOnce();
    expect(mocks.createRechargeOrder).toHaveBeenCalledOnce();
    expect(mocks.releasePaymentProviderOperation).toHaveBeenCalledOnce();
  });

  it("fails a stale creation owner before it can create another local order", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay();
    const transactionClient = { marker: "transaction-client" };
    mocks.lockPaymentProviderOperationLease.mockResolvedValue(false);
    mocks.createRechargeOrder.mockImplementationOnce(
      async (input: {
        creationFence?: {
          lockBeforeLocalCreate(client: unknown): Promise<void>;
        };
      }) => {
        await input.creationFence?.lockBeforeLocalCreate(
          transactionClient,
        );
        throw new Error("unreachable provider create");
      },
    );

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 2000,
          idempotencyKey: "expired-old-owner",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("1");
    await expect(response.json()).resolves.toEqual({
      error: "微信支付订单正在由另一请求安全创建，请稍后重试。",
      code: "payment_rate_limited",
    });
    expect(
      mocks.lockPaymentProviderOperationLease,
    ).toHaveBeenCalledWith(
      {
        scopeKey: "a".repeat(64),
        leaseToken: "wechat-create-lease-1",
      },
      transactionClient,
    );
    expect(
      mocks.renewPaymentProviderOperationLease,
    ).not.toHaveBeenCalled();
    expect(mocks.releasePaymentProviderOperation).toHaveBeenCalledWith({
      scopeKey: "a".repeat(64),
      leaseToken: "wechat-create-lease-1",
    });
  });

  it("renews the exact owner immediately before provider creation and refuses a stale token", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay();
    const transactionClient = { marker: "transaction-client", $queryRaw: vi.fn().mockResolvedValue([{}]) };
    mocks.renewPaymentProviderOperationLease.mockResolvedValue(null);
    mocks.createRechargeOrder.mockImplementationOnce(
      async (input: {
        creationFence?: {
          lockBeforeLocalCreate(client: unknown): Promise<void>;
          renewBeforeProviderCreate(): Promise<void>;
        };
      }) => {
        await input.creationFence?.lockBeforeLocalCreate(
          transactionClient,
        );
        await input.creationFence?.renewBeforeProviderCreate();
        throw new Error("unreachable provider POST");
      },
    );

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 2000,
          idempotencyKey: "expired-before-provider-post",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(429);
    expect(
      mocks.lockPaymentProviderOperationLease,
    ).toHaveBeenCalledOnce();
    expect(
      mocks.renewPaymentProviderOperationLease,
    ).toHaveBeenCalledWith({
      scopeKey: "a".repeat(64),
      leaseToken: "wechat-create-lease-1",
      leaseDurationMs: 75_000,
    });
    expect(mocks.releasePaymentProviderOperation).toHaveBeenCalledOnce();
  });

  it("reuses an idempotent order that finishes while its gate claim is deferred", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay();
    mocks.rechargeOrderFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: "REQUIRES_PAYMENT" });
    mocks.claimPaymentProviderOperation.mockResolvedValue({
      claimed: false,
      scopeKey: "a".repeat(64),
      retryAfterSeconds: 9,
    });

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 2000,
          idempotencyKey: "raced-operation",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(201);
    expect(mocks.createRechargeOrder).toHaveBeenCalledOnce();
    expect(mocks.releasePaymentProviderOperation).not.toHaveBeenCalled();
  });

  it("releases the fenced creation lease when provider creation fails", async () => {
    restoreEnv("NODE_ENV", "production");
    enableWeChatPay();
    mocks.createRechargeOrder.mockRejectedValue(
      new Error("provider-internal-secret"),
    );
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 2000,
          idempotencyKey: "failed-operation",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(400);
    expect(mocks.releasePaymentProviderOperation).toHaveBeenCalledWith({
      scopeKey: "a".repeat(64),
      leaseToken: "wechat-create-lease-1",
    });
    expect(await response.text()).not.toContain("provider-internal-secret");
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(
      "provider-internal-secret",
    );
  });

  it("does not expose the mock unused-credit reversal route in production", async () => {
    restoreEnv("NODE_ENV", "production");

    const response = await reverseRechargePurchase(
      new Request("http://localhost/reps/delegate/recharge/order-1/mock-reversal", {
        method: "POST",
      }),
      { params: Promise.resolve({ slug: "delegate", id: "order-1" }) },
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.agentTokenPurchaseFindFirst).not.toHaveBeenCalled();
    expect(mocks.reverseAgentTokenPurchase).not.toHaveBeenCalled();
  });

  it("requires a signed-in Delegate identity for all recharge writes", async () => {
    mocks.resolvePublicAudienceRequestPrincipal.mockResolvedValue({
      principal: {
        mode: "anonymous",
        audienceId: "aud_current_visitor",
        audienceIdentityId: "identity-1",
        businessKey: "audience:identity-1",
      },
      sessionState: {
        audienceId: "aud_current_visitor",
        sessionToken: "session-token",
        expiresAt: "2026-07-30T00:00:00.000Z",
      },
    });

    const [createResponse, completeResponse, reversalResponse] =
      await Promise.all([
        createRecharge(
          new Request("http://localhost/reps/delegate/recharge", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ billingPriceVersionId: "price-1" }),
          }),
          { params: Promise.resolve({ slug: "delegate" }) },
        ),
        completeRecharge(
          new Request(
            "http://localhost/reps/delegate/recharge/order-1/mock-success",
            { method: "POST" },
          ),
          { params: Promise.resolve({ slug: "delegate", id: "order-1" }) },
        ),
        reverseRechargePurchase(
          new Request(
            "http://localhost/reps/delegate/recharge/order-1/mock-reversal",
            { method: "POST" },
          ),
          { params: Promise.resolve({ slug: "delegate", id: "order-1" }) },
        ),
      ]);

    expect(createResponse.status).toBe(401);
    expect(completeResponse.status).toBe(401);
    expect(reversalResponse.status).toBe(401);
    for (const response of [
      createResponse,
      completeResponse,
      reversalResponse,
    ]) {
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
    expect(mocks.createMockRechargeOrder).not.toHaveBeenCalled();
    expect(mocks.rechargeOrderFindUnique).not.toHaveBeenCalled();
    expect(mocks.agentTokenPurchaseFindFirst).not.toHaveBeenCalled();
  });

  it("requires the exact verified Telegram binding for Telegram continuation", async () => {
    mocks.isVerifiedPrivateChannelIdentityBinding.mockReturnValue(false);

    const blockedResponse = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 2000,
          continuationChannel: "telegram",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(blockedResponse.status).toBe(409);
    await expect(blockedResponse.json()).resolves.toEqual(
      expect.objectContaining({ code: "telegram_binding_required" }),
    );
    expect(mocks.createMockRechargeOrder).not.toHaveBeenCalled();

    mocks.isVerifiedPrivateChannelIdentityBinding.mockReturnValue(true);
    const allowedResponse = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 2000,
          continuationChannel: "telegram",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(allowedResponse.status).toBe(201);
    expect(mocks.isVerifiedPrivateChannelIdentityBinding).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "TELEGRAM" }),
      {
        provider: "TELEGRAM",
        issuer: "delegate-managed-bot",
        connectionId: "8718299151",
      },
    );
  });

  it("fails closed when the Telegram continuation has no active Bot connection", async () => {
    mocks.resolveRepresentativeTelegramBotConnectionId.mockResolvedValue(null);

    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          billingPriceVersionId: "price-1",
          amountCents: 2000,
          continuationChannel: "telegram",
        }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({ code: "telegram_channel_unavailable" }),
    );
    expect(
      mocks.listActivePrivateChannelIdentityBindings,
    ).not.toHaveBeenCalled();
    expect(mocks.createMockRechargeOrder).not.toHaveBeenCalled();
  });

  it("rejects an order owned by a different browser audience or representative", async () => {
    mocks.rechargeOrderFindUnique.mockResolvedValue({
      userWallet: { externalUserId: "web:other-rep:aud_other_visitor" },
    });

    const response = await completeRecharge(
      new Request("http://localhost/reps/delegate/recharge/order-1/mock-success", {
        method: "POST",
      }),
      { params: Promise.resolve({ slug: "delegate", id: "order-1" }) },
    );

    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.completeMockRechargeAndPurchaseAgentTokens).not.toHaveBeenCalled();
  });

  it("completes only an order belonging to the signed browser audience and representative", async () => {
    mocks.rechargeOrderFindUnique.mockResolvedValue({
      representativeId: "rep-1",
      productCode: "agent-wallet:service-credit:v1",
      productKindSnapshot: null,
      userWallet: {
        audienceIdentityId: "identity-1",
        externalUserId: "web:delegate:aud_current_visitor",
      },
    });

    const response = await completeRecharge(
      new Request("http://localhost/reps/delegate/recharge/order-1/mock-success", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ billingPriceVersionId: "price-1" }),
      }),
      { params: Promise.resolve({ slug: "delegate", id: "order-1" }) },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.completeMockRechargeAndPurchaseAgentTokens).toHaveBeenCalledWith({
      rechargeOrderId: "order-1",
      externalUserId: "web:delegate:aud_current_visitor",
      representativeId: "rep-1",
      purchaseIdempotencyKey: "public_commerce_fulfillment:order-1",
    });
    const payload = await response.json();
    expect(payload).toEqual(
      expect.objectContaining({
        rechargeOrder: expect.objectContaining({
          id: "order-1",
          productKind: "SERVICE_PACKAGE",
          handoffAllowance: "LIMITED",
          handoffUnits: 2,
          handoffServiceLevel: "PRIORITY",
        }),
        tokenPurchase: {
          tokenAmount: 2_000,
          remainingTokenAmount: 2_000,
          availableTokenAmount: 2_000,
          reservedTokenAmount: 0,
          currency: "CNY",
        },
      }),
    );
    expect(payload).not.toHaveProperty("fulfillment");
    expect(payload.rechargeOrder).not.toHaveProperty("cashBalanceCents");
    expect(payload.rechargeOrder).not.toHaveProperty("externalUserId");
    expect(payload.rechargeOrder).not.toHaveProperty("userWalletId");
    expect(payload.rechargeOrder).not.toHaveProperty("representativeId");
    expect(payload.tokenPurchase).not.toHaveProperty("id");
    expect(payload.tokenPurchase).not.toHaveProperty("agentWalletId");
    expect(payload.tokenPurchase).not.toHaveProperty("audienceIdentityId");
    expect(JSON.stringify(payload)).not.toMatch(
      /wallet-internal|identity-1|rep-1|grant-internal|earning-internal/,
    );
  });

  it("completes a tip without inventing a token purchase", async () => {
    mocks.rechargeOrderFindUnique.mockResolvedValue({
      representativeId: "rep-1",
      productCode: "agent-wallet:tip:v1",
      productKindSnapshot: "TIP",
      userWallet: {
        audienceIdentityId: "identity-1",
        externalUserId: "web:delegate:aud_current_visitor",
      },
    });
    mocks.completeMockRechargeAndPurchaseAgentTokens.mockResolvedValueOnce({
      productKind: "TIP",
      rechargeOrder: {
        id: "tip-order-1",
        status: "paid",
        productKindSnapshot: "TIP",
        amountCents: 100,
        currency: "CNY",
        provider: "mock",
        checkoutUrl: null,
        checkoutExpiresAt: null,
        billingProductId: "tip-product-1",
        billingPriceVersionId: "tip-price-1",
        productNameSnapshot: "支持一下",
        entitlementUnitsSnapshot: 0,
        unitNameSnapshot: "tip",
        handoffAllowanceSnapshot: "NONE",
        handoffUnitsSnapshot: null,
        handoffServiceLevelSnapshot: null,
        handoffValidityDaysSnapshot: null,
        externalUserId: "must-not-leak",
        userWalletId: "wallet-must-not-leak",
        cashBalanceCents: 100,
      },
      tokenPurchase: null,
      fulfillment: {
        kind: "TIP",
        tipContribution: {
          status: "completed",
          ownerId: "owner-must-not-leak",
          agentWalletId: "agent-wallet-must-not-leak",
          audienceIdentityId: "audience-must-not-leak",
          creatorRevenueShareBps: 8_000,
          platformRevenueShareBps: 2_000,
        },
        creatorEarning: { id: "earning-must-not-leak" },
        cashBalanceCents: 100,
      },
    });

    const response = await completeRecharge(
      new Request(
        "http://localhost/reps/delegate/recharge/tip-order-1/mock-success",
        { method: "POST" },
      ),
      {
        params: Promise.resolve({
          slug: "delegate",
          id: "tip-order-1",
        }),
      },
    );

    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload).toEqual(
      expect.objectContaining({
        rechargeOrder: expect.objectContaining({
          productKind: "TIP",
          productName: "支持一下",
          handoffAllowance: "NONE",
        }),
        tokenPurchase: null,
      }),
    );
    expect(payload).not.toHaveProperty("fulfillment");
    expect(payload).not.toHaveProperty("tipContribution");
    expect(payload.rechargeOrder).not.toHaveProperty("cashBalanceCents");
    expect(JSON.stringify(payload)).not.toMatch(
      /must-not-leak|ownerId|agentWalletId|audienceIdentityId|RevenueShareBps/,
    );
  });

  it("keeps canonical payment completion and reversal valid after a channel unlink", async () => {
    mocks.listActivePrivateChannelIdentityBindings.mockResolvedValue([]);
    mocks.rechargeOrderFindUnique.mockResolvedValue({
      representativeId: "rep-1",
      productCode: "agent-wallet:service-credit:v1",
      productKindSnapshot: null,
      userWallet: {
        audienceIdentityId: "identity-1",
        externalUserId: "web:delegate:aud_current_visitor",
      },
    });

    const completeResponse = await completeRecharge(
      new Request(
        "http://localhost/reps/delegate/recharge/order-1/mock-success",
        { method: "POST" },
      ),
      { params: Promise.resolve({ slug: "delegate", id: "order-1" }) },
    );
    const reversalResponse = await reverseRechargePurchase(
      new Request(
        "http://localhost/reps/delegate/recharge/order-1/mock-reversal",
        { method: "POST" },
      ),
      { params: Promise.resolve({ slug: "delegate", id: "order-1" }) },
    );

    expect(completeResponse.status).toBe(200);
    expect(reversalResponse.status).toBe(200);
    expect(
      mocks.listActivePrivateChannelIdentityBindings,
    ).not.toHaveBeenCalled();
  });

  it("does not complete a canonical wallet order through another representative", async () => {
    mocks.resolvePublicAudienceRequestPrincipal.mockResolvedValue({
      principal: {
        mode: "authenticated",
        audienceId: "aud_current_visitor",
        audienceIdentityId: "identity-1",
        businessKey: "audience:identity-1",
      },
      sessionState: {
        audienceId: "aud_current_visitor",
        sessionToken: "session-token",
        expiresAt: "2026-07-30T00:00:00.000Z",
      },
    });
    mocks.rechargeOrderFindUnique.mockResolvedValue({
      representativeId: "rep-other",
      productCode: "agent-wallet:service-credit:v1",
      userWallet: {
        audienceIdentityId: "identity-1",
        externalUserId: "web:delegate:aud_current_visitor",
      },
    });

    const response = await completeRecharge(
      new Request("http://localhost/reps/delegate/recharge/order-1/mock-success", {
        method: "POST",
      }),
      { params: Promise.resolve({ slug: "delegate", id: "order-1" }) },
    );

    expect(response.status).toBe(404);
    expect(mocks.completeMockRechargeAndPurchaseAgentTokens).not.toHaveBeenCalled();
  });

  it("uses the canonical wallet owner after the same Logto user signs in on another browser", async () => {
    mocks.resolvePublicAudienceRequestPrincipal.mockResolvedValue({
      principal: {
        mode: "authenticated",
        audienceId: "aud_first_browser",
        audienceIdentityId: "identity-1",
        businessKey: "audience:identity-1",
      },
      sessionState: {
        audienceId: "aud_second_browser",
        sessionToken: "second-browser-session",
        expiresAt: "2026-07-30T00:00:00.000Z",
      },
    });
    mocks.resolvePublicAudienceWalletExternalUserId.mockResolvedValue(
      "web:delegate:aud_first_browser",
    );
    mocks.rechargeOrderFindUnique.mockResolvedValue({
      representativeId: "rep-1",
      productCode: "agent-wallet:service-credit:v1",
      productKindSnapshot: null,
      userWallet: {
        audienceIdentityId: "identity-1",
        externalUserId: "web:delegate:aud_first_browser",
      },
    });

    const response = await completeRecharge(
      new Request("http://localhost/reps/delegate/recharge/order-1/mock-success", {
        method: "POST",
      }),
      { params: Promise.resolve({ slug: "delegate", id: "order-1" }) },
    );

    expect(response.status).toBe(200);
    expect(mocks.completeMockRechargeAndPurchaseAgentTokens).toHaveBeenCalledWith(
      expect.objectContaining({
        rechargeOrderId: "order-1",
        externalUserId: "web:delegate:aud_first_browser",
        representativeId: "rep-1",
      }),
    );
  });

  it("does not authorize an authenticated user from a matching external id alone", async () => {
    mocks.resolvePublicAudienceRequestPrincipal.mockResolvedValue({
      principal: {
        mode: "authenticated",
        audienceId: "aud_first_browser",
        audienceIdentityId: "identity-1",
        businessKey: "audience:identity-1",
      },
      sessionState: {
        audienceId: "aud_second_browser",
        sessionToken: "second-browser-session",
        expiresAt: "2026-07-30T00:00:00.000Z",
      },
    });
    mocks.resolvePublicAudienceWalletExternalUserId.mockResolvedValue(
      "web:delegate:aud_first_browser",
    );
    mocks.rechargeOrderFindUnique.mockResolvedValue({
      userWallet: {
        audienceIdentityId: "identity-other",
        externalUserId: "web:delegate:aud_first_browser",
      },
    });

    const response = await completeRecharge(
      new Request("http://localhost/reps/delegate/recharge/order-other/mock-success", {
        method: "POST",
      }),
      { params: Promise.resolve({ slug: "delegate", id: "order-other" }) },
    );

    expect(response.status).toBe(404);
    expect(mocks.completeMockRechargeAndPurchaseAgentTokens).not.toHaveBeenCalled();
  });

  it("returns only the signed visitor's unused representative credits to wallet cash", async () => {
    const response = await reverseRechargePurchase(
      new Request("http://localhost/reps/delegate/recharge/order-1/mock-reversal", {
        method: "POST",
      }),
      { params: Promise.resolve({ slug: "delegate", id: "order-1" }) },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.agentTokenPurchaseFindFirst).toHaveBeenCalledWith({
      where: {
        rechargeOrderId: "order-1",
        representativeId: "rep-1",
        userWallet: {
          audienceIdentityId: "identity-1",
        },
      },
      select: {
        id: true,
        userWallet: {
          select: {
            externalUserId: true,
          },
        },
      },
    });
    expect(mocks.reverseAgentTokenPurchase).toHaveBeenCalledWith(
      "purchase-1",
      {
        reason: "public_demo_unused_credit_reversal",
        idempotencyKey: "public_demo_reversal:purchase-1",
      },
    );
    await expect(response.json()).resolves.toEqual({
      reversal: expect.objectContaining({
        purchaseId: "purchase-1",
        remainingTokenAmount: 0,
        cashBalanceCents: 2000,
      }),
      walletBalance: {
        availableTokenAmount: 0,
        reservedTokenAmount: 0,
      },
    });
  });

  it("does not reveal whether another visitor owns a recharge purchase", async () => {
    mocks.agentTokenPurchaseFindFirst.mockResolvedValue(null);

    const response = await reverseRechargePurchase(
      new Request("http://localhost/reps/delegate/recharge/order-other/mock-reversal", {
        method: "POST",
      }),
      { params: Promise.resolve({ slug: "delegate", id: "order-other" }) },
    );

    expect(response.status).toBe(404);
    expect(mocks.reverseAgentTokenPurchase).not.toHaveBeenCalled();
  });

  it("does not expose wallet or database exception details", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.rechargeOrderFindUnique.mockRejectedValue(
      new Error("postgres://wallet:secret@private-host/delegate"),
    );

    const response = await completeRecharge(
      new Request("http://localhost/reps/delegate/recharge/order-1/mock-success", {
        method: "POST",
      }),
      { params: Promise.resolve({ slug: "delegate", id: "order-1" }) },
    );
    const body = await response.text();

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(body).toContain("模拟支付确认失败");
    expect(body).not.toContain("secret");
    expect(body).not.toContain("private-host");
  });

  it("namespaces a stable client operation key to the representative and audience", async () => {
    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "checkout-click-1",
        },
        body: JSON.stringify({ billingPriceVersionId: "price-1" }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.createRechargeOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        externalUserId: "web:delegate:aud_current_visitor",
        representativeId: "rep-1",
        productCode: "agent-wallet:service-credit:v1",
        idempotencyKey:
          "public_recharge:delegate:audience:identity-1:checkout-click-1",
      }),
      expect.objectContaining({ provider: "WECHAT_PAY" }),
    );
  });

  it("generates a distinct operation id for separate same-amount requests", async () => {
    const request = () => new Request(
      "http://localhost/reps/delegate/recharge",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ billingPriceVersionId: "price-1" }),
      },
    );

    await createRecharge(request(), {
      params: Promise.resolve({ slug: "delegate" }),
    });
    await createRecharge(request(), {
      params: Promise.resolve({ slug: "delegate" }),
    });

    const firstKey = mocks.createRechargeOrder.mock.calls[0]?.[0]?.idempotencyKey;
    const secondKey = mocks.createRechargeOrder.mock.calls[1]?.[0]?.idempotencyKey;
    expect(firstKey).toMatch(
      /^public_recharge:delegate:audience:identity-1:[0-9a-f-]{36}$/,
    );
    expect(secondKey).toMatch(
      /^public_recharge:delegate:audience:identity-1:[0-9a-f-]{36}$/,
    );
    expect(secondKey).not.toBe(firstKey);
  });

  it("rejects an oversized client idempotency key before creating an order", async () => {
    const response = await createRecharge(
      new Request("http://localhost/reps/delegate/recharge", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "x".repeat(161),
        },
        body: JSON.stringify({ billingPriceVersionId: "price-1" }),
      }),
      { params: Promise.resolve({ slug: "delegate" }) },
    );

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.createMockRechargeOrder).not.toHaveBeenCalled();
  });
});

function disableWeChatPay() {
  mocks.resolveWeChatPayReleaseFlags.mockReturnValue({
    collectionEnabled: false,
    processingEnabled: false,
    legacyFallbackUsed: false,
  });
}

function enableWeChatPay(
  overrides: { collectionEnabled?: boolean } = {},
) {
  mocks.resolveWeChatPayReleaseFlags.mockReturnValue({
    collectionEnabled: overrides.collectionEnabled ?? true,
    processingEnabled: true,
    legacyFallbackUsed: false,
  });
}

function activeWeChatCheckout() {
  return {
    id: "active-wechat-order",
    billingProductId: "product-1",
    billingPriceVersionId: "price-1",
    productNameSnapshot: "20 次服务包",
    entitlementUnitsSnapshot: 2000,
    unitNameSnapshot: "credit",
    amountCents: 2000,
    currency: "CNY",
    provider: "WECHAT_PAY",
    status: "REQUIRES_PAYMENT",
    checkoutUrl: "weixin://wxpay/bizpayurl?pr=active",
    providerPayload: {
      privateMerchant: "private-merchant",
      rawPayload: {
        mode: "native",
        expiresAt: "2099-07-30T00:10:00.000Z",
      },
    },
    paidAt: null,
    userWallet: {
      cashBalanceCents: 0,
    },
  };
}

function recoveringWeChatOrder() {
  return {
    ...activeWeChatCheckout(),
    id: "recovering-wechat-order",
    status: "CREATED",
    checkoutUrl: null,
  };
}

function restoreEnv(key: string, value: string | undefined) {
  if (typeof value === "undefined") {
    delete process.env[key];
    return;
  }
  process.env[key] = value;
}
