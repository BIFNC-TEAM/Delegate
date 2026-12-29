import { describe, it, expect } from "vitest";
import type { PublicDirectoryCard } from "@delegate/web-data";
import { matchTask, searchCards } from "../app/plaza/search";

const designer: PublicDirectoryCard = {
  slug: "1234567",
  creator: "林",
  name: "视觉设计",
  intro: "设计品牌 Logo",
  avatar: null,
  mode: "FREE",
  freeReplies: 0,
  publicQuestions: [],
  offers: [],
};
const consultant: PublicDirectoryCard = {
  ...designer,
  slug: "2345678",
  creator: "赵",
  name: "产品顾问",
  intro: "梳理产品需求",
  mode: "CREDITS_ONLY",
  offers: [
    {
      productId: "offer",
      priceVersionId: "v1",
      name: "咨询",
      kind: "SERVICE_PACKAGE",
      sortOrder: 0,
      isRecommended: false,
      amountCents: 1999,
      currency: "CNY",
      description: null,
      entitlementUnits: 50,
      unitName: "credit",
      refundPolicy: "FULL_WHEN_UNUSED",
      expiryPolicy: "NEVER_EXPIRES",
      entitlementValidityDays: null,
      handoffAllowance: "NONE",
      handoffUnits: null,
      handoffValidityDays: null,
      handoffServiceLevel: null,
    },
  ],
};
const origin = "https://visitor.example";
const cards = [designer, consultant];
describe("public plaza discovery", () => {
  it("matches full IDs, same-site links, creators and service text", () => {
    for (const query of [
      "１２３４５６７",
      origin + "/reps/1234567?lang=zh",
      "/reps/1234567",
      "林 Logo",
    ]) {
      expect(searchCards(cards, query, origin)).toEqual([designer]);
    }
    expect(searchCards(cards, "123", origin)).toEqual([]);
    expect(
      searchCards(cards, "https://another.example/reps/1234567", origin),
    ).toEqual([]);
  });
  it("matches unlisted service phrases with an explicit budget and no inferred free offers", () => {
    const light = { ...consultant, intro: "提供星桥台灯使用指导和维修服务" };
    const query = "需要星桥台灯使用指导，预算 20 元";
    expect(matchTask([light], query, origin)[0]?.card).toBe(light);
    expect(matchTask([light], "台灯维修，预算 1 元", origin)).toEqual([]);
    expect(matchTask([light], "需要星桥台灯使用指导，预算 10 元", origin)).toEqual([]);
    expect(matchTask([{ ...light, offers: [] }], query, origin)).toEqual([]);
    expect(matchTask([light], "星桥台灯 船舶维修", origin)).toEqual([]);
    expect(matchTask([light], "预算 20 元", origin)).toEqual([]);
  });
  it("compares public topics and whole-package starting prices including free service", () => {
    expect(
      matchTask(cards, "产品设计，预算 19.99 元", origin).map((m) => m.card),
    ).toHaveLength(2);
    const result = matchTask(cards, "产品设计，预算 19.98 元", origin);
    expect(result.map((m) => m.card)).toEqual([designer]);
    expect(result[0]?.missing).toEqual(["产品规划与评审"]);
    expect(matchTask(cards, "随便看看", origin)).toEqual([]);
  });
});

it("understands task descriptions, polite phrasing, and budget ceilings", () => {
  expect(matchTask(cards, "找人梳理需求，预算上限 20 元", origin)[0]?.card).toBe(consultant);
  expect(matchTask(cards, "梳理需求，19 元内", origin)).toEqual([]);
  const repair = { ...designer, name: "灯具顾问", intro: "星桥台灯维修服务" };
  expect(matchTask([repair], "请帮我推荐一位能维修台灯的代理", origin)[0]?.card).toBe(repair);
  expect(matchTask([repair], "请帮我推荐一位能维修冰箱的代理", origin)).toEqual([]);
  expect(matchTask([repair], "请帮我推荐一个台灯维修服务的代理", origin)[0]?.card).toBe(repair);
});
