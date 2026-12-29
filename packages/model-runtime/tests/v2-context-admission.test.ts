import { createAssistantMessageEventStream, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, Type } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { describe, expect, it, vi } from "vitest";
import { createV2PairedConversationHistory, DelegateAgentV2, type V2RunInput } from "../src/v2";
import { createV2ModelBindingFromEnv } from "../src/v2/provider";
import { resolveV2Budget } from "../src/v2/config";

function request(available: number): V2RunInput {
  const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
  faux.setResponses([fauxAssistantMessage("bounded answer")]);
  const models = createModels(); models.setProvider(faux.provider);
  const history = fauxAssistantMessage("previous evidence");
  history.timestamp = 0;
  history.usage = { input: 9000, output: 1000, cacheRead: 0, cacheWrite: 0, totalTokens: 10000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  return { requestId: "context-test", sessionId: "context-test", scope: "fixture", userText: "x", timezone: "Asia/Shanghai",
    history: [history], model: { provider: "faux", modelId: "faux", model: { ...faux.getModel(), contextWindow: 10001 + 4096 + available }, streamFn: models.streamSimple.bind(models) },
    tools: [{ name: "lookup", label: "lookup", category: "knowledge", effect: "read", description: "fixture evidence",
      parameters: Type.Object({}), execute: vi.fn(async () => ({ text: "must not run" })) }],
    context: { traceId: "trace", runId: "context-test", sessionId: "context-test", timezone: "Asia/Shanghai", attachments: [], idempotencyKey: "context-test" },
    authorize: vi.fn(async () => undefined) };
}

describe("V2 SDK context admission", () => {
  it.each([1, 63])("stops before provider invocation with %i tokens of room", async room => {
    const input = request(room); const stream = vi.fn(input.model.streamFn); input.model.streamFn = stream;
    const result = await new DelegateAgentV2().run(input);
    expect(result).toMatchObject({ status: "partial", error: "context_limit", modelCalls: 0, toolCalls: 0 });
    expect(result.contextLimitReason).toBe("output_space");
    expect(result.text).toContain("回答空间不足"); expect(stream).not.toHaveBeenCalled();
    expect(input.tools[0]!.execute).not.toHaveBeenCalled();
  });
  it.each([256, 1024, 2048, 6500])("admits exactly %i tokens and retains tools and history", async room => {
    const input = request(room); const base = input.model.streamFn;
    input.model.streamFn = (model, context, options) => {
      expect(options?.maxTokens).toBe(room); expect(context.tools?.some(t => t.name === "lookup")).toBe(true);
      expect(context.messages[0]).toMatchObject({ role: "assistant", usage: { totalTokens: 10000 } });
      expect(context.systemPrompt).toContain('"finalAnswerOnly":false');
      expect(clampMaxTokensToContext(model, context, options!.maxTokens!)).toBe(room);
      return base(model, context, options);
    };
    const result = await new DelegateAgentV2().run(input);
    expect(result).toMatchObject({ status: "completed", modelCalls: 1, toolCalls: 0, text: "bounded answer" });
    expect(input.authorize).toHaveBeenCalledWith("release", undefined, undefined);
  });
  it.each([64, 180, 255])("allows a single tool-free final call with %i tokens", async room => {
    const input = request(room);
    const stream = vi.fn(input.model.streamFn);
    input.model.streamFn = stream;
    const result = await new DelegateAgentV2().run(input);
    expect(result).toMatchObject({ status: "partial", modelCalls: 1, toolCalls: 0, text: "bounded answer" });
    expect(stream).toHaveBeenCalledOnce();
    expect(stream.mock.calls[0]![1].tools).toEqual([]);
    expect(stream.mock.calls[0]![2]).toMatchObject({ maxTokens: room, maxRetries: 0 });
    expect(stream.mock.calls[0]![2]?.reasoning).toBeUndefined();
  });
  it("stops rather than following up when a short draft fails deterministic validation", async () => {
    const input = request(180);
    const stream = vi.fn(input.model.streamFn);
    input.model.streamFn = stream;
    input.finalFeedback = () => "Must not schedule a follow-up";
    const result = await new DelegateAgentV2().run(input);
    expect(result).toMatchObject({ error: "invalid_result", modelCalls: 1, toolCalls: 0 });
    expect(result.text).not.toContain("bounded answer");
    expect(stream).toHaveBeenCalledOnce();
  });
  it.each(["legacy", "reference"])("allows one necessary clarification in a short %s response", async protocol => {
    const input = request(180);
    input.userText = "我想知道当地的天气。";
    if (protocol === "reference") input.citationSourceNumber = async () => "1";
    const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
    faux.setResponses([fauxAssistantMessage('<waiting_user kind="consultation">请问你想查哪个城市？</waiting_user>')]);
    const models = createModels(); models.setProvider(faux.provider);
    const stream = vi.fn(models.streamSimple.bind(models));
    input.model.streamFn = stream;
    input.saveSession = vi.fn(async () => undefined);
    input.finalFeedback = vi.fn();

    const result = await new DelegateAgentV2().run(input);

    expect(result).toMatchObject({ status: "waiting_user", text: "请问你想查哪个城市？", modelCalls: 1, toolCalls: 0 });
    expect(input.saveSession).toHaveBeenCalledOnce();
    expect(input.finalFeedback).toHaveBeenCalledExactlyOnceWith("<waiting_user>请问你想查哪个城市？", {
      shortAnswer: true, intent: "consultation",
    });
    const [, context, options] = stream.mock.calls[0]!;
    expect(context.tools).toEqual([]);
    expect(options?.reasoning).toBeUndefined();
    expect(context.systemPrompt).toContain("只问一个必要问题");
    expect(context.systemPrompt).toContain('<partial kind="application">');
  });
  it("gives a host-authored notice for an application that needs a preparation tool during short mode", async () => {
    const input = request(180);
    input.userText = "帮我申请预约。";
    input.citationSourceNumber = async () => "1";
    const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
    faux.setResponses([fauxAssistantMessage('<partial kind="application">不可信的申请声明。')]);
    const models = createModels(); models.setProvider(faux.provider);
    input.model.streamFn = vi.fn(models.streamSimple.bind(models));
    input.saveSession = vi.fn(async () => undefined);
    input.finalFeedback = vi.fn();

    const result = await new DelegateAgentV2().run(input);

    expect(result).toMatchObject({ status: "partial", modelCalls: 1, toolCalls: 0, citationRanges: [] });
    expect(result.text).toMatch(/^本次无法继续准备申请/);
    expect(result.failureNoticeOnly).toBe(true);
    expect(result.text).not.toContain("不可信的申请声明");
    expect(input.saveSession).not.toHaveBeenCalled();
    expect(input.finalFeedback).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("本次无法继续准备申请"), {
      shortAnswer: true, intent: "application_deferred",
    });
  });
  it.each([
    ['<waiting_user kind="consultation">', "reference"],
    ["<waiting_user>", "legacy"],
    ["好的。\n<waiting_user>", "reference"],
    ["好的。\n<waiting_user>", "legacy"],
  ])("rejects multiple short questions with %s in %s mode", async (tag, protocol) => {
    const input = request(180);
    if (protocol === "reference") input.citationSourceNumber = async () => "1";
    const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
    faux.setResponses([fauxAssistantMessage(`${tag}哪个城市？哪一天？`)]);
    const models = createModels(); models.setProvider(faux.provider);
    input.model.streamFn = models.streamSimple.bind(models);
    input.saveSession = vi.fn(async () => undefined);

    const result = await new DelegateAgentV2().run(input);

    expect(result).toMatchObject({ status: "failed", error: "invalid_result", modelCalls: 1, toolCalls: 0 });
    expect(input.saveSession).not.toHaveBeenCalled();
  });
  it("fails closed with a distinct result for an invalid history pair", async () => {
    const input = request(6500);
    input.historyPairCount = 1;
    const stream = vi.fn(input.model.streamFn);
    input.model.streamFn = stream;

    const result = await new DelegateAgentV2().run(input);

    expect(result).toMatchObject({ status: "failed", error: "invalid_paired_history", modelCalls: 0, toolCalls: 0 });
    expect(result.text).not.toContain("previous evidence");
    expect(stream).not.toHaveBeenCalled();
    expect(input.authorize).not.toHaveBeenCalled();
  });
  it("drops only the marked oldest pair and projects past usage without modifying its stored value", async () => {
    const input = request(1);
    const old = { ...input.history![0]! };
    old.timestamp = 2;
    const latest = { ...old, timestamp: 4, content: [{ type: "text" as const, text: "recent answer" }] };
    input.history = [
      { role: "user", content: "old question", timestamp: 1 }, old,
      { role: "user", content: "latest question", timestamp: 3 }, latest,
      { role: "user", content: "active input", timestamp: 5 },
    ];
    input.historyPairCount = 2;
    const expose = vi.fn();
    input.publicKnowledgeDispatch = {
      reviewBatch: async ids => ids,
      expose: async ({ itemIds, prepare }) => {
        expect(itemIds).toEqual([]);
        const decision = prepare([]);
        expose(decision.historyPairCount);
        return decision;
      },
    };
    const stream = vi.fn(input.model.streamFn);
    input.model.streamFn = stream;
    const result = await new DelegateAgentV2().run(input);
    expect(result).toMatchObject({ status: "completed", modelCalls: 1 });
    expect(expose).toHaveBeenCalledExactlyOnceWith(1);
    const sent = stream.mock.calls[0]![1];
    expect(sent.messages.flatMap(message => message.role === "user" ? [message.content] : [])).toEqual([
      "latest question", "active input", [{ type: "text", text: "x" }],
    ]);
    expect(JSON.stringify(sent.messages)).toContain("recent answer");
    expect(JSON.stringify(sent.messages)).not.toContain("previous evidence");
    expect(latest).toMatchObject({ usage: { totalTokens: 10000 } });
  });
  it("distinguishes an oversized individual input from running out of answer space", async () => {
    const input = request(8192);
    input.userText = "x".repeat(65_000);
    const result = await new DelegateAgentV2().run(input);
    expect(result).toMatchObject({ error: "context_limit", contextLimitReason: "input_too_long", modelCalls: 0 });
    expect(result.text).toContain("输入内容过长");
  });
  it("answers the fifth question after four old pairs and three long read results", async () => {
    const input = request(0);
    const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
    const reads = Array.from({ length: 3 }, (_, i) => ({
      name: `read_${i + 1}`,
      text: `本轮资料${i + 1}：${"料".repeat(2_500)}`,
    }));
    faux.setResponses([
      fauxAssistantMessage(reads.map(read => fauxToolCall(read.name, {})), { stopReason: "toolUse" }),
      fauxAssistantMessage("第五问正常回答。"),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const stream = vi.fn(models.streamSimple.bind(models));
    input.model = { ...input.model, model: { ...faux.getModel(), contextWindow: 128_000 }, streamFn: stream };
    input.citationSourceNumber = async () => { throw new Error("Plain read results have no citation candidates"); };
    input.userText = "第五问：请核对三项当前资料。";
    input.historyPairCount = 4;
    input.history = createV2PairedConversationHistory(Array.from({ length: 4 }, (_, i) => [
      { role: "user" as const, text: `旧问题${i + 1}：历史上下文。`, timestamp: i * 2 },
      { role: "assistant" as const, text: `旧回答${i + 1}：${"史".repeat(2_450)}`, timestamp: i * 2 + 1 },
    ]).flat(), input.model);
    input.tools = reads.map(read => ({
      name: read.name, label: read.name, description: "Read fixture evidence",
      category: "knowledge", effect: "read", parameters: Type.Object({}),
      execute: vi.fn(async () => ({ text: read.text })),
    }));

    const result = await new DelegateAgentV2().run(input);
    expect(result, result.error ?? result.text).toMatchObject({ status: "completed", modelCalls: 2, toolCalls: 3, text: "第五问正常回答。" });
    expect(stream).toHaveBeenCalledTimes(2);
    const first = stream.mock.calls[0]![1];
    const second = stream.mock.calls[1]![1];
    const firstRequest = JSON.stringify(first.messages);
    const secondRequest = JSON.stringify(second.messages);
    expect(firstRequest).toContain("旧问题1");
    expect(firstRequest).toContain("旧回答1");
    expect(secondRequest).not.toContain("旧问题1");
    expect(secondRequest).not.toContain("旧回答1");
    for (const turn of [2, 3, 4]) {
      expect(secondRequest).toContain(`旧问题${turn}`);
      expect(secondRequest).toContain(`旧回答${turn}`);
    }
    expect(secondRequest).toContain(input.userText);
    expect(Buffer.byteLength(JSON.stringify(first), "utf8") + 128).toBeLessThanOrEqual(64_000);
    expect(Buffer.byteLength(JSON.stringify(second), "utf8") + 128).toBeLessThanOrEqual(64_000);
    for (const [i, read] of reads.entries()) {
      expect(input.tools[i]!.execute).toHaveBeenCalledOnce();
      expect(secondRequest).toContain(read.text);
    }
  });
  it("retains tools when the full output target fits", async () => {
    const input = request(8192); const base = input.model.streamFn;
    input.model.streamFn = (model, context, options) => {
      expect(options?.maxTokens).toBe(8192); expect(context.tools?.some(t => t.name === "lookup")).toBe(true);
      return base(model, context, options);
    };
    expect((await new DelegateAgentV2().run(input)).status).toBe("completed");
  });
  it("executes an authorized tool with less than 8k output room", async () => {
    const input = request(6500);
    const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
    faux.setResponses([fauxAssistantMessage(fauxToolCall("lookup", {}), { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
    const models = createModels(); models.setProvider(faux.provider);
    let turns = 0;
    input.model.streamFn = (model, context, options) => {
      if (++turns === 1) { expect(options?.maxTokens).toBe(6500); expect(context.tools?.some(t => t.name === "lookup")).toBe(true); }
      return models.streamSimple(model, context, options);
    };
    const result = await new DelegateAgentV2().run(input);
    expect(input.tools[0]!.execute).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ modelCalls: 2, toolCalls: 1, text: "done" });
  });
  it("persists known model usage before tool execution and final release", async () => {
    const input = request(6500);
    const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
    const first = fauxAssistantMessage(fauxToolCall("lookup", {}), { stopReason: "toolUse" });
    const second = fauxAssistantMessage("done");
    first.usage = { ...first.usage, input: 10, output: 2, totalTokens: 12 };
    second.usage = { ...second.usage, input: 20, output: 3, totalTokens: 23 };
    faux.setResponses([first, second]);
    const models = createModels(); models.setProvider(faux.provider);
    input.model.streamFn = models.streamSimple.bind(models);
    const saved: Array<{ inputTokens: number; outputTokens: number }> = [];
    let savedAtRelease = 0;
    input.recordModelUsage = async usage => { await Promise.resolve(); saved.push(usage); };
    input.tools[0]!.execute = vi.fn(async () => {
      expect(saved).toHaveLength(1);
      return { text: "fixture result" };
    });
    input.authorize = async boundary => {
      if (boundary === "release") savedAtRelease = saved.length;
    };
    const result = await new DelegateAgentV2().run(input);
    expect(input.tools[0]!.execute).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: "completed", modelCalls: 2, toolCalls: 1 });
    expect(savedAtRelease).toBe(2);
    expect(saved.at(-1)).toMatchObject({ inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens });
  });
  it.each([63, 180])("uses a single capped short answer if removing tools expands %i normal tokens beyond the short range", async room => {
    const input = request(room);
    input.history = [];
    input.currentTime = "2026-12-11T00:00:00Z";
    input.tools[0]!.description += " prompt schema description".repeat(100);
    const stream = input.model.streamFn;
    input.model.model.contextWindow = 32_768;
    let normalWindow = 0;
    input.model.streamFn = (model, context, options) => {
      normalWindow = 32_768 - clampMaxTokensToContext({ ...model, contextWindow: 32_768 }, context, 32_768) + room;
      return stream(model, context, options);
    };
    expect((await new DelegateAgentV2().run(input)).status).toBe("completed");
    expect(normalWindow).toBeGreaterThan(4096);
    input.model.model.contextWindow = normalWindow;
    input.model.streamFn = vi.fn(request(room).model.streamFn);
    const result = await new DelegateAgentV2().run(input);
    expect(input.model.streamFn).toHaveBeenCalledExactlyOnceWith(expect.anything(),
      expect.objectContaining({ tools: [] }), expect.objectContaining({ maxTokens: 255 }));
    expect(result).toMatchObject({ status: "partial", modelCalls: 1, toolCalls: 0 });
  });
  it("re-estimates a short request after removing the catalog from a measured model turn", async () => {
    const input = request(0);
    input.history = [];
    input.currentTime = "2026-12-11T00:00:00Z";
    input.tools[0]!.description += " search schema".repeat(250);
    input.tools[0]!.execute = async () => ({ text: "result ".repeat(350) });
    const calibration = input.model.streamFn;
    input.model.model.contextWindow = 32_768;
    let firstInputTokens = 0;
    input.model.streamFn = (model, context, options) => {
      firstInputTokens = 32_768 - 4096 - clampMaxTokensToContext(model, context, 32_768);
      return calibration(model, context, options);
    };
    expect((await new DelegateAgentV2().run(input)).modelCalls).toBe(1);

    const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
    faux.setResponses([fauxAssistantMessage("bounded after lookup")]);
    const models = createModels(); models.setProvider(faux.provider);
    input.model.model.contextWindow = firstInputTokens + 4096 + 350;
    let calls = 0;
    const stream = vi.fn<V2RunInput["model"]["streamFn"]>((model, context, options) => {
      if (++calls > 1) return models.streamSimple(model, context, options);
      const response = createAssistantMessageEventStream();
      const lookup = fauxAssistantMessage(fauxToolCall("lookup", {}), { stopReason: "toolUse" });
      const measuredInputTokens = firstInputTokens + 180;
      lookup.usage = { ...lookup.usage, input: measuredInputTokens, output: 25, totalTokens: measuredInputTokens + 25 };
      response.push({ type: "done", reason: "toolUse", message: lookup });
      response.end();
      return response;
    });
    input.model.streamFn = stream;
    const result = await new DelegateAgentV2().run(input);

    expect(result).toMatchObject({ modelCalls: 2, text: "bounded after lookup" });
    expect(stream.mock.calls[1]?.[1].tools).toEqual([]);
    expect(stream.mock.calls[1]?.[2]?.maxTokens).toBe(255);
  });
  it.each([63, 64, 255, 256])("checks the actual SDK serializer at the %i boundary", async room => {
    const input = request(room);
    const binding = createV2ModelBindingFromEnv({ DELEGATE_MODEL_PROVIDER: "bailian", DELEGATE_BAILIAN_API_KEY: "fixture",
      DELEGATE_BAILIAN_BASE_URL: "https://fixture.invalid/v1", DELEGATE_BAILIAN_MODEL: "fixture" });
    if (!binding.ok) throw Error(binding.reason);
    const fetch = vi.fn(async (_url: unknown, init: RequestInit | undefined) => {
      const body = JSON.parse(String(init?.body));
      expect(body.max_tokens).toBe(room);
      expect(body.tools?.some((t: any) => t.function.name === "lookup") ?? false).toBe(room >= 256);
      expect(body.messages.some((m: any) => m.role === "assistant" && m.content === "previous evidence")).toBe(true);
      return new Response('data: {"id":"fixture","choices":[{"index":0,"delta":{"content":"wire answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
    });
    input.model = { ...binding.binding, model: { ...binding.binding.model, contextWindow: input.model.model.contextWindow } };
    // Intercept the actual wire boundary for both plain and observed streams.
    vi.stubGlobal("fetch", fetch);
    try {
      const result = await new DelegateAgentV2().run(input);
      expect(fetch).toHaveBeenCalledTimes(room < 64 ? 0 : 1);
      expect(result.modelCalls).toBe(room < 64 ? 0 : 1);
      if (room >= 64) {
        expect(result.text).toBe("wire answer");
        expect(result.spans).toContainEqual(expect.objectContaining({ module: "model", resultRef: "http:200" }));
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("keeps defaults and deployment overrides independent", () => {
    const env = { DELEGATE_MODEL_PROVIDER: "bailian", DELEGATE_BAILIAN_API_KEY: "fixture" };
    expect(resolveV2Budget(env)).toMatchObject({ outputTokens: 12_288, contextBytes: 64_000, totalTokens: 200_000 });
    expect(createV2ModelBindingFromEnv(env)).toMatchObject({ binding: { model: { contextWindow: 32_768, maxTokens: 12_288 } } });
    expect(createV2ModelBindingFromEnv({ ...env, DELEGATE_PI_CONTEXT_WINDOW_TOKENS: "65536", DELEGATE_V2_OUTPUT_TOKENS: "2048" }))
      .toMatchObject({ binding: { model: { contextWindow: 65_536, maxTokens: 2048 } } });
  });
  it.each(["", "  "])("uses the V2 default for a blank context window setting (%j)", contextWindow => {
    const env = { DELEGATE_MODEL_PROVIDER: "bailian", DELEGATE_BAILIAN_API_KEY: "fixture",
      DELEGATE_PI_CONTEXT_WINDOW_TOKENS: contextWindow };
    expect(createV2ModelBindingFromEnv(env)).toMatchObject({ binding: { model: { contextWindow: 32_768 } } });
  });
});
