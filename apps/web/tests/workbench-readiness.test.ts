import type { OwnerBillingCatalog } from "@delegate/web-data";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { publicationReadiness, publicationPriceReadiness } from "../app/dashboard/publication-readiness";

describe("full release after a skills-only change", () => {
  const empty = [{id:"knowledge", complete:false},{id:"channel",complete:false},{id:"skills",complete:true}];
  it("allows an empty workbench to preview, leaving actual changes to server verification", () => {
    expect(publicationReadiness("onboarding-new",empty)).toMatchObject({ready:true,required:1,completed:1});
    const source = readFileSync(new URL("../app/dashboard/representative-publication.tsx",import.meta.url),"utf8");
    expect(source).not.toContain("ops?.publishedDraftRevision === p.saved.knowledgePackRevision");
    expect(source).toContain('submitPublication("preview")');
  });
  it("does not exempt classic representatives or an invalid skill", () => {
    expect(publicationReadiness("classic",empty).ready).toBe(false);
    expect(publicationReadiness("onboarding-new",empty.map(row=>({...row,complete:false}))).ready).toBe(false);
  });
});

describe("workbench publication price check", () => {
  it("permits a policy-only publisher only after an explicit pass, ignoring stale billing details", () => {
    const stale: OwnerBillingCatalog = {
      products: [], revenueSharePolicy: null,
      representative: {
        id: "onboarding-1", slug: "rep", name: "顾问", accessMode: "CREDITS_ONLY", freeReplyLimit: 0,
        humanInLoop: false, handoffAccessMode: "FREE", tipsEnabled: false,
      },
    };
    expect(publicationPriceReadiness("passed", stale, "")).toEqual({
      ok: true, waiting: false, note: "价格与人工权益校验通过", catalog: null,
    });
    expect(publicationPriceReadiness("blocked", stale, "")).toMatchObject({
      ok: false, waiting: false, note: "价格或人工权益校验未通过，请联系账务管理员。", catalog: null,
    });
    expect(publicationPriceReadiness("catalog", stale, "")).toMatchObject({
      ok: false, waiting: false, note: "当前访问方式需要至少一个在售套餐。", catalog: stale,
    });
  });

  it("does not turn an absent, denied, or failed check into a pass", () => {
    expect(publicationPriceReadiness(undefined, null, "")).toMatchObject({ ok: false, waiting: false });
    expect(publicationPriceReadiness("catalog", null, "")).toMatchObject({ ok: false, waiting: true });
    expect(publicationPriceReadiness("catalog", null, "未授权")).toMatchObject({ ok: false, waiting: false });
    expect(publicationPriceReadiness("passed", null, "读取失败")).toMatchObject({ ok: false, waiting: false });
  });
});
