import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { isRestoredChatHistory, RepresentativeChatPanel, sessionAllowancePresentation } from "../app/reps/[slug]/representative-chat-panel";

function initialPage(locale: "zh" | "en", limit = 100, mode: "TRIAL_THEN_CREDITS" | "CREDITS_ONLY" = "TRIAL_THEN_CREDITS") {
  return renderToStaticMarkup(
    <RepresentativeChatPanel
      representativeSlug="cinema" representativeName="Cinema" ownerName="Host"
      audienceAuthenticated locale={locale} freeReplyLimit={limit} accessMode={mode}
      faqQuestions={[]} hasPublicCommerce hasServicePackages serviceCreditPurchaseEnabled
      computeEnabled={false} humanInLoop={false}
      governedMemoryDisclosure={{
        enabled: false, shortTermMemoryEnabled: false, contactMemoryEnabled: false,
        contactMemoryCrossChannelEnabled: false, representativeExperienceEnabled: false,
        automaticExtractionEnabled: false, retentionDays: null, expiryAction: null,
        policyRevision: null, fingerprint: "",
      }}
    />,
  );
}

describe("public chat balance while restoring a session", () => {
  it("only accepts a complete history snapshot as recovery, including a real empty conversation", () => {
    const usage = {
      freeRepliesUsed: 0, freeRepliesRemaining: 100, serviceCreditsAvailable: 0, serviceCreditsReserved: 0,
      serviceCreditsPurchased: 0, accessMode: "TRIAL_THEN_CREDITS", unlimitedFreeAccess: false,
      passUnlocked: false, deepHelpUnlocked: false,
    };
    const snapshot = { state: "new", humanActive: false, messages: [], usage };
    const message = { id: "m", role: "user", senderType: "audience", createdAt: "2026-12-30T04:00:00Z", text: "Hello" };
    expect(isRestoredChatHistory(snapshot)).toBe(true);
    expect(isRestoredChatHistory({ ...snapshot, state: "active", messages: [message] })).toBe(true);
    for (const incomplete of [
      null, { usage }, { error: "history unavailable" }, { ...snapshot, state: "unavailable" },
      { ...snapshot, messages: [null] }, { ...snapshot, messages: [{ ...message, text: null }] },
      { ...snapshot, humanActive: undefined }, { ...snapshot, usage: { freeRepliesRemaining: 81 } },
      { ...snapshot, usage: { ...usage, serviceCreditsPurchased: -1 } },
    ]) expect(isRestoredChatHistory(incomplete)).toBe(false);
  });

  it.each([
    ["zh", "服务和订单", "正在读取额度…", "额度暂不可用", "查看服务与订单"],
    ["en", "Services and orders", "Loading balance…", "Balance unavailable", "View services and orders"],
  ] as const)("keeps the summary and its accessible label consistent in %s", (locale, title, loading, unknown, action) => {
    const html = initialPage(locale);
    expect(html).toContain(`<summary aria-label="${title} ${loading}">`);
    expect(html).toContain(`<small>${loading}</small>`);
    expect(html).not.toMatch(/100\/100|0\/0|is-purchased-credits/);
    expect(html).toContain(action);

    const pending = { locale, hydrating: false, invalid: false, scope: "cinema", confirmedFor: undefined, label: "100/100" };
    expect(sessionAllowancePresentation(pending)).toEqual({ known: false, label: unknown });
    const restored = { ...pending, confirmedFor: pending.scope };
    expect(sessionAllowancePresentation(restored)).toEqual({ known: true, label: "100/100" });
    expect(sessionAllowancePresentation({ ...restored, label: "81/100" })).toEqual({ known: true, label: "81/100" });
    expect(sessionAllowancePresentation({ ...restored, scope: "other" })).toEqual({ known: false, label: unknown });
    expect(sessionAllowancePresentation({ ...restored, invalid: true })).toEqual({ known: false, label: unknown });
  });

  it("does not infer a last free reply or an empty wallet from the initial defaults", () => {
    expect(initialPage("zh", 1)).not.toContain("还剩 1 次免费回复");
    expect(initialPage("en", 0, "CREDITS_ONLY")).not.toContain("Use service credits to continue");
  });
});
