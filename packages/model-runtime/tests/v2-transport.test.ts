import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createV2ModelBindingFromEnv } from "../src/v2/provider";
import { sanitizePiSpan } from "../src/pi/telemetry";
import { DelegateAgentV2, type V2RunInput } from "../src/v2";

afterEach(() => vi.unstubAllGlobals());

function binding(timeout?: number) {
  const value = createV2ModelBindingFromEnv({
    DELEGATE_V2_MODEL_BASE_URL: "https://fixture.invalid/v1", DELEGATE_V2_MODEL_ID: "fixture",
    DELEGATE_V2_MODEL_API_KEY: "fixture", ...(timeout ? { DELEGATE_MODEL_TIMEOUT_MS: String(timeout) } : {}),
  });
  if (!value.ok) throw Error(value.reason);
  return value.binding;
}

function run(model = binding(), extra: Partial<V2RunInput> = {}) {
  return new DelegateAgentV2().run({
    requestId: "fixture", sessionId: "session", scope: "owner", userText: "Hello", timezone: "UTC",
    context: { traceId: "trace", runId: "fixture", sessionId: "session", timezone: "UTC", attachments: [], idempotencyKey: "run" },
    authorize: async () => undefined, model, tools: [], ...extra,
  });
}

const ok = () => new Response('data: {"id":"fixture","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  { headers: { "content-type": "text/event-stream" } });

it("observes unguarded V2 calls with the Compose default and no provider data", async () => {
  const send = vi.fn(async () => ok());
  vi.stubGlobal("fetch", send);
  const result = await run();
  expect(result.status).toBe("completed");
  expect(send).toHaveBeenCalledOnce();
  const span = result.spans.find(s => s.module === "model")!;
  expect(span).toMatchObject({ resultRef: "http:200", transport: {
    timeoutMs: 30000, fetchStartOffsetMs: expect.any(Number), headersOffsetMs: expect.any(Number), streamMs: expect.any(Number),
  } });
  expect(span.transport!.headersOffsetMs!).toBeGreaterThanOrEqual(span.transport!.fetchStartOffsetMs!);
  expect(span.transport).not.toHaveProperty("guardMs");
  const injected = { ...span.transport, raw: "unsafe" };
  expect(sanitizePiSpan({ ...span, transport: injected }).transport).toEqual(span.transport);
  expect(JSON.stringify(span)).not.toContain("fixture.invalid");
});

it("leaves the full header deadline available after a longer final review", async () => {
  const model = binding(40);
  const send = vi.fn(async (_url, init) => {
    init.signal.throwIfAborted();
    await delay(5, undefined, { signal: init.signal });
    return ok();
  });
  const stream = await model.createObservedStreamFn!(() => {}, () => delay(80))(model.model,
    { messages: [{ role: "user", content: "fixture", timestamp: 0 }] }, { fetch: send });
  expect((await stream.result()).stopReason).toBe("stop");
  expect(send).toHaveBeenCalledOnce();
});

it("attributes a local header deadline only when its own timer fired, without retrying", async () => {
  const send = vi.fn(async (_url, init) => {
    await delay(900, undefined, { signal: init.signal });
    return ok();
  });
  vi.stubGlobal("fetch", send);
  const result = await run(binding(35));
  expect(send).toHaveBeenCalledOnce();
  const span = result.spans.find(s => s.module === "model")!;
  expect(span).toMatchObject({ error: "operation_timeout", transport: {
    timeoutMs: 35, fetchStartOffsetMs: expect.any(Number), httpTimedOut: true,
  } });
  expect(span).not.toHaveProperty("resultRef");
  expect(span.transport).not.toHaveProperty("headersOffsetMs");
  expect(span.transport).not.toHaveProperty("streamMs");
});

it("keeps gateway timeouts separate from a local timeout and never retains error bodies", async () => {
  const send = vi.fn(async () => Response.json({ error: { message: "gateway timeout private-body" } }, { status: 504 }));
  vi.stubGlobal("fetch", send);
  const result = await run();
  expect(send).toHaveBeenCalledOnce();
  const span = result.spans.find(s => s.module === "model")!;
  expect(span).toMatchObject({ resultRef: "http:504", transport: { headersOffsetMs: expect.any(Number) } });
  expect(span.transport).not.toHaveProperty("httpTimedOut");
  expect(span.transport).not.toHaveProperty("streamMs");
  expect(JSON.stringify(span)).not.toContain("private-body");
});

it("keeps cancellation linked after headers and never labels it as a header timeout", async () => {
  const controller = new AbortController();
  let bodyAborted = false;
  const send = vi.fn(async (_url, init) => new Response(new ReadableStream({
    start(stream) {
      init.signal.addEventListener("abort", () => {
        bodyAborted = true;
        stream.error(init.signal.reason);
      }, { once: true });
      setTimeout(() => controller.abort(), 70);
    },
  }), { headers: { "content-type": "text/event-stream" } }));
  vi.stubGlobal("fetch", send);
  const result = await run(binding(30), { signal: controller.signal });
  expect(result.status).toBe("cancelled");
  expect(bodyAborted).toBe(true);
  const span = result.spans.find(s => s.module === "model")!;
  expect(span).toMatchObject({ status: "cancelled", error: "operation_cancelled", resultRef: "http:200",
    transport: { headersOffsetMs: expect.any(Number) } });
  expect(span.transport).not.toHaveProperty("httpTimedOut");
});

it("does not send after cancellation during a final review", async () => {
  const controller = new AbortController();
  const model = binding();
  const send = vi.fn(async () => ok());
  const stream = await model.createObservedStreamFn!(() => {}, async () => controller.abort())(model.model,
    { messages: [{ role: "user", content: "fixture", timestamp: 0 }] }, { signal: controller.signal, fetch: send });
  await stream.result();
  expect(send).not.toHaveBeenCalled();
});

it("preserves the overall deadline even with a longer HTTP wait", async () => {
  const send = vi.fn(async (_url, init) => {
    await delay(1500, undefined, { signal: init.signal });
    return ok();
  });
  vi.stubGlobal("fetch", send);
  const result = await run(binding(), { budget: { activeMs: 250, finalReserveMs: 20 } });
  expect(result).toMatchObject({ status: "partial", error: "timeout" });
  expect(send).toHaveBeenCalledOnce();
  const span = result.spans.find(s => s.module === "model")!;
  expect(span).toMatchObject({ status: "timeout", error: "operation_timeout", transport: {
    timeoutMs: 30000, fetchStartOffsetMs: expect.any(Number),
  } });
  expect(span.transport).not.toHaveProperty("httpTimedOut");
});
