import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ directory: vi.fn(), judge: vi.fn() }));
vi.mock("@delegate/web-data", () => ({ listPublicWorkbenchRepresentatives: mocks.directory }));
vi.mock("@delegate/model-runtime", () => ({ judgePublicServices: mocks.judge }));

import { POST } from "../app/plaza/recommend/route";

const origin = "https://visitor.example";
const task = "我想学知识";
const card = {
  slug: "1122334", creator: "林", name: "青简", intro: "中国古代科技史科普",
  avatar: null, mode: "FREE", freeReplies: 0, publicQuestions: [], offers: [],
};

function bodyOfSize(bytes: number) {
  const json = JSON.stringify({ task });
  // JSON whitespace keeps the task identical on both sides of the byte limit.
  return new TextEncoder().encode(json + " ".repeat(bytes - Buffer.byteLength(json)));
}

function request(chunks: Uint8Array[], declaredLength?: number) {
  let index = 0;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    cancel,
    pull(controller) {
      const chunk = chunks[index++];
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    },
  }, { highWaterMark: 0 });
  const init: RequestInit & { duplex: "half" } = {
    method: "POST", body, duplex: "half",
    headers: {
      origin, host: new URL(origin).host, "content-type": "application/json",
      ...(declaredLength === undefined ? {} : { "content-length": String(declaredLength) }),
    },
  };
  return { req: new Request(origin + "/plaza/recommend", init), reads: () => index, cancel };
}

describe("C018 plaza recommendation request size", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.directory.mockResolvedValue([card]);
    mocks.judge.mockResolvedValue({ results: [{ id: 0, score: 1, need: "学知识", evidence: card.intro }] });
  });

  it("accepts exactly 5000 bytes with a Chinese character split across chunks", async () => {
    const bytes = bodyOfSize(5000);
    const split = bytes.findIndex(byte => byte >= 128) + 1;
    const { req } = request([bytes.slice(0, split), bytes.slice(split)]);
    const response = await POST(req);
    expect(response.status).toBe(200);
    expect(mocks.judge).toHaveBeenCalledWith(task, [[card.name, card.intro]]);
    expect(await response.json()).toMatchObject({ results: [{ card }] });
  });

  it.each([undefined, 1, 5000, 5001])("rejects 5001 bytes with Content-Length %s before lookup", async length => {
    const bytes = bodyOfSize(5001);
    const { req } = request([bytes.slice(0, 5000), bytes.slice(5000)], length);
    const response = await POST(req);
    expect([400, 413]).toContain(response.status);
    expect(mocks.directory).not.toHaveBeenCalled();
    expect(mocks.judge).not.toHaveBeenCalled();
  });

  it("stops reading as soon as the cumulative size exceeds 5000 bytes", async () => {
    const bytes = bodyOfSize(5001);
    const { req, reads, cancel } = request([bytes.slice(0, 4999), bytes.slice(4999), new Uint8Array(1024)]);
    const response = await POST(req);
    expect([400, 413]).toContain(response.status);
    expect(reads()).toBe(2);
    expect(cancel).toHaveBeenCalledOnce();
    expect(req.body?.locked).toBe(false);
    expect(mocks.directory).not.toHaveBeenCalled();
    expect(mocks.judge).not.toHaveBeenCalled();
  });

  it("cancels a declared oversized body without pulling any bytes", async () => {
    const { req, reads, cancel } = request([bodyOfSize(5001)], 5001);
    expect([400, 413]).toContain((await POST(req)).status);
    expect(reads()).toBe(0);
    expect(cancel).toHaveBeenCalledOnce();
    expect(mocks.directory).not.toHaveBeenCalled();
    expect(mocks.judge).not.toHaveBeenCalled();
  });

  it("rejects a large first chunk and still enforces the task limit on small JSON bodies", async () => {
    const { req, reads, cancel } = request([bodyOfSize(5001), bodyOfSize(5000)]);
    expect([400, 413]).toContain((await POST(req)).status);
    expect(reads()).toBe(1);
    expect(cancel).toHaveBeenCalledOnce();
    for (const input of [JSON.stringify({ task: "问".repeat(601) }), "{", "null"]) {
      const { req } = request([new TextEncoder().encode(input)]);
      expect((await POST(req)).status).toBe(400);
      expect(req.body?.locked).toBe(false);
    }
    expect(mocks.directory).not.toHaveBeenCalled();
    expect(mocks.judge).not.toHaveBeenCalled();
  });
});

