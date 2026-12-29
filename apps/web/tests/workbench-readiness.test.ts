import type { OwnerBillingCatalog } from "@delegate/web-data";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { publicationAnswerIssue, publicationReadiness, publicationPriceReadiness, readPublicationResponse } from "../app/dashboard/publication-readiness";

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

describe("workbench review and confirmation errors", () => {
  it.each([
    ["knowledge_not_ready", "知识与规则"],
    ["answer_policy_unsupported", "回答规则"],
  ])("explains %s when the publication service returns only a reason", async (code, hint) => {
    await expect(readPublicationResponse(Response.json({ code }, { status: 409 }))).rejects.toThrow(hint);
  });

  it("keeps server-filtered pricing feedback and ambiguous receipts separate", async () => {
    const error = "价格或人工权益校验未通过，请联系账务管理员。";
    await expect(readPublicationResponse(Response.json({ code: "publication_price_conflict", error }, { status: 409 })))
      .rejects.toThrow(error);
    await expect(readPublicationResponse(new Response("{", { status: 201 }))).rejects.toBeInstanceOf(SyntaxError);
  });
});

describe("full publication of a workbench answer policy", () => {
  const valid = { version: 1, answerScope: "open_public", knowledgePolicy: "domain_first", commitmentPolicy: "authorized_terms" } as const;
  const good = [{ id: "answer_policy", complete: true }];
  it("requires the server check even if skills pass and refuses conflicting stale snapshots", () => {
    const blocked = [{ id: "skills", complete: true }, { id: "answer_policy", complete: false }];
    expect(publicationAnswerIssue(valid, blocked)).toContain("基本信息");
    expect(publicationAnswerIssue(valid, [])).toContain("重新检查");
    expect(publicationAnswerIssue({ ...valid, answerScope: "owner_and_domain" }, good)).toContain("回答范围");
    expect(publicationAnswerIssue({ ...valid, knowledgePolicy: "domain_only" }, good)).toContain("专业知识依据");
  });
  it("does not require adding a policy or changing an already supported one", () => {
    expect(publicationAnswerIssue(undefined, good)).toBe("");
    expect(publicationAnswerIssue(valid, good)).toBe("");
    expect(publicationAnswerIssue({ ...valid, knowledgePolicy: "owner_facts" }, good)).toBe("");
  });
});
