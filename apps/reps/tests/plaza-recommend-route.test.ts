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