describe("C018 public service recommendations", () => {
  const paid = { ...card, mode: "TRIAL_THEN_CREDITS", freeReplies: 4,
    offers: [{ name: "基础套餐", amountCents: 1999, priceVersionId: "v1" }] };
  const acceptance = { id: 0, score: 2, need: "学知识", evidence: card.intro };
  let visitor = 0;
  function recommend(input: string) {
    const { req } = request([new TextEncoder().encode(JSON.stringify({ task: input }))]);
    req.headers.set("x-forwarded-for", "192.0.2." + ++visitor);
    return POST(req);
  }
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.directory.mockResolvedValue([paid]);
    mocks.judge.mockResolvedValue({ results: [acceptance] });
  });

  it.each([
    "预算 100 元，但最多 12 元", "19.98 元以内，预算 50 元", "预算人民币 19.98 元",
    "预算上限为 19.98 元", "不超过 ￥１９．９８", "只要 免费", "必须是免费的", "不花钱",
  ])("filters trial and unpriced offers before judging for %s", async limit => {
    mocks.directory.mockResolvedValue([paid, { ...paid, slug: "2233445", offers: [] }]);
    const response = await recommend(task + "，" + limit);
    expect(mocks.judge).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: [] });
  });

  it.each([
    "预算人民币 19.99 元", "预算￥１，０００，最多19.99元", "预算 19.99 元，不要求免费服务",
    "预算 19.99 元，有免费试用吗", "预算 19.99 元，最多 2 个问题",
  ])("shows the verified whole-package price and public evidence for %s", async limit => {
    const input = task + "，" + limit;
    const response = await recommend(input);
    expect(mocks.judge).toHaveBeenCalledWith(input, [[paid.name, paid.intro, "基础套餐"]]);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ results: [{ card: paid, reasons: [
      "匹配需求「学知识」", "公开资料提到「" + card.intro + "」", "套餐 ¥19.99 起，起价在预算内",
    ], missing: [] }] });
  });

  it.each(["预算 5，100 字以内", "预算 5,5000 字以内", "预算 5，100个问题"])(
    "does not merge a second quantity into the budget for %s", async limit => {
      const affordable = { ...paid, slug: "2233445", offers: [{ ...paid.offers[0], amountCents: 500 }] };
      mocks.directory.mockResolvedValue([paid, affordable]);
      const input = task + "，" + limit;
      const response = await recommend(input);
      expect(mocks.judge).toHaveBeenCalledWith(input, [[paid.name, paid.intro, "基础套餐"]]);
      expect(await response.json()).toMatchObject({ results: [{ card: affordable }] });
    },
  );

  it.each(["只要能免费试用的", "只要免费试用", "必须有免费试用"])(
    "honors a trial requirement without promising a particular visitor's balance for %s", async condition => {
      mocks.directory.mockResolvedValue([
        { ...paid, slug: "2233445", mode: "CREDITS_ONLY" }, paid, { ...paid, slug: "3344556", freeReplies: 0 },
      ]);
      const input = task + "，" + condition;
      const response = await recommend(input);
      expect(mocks.judge).toHaveBeenCalledWith(input, [[paid.name, paid.intro, "基础套餐"]]);
      expect(await response.json()).toMatchObject({ results: [{ card: paid }] });
    },
  );

  it.each(["预算￥1,000以内", "￥１，０００以下", "预算 ￥１，０００ 元内"])(
    "accepts a grouped currency amount, without allowing an over-budget offer for %s", async limit => {
      const fit = { ...paid, offers: [{ ...paid.offers[0], amountCents: 100000 }] };
      mocks.directory.mockResolvedValue([fit, { ...paid, slug: "3344556", offers: [{ ...paid.offers[0], amountCents: 100001 }] }]);
      const input = task + "，" + limit;
      const response = await recommend(input);
      expect(mocks.judge).toHaveBeenCalledWith(input, [[paid.name, paid.intro, "基础套餐"]]);
      expect(await response.json()).toMatchObject({ results: [{ card: fit }] });
    },
  );

  it("does not require a trial when explicitly waived", async () => {
    const noTrial = { ...paid, mode: "CREDITS_ONLY", freeReplies: 0 };
    mocks.directory.mockResolvedValue([noTrial]);
    const response = await recommend(task + "，不是必须免费试用");
    expect(await response.json()).toMatchObject({ results: [{ card: noTrial }] });
  });

  it("also enforces a unitless explicit budget before the question", async () => {
    const response = await recommend("预算 12 帮我学知识，最多 2 个问题");
    expect(mocks.judge).not.toHaveBeenCalled();
    expect(await response.json()).toEqual({ results: [] });
  });

  it("omits a withdrawn or repriced service after the model responds", async () => {
    for (const live of [[], [{ ...paid, offers: [{ ...paid.offers[0], priceVersionId: "v2" }] }]]) {
      mocks.directory.mockResolvedValueOnce([paid]).mockResolvedValueOnce(live);
      expect(await (await recommend(task)).json()).toEqual({ results: [] });
    }
  });

  it("keeps exact same-origin lookups model-free and fails closed on forged evidence", async () => {
    const exact = await recommend(origin + "/reps/" + paid.slug);
    expect(await exact.json()).toMatchObject({ results: [{ card: paid, reasons: ["ID 精确匹配"] }] });
    expect(mocks.judge).not.toHaveBeenCalled();
    mocks.judge.mockResolvedValueOnce({ results: [{ ...acceptance, evidence: "永久免费" }] });
    expect((await recommend(task)).status).toBe(503);
  });
});
