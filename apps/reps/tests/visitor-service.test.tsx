import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { visitorGuides } from "../app/reps/[slug]/visitor-guides";
import {
  ServiceHeader,
  ServiceOffers,
  type VisitorService,
} from "../app/reps/[slug]/visitor-service";

const service: VisitorService = {
  name: "青岚照明",
  owner: "Lin",
  slug: "1234567",
  intro: "台灯维修",
  avatar: null,
  zh: true,
  handoff: true,
  offers: [
    {
      kind: "SERVICE_PACKAGE",
      productId: "p1",
      priceVersionId: "p1-v2",
      name: "服务包",
      description: "使用说明",
      amountCents: 1950,
      currency: "CNY",
      sortOrder: 1,
      isRecommended: true,
      expiryPolicy: "NEVER_EXPIRES",
      entitlementValidityDays: null,
      handoffAllowance: "LIMITED",
      handoffUnits: 2,
      handoffServiceLevel: "PRIORITY",
      handoffValidityDays: 30,
      unitName: "credit",
      entitlementUnits: 2000,
      refundPolicy: "FULL_WHEN_UNUSED",
    },
  ],
};

describe("public visitor service", () => {
  it("keeps welcome suggestions separate from featured questions", () => {
    const questions = visitorGuides(
      "产品维修和商务合作",
      ["产品需要维修，我该怎么申请?", "你能帮我做什么？"],
      true,
    );
    expect(questions).toHaveLength(3);
    expect(questions[0]).toContain("合作");
    expect(questions.join("")).not.toMatch(/产品需要维修|你能帮我/);
    expect(visitorGuides("repair", [], false)[0]).toContain("repair");
  });

  it("renders the published identity and a share link without conversation parameters", () => {
    const html = renderToStaticMarkup(
      <ServiceHeader service={service} status="人工接待中" />,
    );
    for (const value of [
      "青岚照明",
      "台灯维修",
      "人工接待中",
      "/reps/1234567",
      "复制分享链接",
    ])
      expect(html).toContain(value);
    expect(html).not.toContain("source=plaza");
  });

  it("carries the exact published offer version and terms into the existing purchase entry", () => {
    const html = renderToStaticMarkup(<ServiceOffers service={service} paid />);
    for (const value of [
      "推荐",
      "19.5",
      "2,000",
      "2 次人工接管",
      "优先服务",
      "30 天有效",
      "/reps/1234567?source=plaza&amp;offer=p1-v2",
      "由 Lin 创建",
      "复制对外代理 ID",
    ])
      expect(html).toContain(value);
  });

  it("never creates a buy link in free mode or when there are no offers", () => {
    expect(
      renderToStaticMarkup(<ServiceOffers service={service} paid={false} />),
    ).not.toContain("购买套餐");
    const html = renderToStaticMarkup(
      <ServiceOffers service={{ ...service, offers: [] }} paid />,
    );
    expect(html).toContain("暂无在售套餐");
    expect(html).not.toContain("购买套餐");
  });
});
