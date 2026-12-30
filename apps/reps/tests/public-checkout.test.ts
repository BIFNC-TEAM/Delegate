import { afterEach, describe, expect, it, vi } from "vitest";
import { buildPublicAudienceLoginHref, sanitizePublicAudienceReturnTo } from "../app/reps/[slug]/public-auth";
import { publicCheckoutScope, publicDraftScope } from "../app/reps/[slug]/public-checkout-scope";
import { saveCheckoutDraft, takeCheckoutDraft } from "../app/reps/[slug]/public-checkout-draft";
import { publicCheckoutTerms, type PublicCommerceProduct } from "../app/reps/[slug]/public-wallet-client";

function tab() {
  const map = new Map<string, string>();
  return {
    setItem(key, value) { map.set(key, value); },
    getItem(key) { return map.get(key) ?? null; },
    removeItem(key) { map.delete(key); },
  } as Storage;
}

describe("public checkout continuity", () => {
  afterEach(() => vi.useRealTimers());

  it.each(["plaza", "checkout", "telegram"] as const)("returns only to the selected representative and version from %s", source => {
    for (const [section, offer] of [["services", "price-v2"], ["tips", "price-tip-v1"]] as const) {
      const login = buildPublicAudienceLoginHref("7788421", "zh", { source, section, offer });
      const auth = new URL(login, "http://localhost");
      const path = sanitizePublicAudienceReturnTo(auth.searchParams.get("returnTo"), "7788421");
      expect(path).toBe(`/reps/7788421?source=${source}&offer=${offer}${section === "tips" ? "&section=tips" : ""}&lang=zh`);
      expect(sanitizePublicAudienceReturnTo(path, "7788422")).toBe("/reps/7788422#chat");
    }
  });

  it("does not carry malformed price IDs or arbitrary query fields through sign-in", () => {
    for (const offer of ["", "x".repeat(192), "v1&other=abc", "/reps/1234567", "https://example.com"]) {
      expect(buildPublicAudienceLoginHref("7788421", "zh", {source:"checkout",section:"services",offer}))
        .toEqual(buildPublicAudienceLoginHref("7788421", "zh", "chat"));
    }
  });

  it("consumes an unsent draft once, only for the same tab, browser conversation and representative", () => {
    const first = tab(), second = tab();
    const scope = publicDraftScope("7788421", "guest");
    saveCheckoutDraft(first, "7788421", scope, "访客甲");
    saveCheckoutDraft(second, "7788421", scope, "访客乙");
    expect(takeCheckoutDraft(first, "7788422", scope)).toBe("");
    expect(takeCheckoutDraft(first, "7788421", scope)).toBe("访客甲");
    expect(takeCheckoutDraft(first, "7788421", scope)).toBe("");
    expect(takeCheckoutDraft(second, "7788421", scope)).toBe("访客乙");
    saveCheckoutDraft(first, "7788421", scope, "私有");
    expect(takeCheckoutDraft(first, "7788421", publicDraftScope("7788421", "rotated"))).toBe("");
    expect(takeCheckoutDraft(first, "7788421", scope)).toBe("");
    expect(publicCheckoutScope("7788421", "guest")).not.toBe(scope);
  });

  it("expires stale content and discards empty drafts", () => {
    vi.useFakeTimers({now: 0});
    const storage = tab();
    saveCheckoutDraft(storage, "agent", "scope", "expired");
    vi.advanceTimersByTime(15 * 60_000);
    expect(takeCheckoutDraft(storage, "agent", "scope")).toBe("");
    saveCheckoutDraft(storage, "agent", "scope", "cleared");
    saveCheckoutDraft(storage, "agent", "scope", "");
    expect(takeCheckoutDraft(storage, "agent", "scope")).toBe("");
  });

  it("compares service price, rights, access and expiry without trusting presentation order", () => {
    const product: PublicCommerceProduct = {
      kind: "SERVICE_PACKAGE", productId: "package", priceVersionId: "v1", currency: "CNY",
      amountCents: 10000, entitlementUnits: 100, unitName: "credit", expiryPolicy: "NEVER_EXPIRES",
      name: "Plan", description: null, isRecommended: false, sortOrder: 0, entitlementValidityDays: null,
      handoffAllowance: "LIMITED", handoffUnits: 2, handoffValidityDays: 30,
      handoffServiceLevel: "STANDARD", refundPolicy: "FULL_WHEN_UNUSED",
    };
    const settings = {accessMode: "CREDITS_ONLY", humanInLoop: true, handoffAccessMode: "PACKAGE_REQUIRED", tipsEnabled: true} as const;
    const terms = publicCheckoutTerms(product, settings);
    for (const change of [
      { amountCents: 20000 }, { entitlementUnits: 80 }, { handoffUnits: 1 },
      { handoffValidityDays: 15 }, { handoffServiceLevel: "PRIORITY" }, { priceVersionId: "v2" },
    ] as const) expect(publicCheckoutTerms({ ...product, ...change }, settings)).not.toBe(terms);
    expect(publicCheckoutTerms(product, { ...settings, handoffAccessMode: "FREE" })).not.toBe(terms);
    expect(publicCheckoutTerms({ ...product, sortOrder: 2 }, settings)).toBe(terms);
  });
});
