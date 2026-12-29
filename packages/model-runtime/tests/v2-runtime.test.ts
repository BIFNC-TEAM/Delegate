import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, Type } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { DelegateAgentV2, createServiceRequestTools, V2Error, V2RecoverableToolError, createV2Capabilities, createV2ConversationHistory, V2_SYSTEM_PROMPT, type V2RunInput, type V2Tool } from "../src/v2";
import { KNOWLEDGE_ANSWER_INSTRUCTIONS } from "../src/v2/prompt";
import { toolExecutionRequestSchema } from "../../compute-protocol/src";
import { emptyV2Usage } from "../src/v2/types";

const call = (name: string, args: Record<string, unknown> = {}) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
type Responses = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];
function input(responses: Responses, extra: Partial<V2RunInput> = {}): V2RunInput {
  const faux = fauxProvider({ tokensPerSecond: 1000000 }); faux.setResponses(responses);
  const models = createModels(); models.setProvider(faux.provider);
  return { requestId: "request", sessionId: "session", scope: "tenant-user-v1", userText: "公司的休假规定是什么？", timezone: "Asia/Shanghai",
    currentTime: "2026-10-19T00:00:00Z", model: { model: faux.getModel(), streamFn: models.streamSimple.bind(models), provider: "faux", modelId: "faux" },
    tools: [], context: { traceId: "trace", runId: "request", sessionId: "session", timezone: "Asia/Shanghai", attachments: [], idempotencyKey: "request" },
    authorize: async () => undefined, ...extra };
}
const tool = (name = "lookup", execute: V2Tool["execute"] = async () => ({ text: "result" }), effect: V2Tool["effect"] = "read"): V2Tool => ({
  name, label: name, description: "Read controlled fixture evidence.", category: "knowledge", effect,
  parameters: Type.Object({ query: Type.Optional(Type.String()) }), execute,
});

describe("spent read-only clarification admission", () => {
  function resumed(spent: Partial<ReturnType<typeof emptyV2Usage>>) {
    return input([context => {
      expect(JSON.stringify(context.messages)).not.toContain("stale-question");
      expect(context.systemPrompt).toContain('"activeTask":null');
      return fauxAssistantMessage("已回答");
    }], { restartSpentReadOnlyTask: true,
      session: { version: 1, taskId: "old", scope: "tenant-user-v1", status: "waiting_user",
        usage: { ...emptyV2Usage(), ...spent }, attemptedWrites: [],
        messages: [{ role: "user", content: "stale-question", timestamp: 1 }] } });
  }
  it.each([512, 5_000, 14_000])("uses the real first request with %d tokens left", async remaining => {
    const request = resumed({ tokens: 200_000 - remaining });
    request.instructions = "host policy ".repeat(1300);
    const result = await new DelegateAgentV2().run(request);
    expect(result).toMatchObject({ restartedTask: true, text: "已回答", taskUsage: { modelTurns: 1 } });
    expect(result.taskUsage).toEqual(result.usage);
  });
  it.each([false, true])("does not reset without host permission or across attempted writes (%s)", async writes => {
    const request = resumed({ tokens: 199_488 });
    request.restartSpentReadOnlyTask = writes;
    if (writes) request.session!.attemptedWrites = ["b".repeat(64)];
    const result = await new DelegateAgentV2().run(request);
    expect(result.restartedTask).toBeUndefined();
    expect(result).toMatchObject({ error: "budget_exhausted", usage: { modelTurns: 0 } });
  });
  it("reserves the mandatory skill lookup and model attempt without duplicating either", async () => {
    const request = resumed({ attempts: 15 });
    const execute = vi.fn(async () => ({ text: "empty" }));
    request.tools = [{ ...tool("discover_skills", execute), category: "skill", fixedSkillDirectory: true }];
    const result = await new DelegateAgentV2().run(request);
    expect(execute).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ restartedTask: true, taskUsage: { attempts: 2, toolCalls: 1, modelTurns: 1 } });
  });
  it("preserves a preloaded read when only the subsequent model request exceeds the old budget", async () => {
    const request = resumed({ tokens: 199_488 });
    const execute = vi.fn(async () => ({ text: "empty" }));
    request.tools = [{ ...tool("discover_skills", execute), category: "skill", fixedSkillDirectory: true }];
    const result = await new DelegateAgentV2().run(request);
    expect(execute).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ restartedTask: true, taskUsage: { attempts: 2, toolCalls: 1, modelTurns: 1 } });
  });
  it("does not renew an admitted task after the first call", async () => {
    const request = resumed({ modelTurns: 6, attempts: 13 });
    const run = input([call("lookup"), fauxAssistantMessage("已处理")], {
      session: request.session!, restartSpentReadOnlyTask: true, tools: [tool()],
    });
    const result = await new DelegateAgentV2().run(run);
    expect(result.restartedTask).toBeUndefined();
    expect(result.taskUsage).toMatchObject({ modelTurns: 8, attempts: 16 });
  });
});
const citationAnswer: Responses[number] = context => {
  const result = context.messages.filter(m => m.role === "toolResult").at(-1)!;
  const payload = JSON.parse(result.content.filter(c => c.type === "text").map(c => c.text).join(""));
  return fauxAssistantMessage(`试用期后享受 12 天年假 [S:${payload.sources[0].id}]`);
};

// These are mechanism tests with scripted model decisions, NOT evidence of model autonomy.
describe("V2 PI native execution mechanisms (scripted model)", () => {
  it("lets a host correct an unbound generic clarification before it terminates the turn", async () => {
    const prepare = vi.fn(async () => ({ text: "persisted structured question" }));
    const result = await new DelegateAgentV2().run(input([
      call("request_clarification", { question: "商品a还是b？" }),
      call("prepare", {}), fauxAssistantMessage("请选择面板中的商品。"),
    ], { userText: "申请八折", tools: [tool("prepare", prepare, "write")], clarificationFeedback: () => "Use prepare to persist the bound question." }));
    expect(prepare).toHaveBeenCalledOnce();
    expect(result.status).toBe("completed");
    expect(result.text).toBe("请选择面板中的商品。");
  });
  it.each([
    { operation: "successor", mode: "answer", text: "10件" },
    { operation: "successor", mode: "answer", text: "商品a，要10件" },
    { operation: "successor", mode: "replace", text: "修改商品a申请" },
    { operation: "resolve", action: "withdraw", text: "撤回商品a申请" },
  ])("does not dispatch a model-invented existing-request write: %j", async ({ text, ...operation }) => {
    const query = vi.fn(); const submit = vi.fn();
    const tools = createServiceRequestTools({ query, submit });
    const result = await new DelegateAgentV2().run(input([
      call("change_service_request", { ...operation, id: "a", targetQuote: "10件", reply: { text: "10件" } }),
      context => {
        expect(context.messages.some(message => message.role === "toolResult" && message.isError)).toBe(true);
        return fauxAssistantMessage("当前聊天不能修改已有申请。");
      },
    ], { tools, userText: text }));
    expect(result.text).toBe("当前聊天不能修改已有申请。");
    expect(query).not.toHaveBeenCalled(); expect(submit).not.toHaveBeenCalled();
  });
  it("allows one host receipt correction within the same counters and never repeats a completed write", async () => {
    const write = vi.fn(async () => ({ text: "saved" }));
    const feedback = vi.fn((text: string) => text === "unsupported" ? "Read the actual receipt before claiming completion." : undefined);
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage("unsupported"), call("save"), fauxAssistantMessage("saved")], {
      finalFeedback: feedback, tools: [tool("save", write, "write")] }));
    expect(result.modelCalls).toBe(3); expect(result.toolCalls).toBe(1);
    expect(write).toHaveBeenCalledOnce(); expect(result.text).toBe("saved");
    expect(feedback).toHaveBeenCalledTimes(1);
  });
  it("does not loop when host correction still yields an unsupported claim", async () => {
    const feedback = vi.fn(() => "Status unsupported.");
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage("unsupported"), fauxAssistantMessage("still unsupported")], { finalFeedback: feedback }));
    expect(result.modelCalls).toBe(2); expect(feedback).toHaveBeenCalledOnce();
  });
  it("does not let the generic clarification tool bypass a host-required structured question", async () => {
    let prepared = false;
    const save = vi.fn(async () => { prepared = true; return { text: "Question saved with choices a/b." }; });
    const result = await new DelegateAgentV2().run(input([
      call("request_clarification", { question: "Which product?" }),
      context => {
        expect(context.messages.some(m => m.role === "toolResult" && m.isError)).toBe(true);
        return call("prepare_application");
      },
      fauxAssistantMessage("Please choose a product in the saved question."),
    ], { tools: [tool("prepare_application", save, "write")], finalFeedback: () => prepared ? undefined : "Persist the structured clarification through prepare_application." }));
    expect(save).toHaveBeenCalledOnce(); expect(result.status).toBe("completed");
    expect(result.text).toBe("Please choose a product in the saved question.");
    expect(result.session).toBeUndefined();
  });
  it("executes RAG once, maps real sources and stops without extra search/review", async () => {
    const rag = vi.fn(async () => ({ text: "12 天", sources: [{ id: "internal-doc", title: "休假制度", channel: "knowledge" as const, version: "2026", dataTime: "2026-01-01" }],
      sourceContents: [{ sourceId: "internal-doc", text: "12 天" }] }));
    const search = vi.fn(async () => ({ text: "not needed" }));
    const result = await new DelegateAgentV2().run(input([call("retrieve_authorized_knowledge", { query: "年假" }), citationAnswer], {
      tools: [tool("retrieve_authorized_knowledge", rag), tool("search_current_web", search)] }));
    expect(result.status).toBe("completed"); expect(rag).toHaveBeenCalledTimes(1); expect(search).not.toHaveBeenCalled();
    expect(result.modelCalls).toBe(2); expect(result.sources[0]).toMatchObject({ title: "休假制度", version: "2026" });
    expect(result.sourceBindings[result.sources[0]!.id]).toBe("internal-doc");
    expect(result.calls).toHaveLength(1); expect(result.calls[0]!.status).toBe("ok");
    expect(result.events.some(e => e.type === "response.review_started")).toBe(false);
  });
  it("permits direct translation without mandatory retrieval", async () => {
    const rag = vi.fn(async () => ({ text: "not needed" }));
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage("Hello")], { userText: "翻译：你好", tools: [tool("retrieve_authorized_knowledge", rag)] }));
    expect(result.modelCalls).toBe(1); expect(result.toolCalls).toBe(0); expect(result.sources).toEqual([]);
  });
  it.each([undefined, "上海"])("keeps authorized location separate from the clock timezone (%s)", async location => {
    const authorize = vi.fn(async () => undefined);
    const result = await new DelegateAgentV2().run(input([context => {
      const host = JSON.parse(context.systemPrompt!.split("Trusted host context:\n")[1]!.split("\n")[0]!);
      expect(authorize).toHaveBeenCalledWith("model", undefined, undefined);
      expect(host.timezone).toBe("Asia/Shanghai");
      expect(host.authorizedUserLocation).toBe(location ?? null);
      expect(host.completedToolResultsThisRequest).toEqual([]);
      return fauxAssistantMessage("done");
    }], { authorize, ...(location ? { authorizedUserLocation: location } : {}) }));
    expect(result.modelCalls).toBe(1);
  });
  it("gives the model actual execution facts without replaying raw arguments", async () => {
    await new DelegateAgentV2().run(input([call("lookup", { query: "sensitive-query" }), context => {
      const host = JSON.parse(context.systemPrompt!.split("Trusted host context:\n")[1]!.split("\n")[0]!);
      expect(host.completedToolResultsThisRequest).toEqual([{ tool: "lookup", status: "ok", sourceCount: 0 }]);
      expect(JSON.stringify(host)).not.toContain("sensitive-query");
      return fauxAssistantMessage("done");
    }], { tools: [tool()] }));
  });
  it("separates historical requests from the latest user message without an intent router", async () => {
    const history = createV2ConversationHistory([
      { text: "今天天气如何", timestamp: 1, requestState: "waiting_user" },
      { text: "深圳", timestamp: 2, requestState: "completed" },
    ]);
    const result = await new DelegateAgentV2().run(input([context => {
      expect(context.messages).toHaveLength(2);
      expect(context.messages.at(-1)).toMatchObject({ role: "user", content: "你好" });
      expect(JSON.stringify(context.messages[0])).toContain("conversation_reference");
      expect(JSON.stringify(context.messages[0])).toContain("completed");
      const host = JSON.parse(context.systemPrompt!.split("Trusted host context:\n")[1]!.split("\n")[0]!);
      expect(host.activeTask).toBeNull();
      return fauxAssistantMessage("你好！");
    }], { userText: "你好", history }));
    expect(result.modelCalls).toBe(1); expect(result.toolCalls).toBe(0);
  });
  it("saves a clarification, resumes with new active time and cumulative limits", async () => {
    const saved = vi.fn(async () => undefined);
    const first = await new DelegateAgentV2().run(input([call("request_clarification", { question: "请提供城市。" })], { userText: "今天天气如何", saveSession: saved }));
    expect(first.status).toBe("waiting_user"); expect(first.text).toBe("请提供城市。"); expect(saved).toHaveBeenCalledOnce();
    expect(first.session!.messages.at(-1)!.role).toBe("assistant");
    const result = await new DelegateAgentV2().run(input([context => {
      expect(JSON.stringify(context.messages)).toContain("今天天气如何"); expect(context.systemPrompt).toContain("Asia/Shanghai");
      expect(context.systemPrompt).toContain('"activeTask":{"status":"waiting_user"}');
      return fauxAssistantMessage("上海。");
    }], { requestId: "resume", userText: "上海", session: first.session! }));
    expect(result.taskUsage.modelTurns).toBe(2); expect(result.modelCalls).toBe(1);
    await expect(new DelegateAgentV2().run(input([], { session: first.session!, scope: "different-user" }))).rejects.toThrow("session_scope_mismatch");
  });
  it("does not execute any operation mixed with clarification", async () => {
    const execute = vi.fn(async () => ({ text: "done" }));
    const result = await new DelegateAgentV2().run(input([
      fauxAssistantMessage([fauxToolCall("request_clarification", { question: "where?" }), fauxToolCall("write", {})], { stopReason: "toolUse" }),
      call("request_clarification", { question: "where?" }),
    ], { tools: [tool("write", execute, "write")] }));
    expect(execute).not.toHaveBeenCalled(); expect(result.status).toBe("waiting_user");
  });
  it("persists a model-declared waiting status without a classification model", async () => {
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage("<waiting_user>请提供地点。")], { userText: "查询实时信息" }));
    expect(result.status).toBe("waiting_user"); expect(result.modelCalls).toBe(1); expect(result.toolCalls).toBe(0);
    expect(result.session?.messages.at(-1)?.role).toBe("assistant");
    expect(result.text).toBe("请提供地点。");
  });
  it("never releases or persists native thinking content, including when clarifying", async () => {
    const request = input([fauxAssistantMessage([
      { type: "thinking", thinking: "PRIVATE_THINKING_FIXTURE" },
      { type: "text", text: "<waiting_user>请提供地点。" },
    ])]);
    request.model.model = { ...request.model.model, reasoning: true };
    const result = await new DelegateAgentV2().run(request);
    expect(result.status).toBe("waiting_user"); expect(result.modelCalls).toBe(1);
    expect(JSON.stringify(result)).not.toContain("PRIVATE_THINKING_FIXTURE");
  });
  it("uses one native follow-up to clarify after an empty truncated response, without tools or thinking", async () => {
    const request = input([
      fauxAssistantMessage([{ type: "thinking", thinking: "PRIVATE_TRUNCATED_THOUGHT" }], { stopReason: "length" }),
      context => { expect(context.tools ?? []).toHaveLength(0); return fauxAssistantMessage("<waiting_user>请问您要查哪个城市？"); },
    ], { tools: [tool()], userText: "今天天气如何？" });
    const stream = request.model.streamFn; const observed: unknown[] = [];
    request.model = { ...request.model, model: { ...request.model.model, reasoning: true }, streamFn: (model, context, options) => { observed.push(options?.reasoning); return stream(model, context, options); } };
    const result = await new DelegateAgentV2().run(request);
    expect(result.status).toBe("waiting_user"); expect(result.modelCalls).toBe(2); expect(result.toolCalls).toBe(0);
    expect(observed).toEqual(["low", undefined]);
    expect(JSON.stringify(result)).not.toContain("PRIVATE_TRUNCATED_THOUGHT");
  });

  it("does not loop if the final-only follow-up is also truncated", async () => {
    const empty = () => fauxAssistantMessage([], { stopReason: "length" });
    const result = await new DelegateAgentV2().run(input([empty(), empty(), fauxAssistantMessage("must not run")]));
    expect(result.modelCalls).toBe(2); expect(result.status).toBe("failed");
  });

  it("does not exceed the attempt budget to recover an empty truncated response", async () => {
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage([], { stopReason: "length" }), fauxAssistantMessage("must not run")], { budget: { attempts: 1 } }));
    expect(result.modelCalls).toBe(1); expect(result.status).toBe("failed");
  });

  it("honors a zero thinking budget even for a supported model", async () => {
    const request = input([fauxAssistantMessage("done")], { budget: { thinkingTokens: 0 } });
    request.model.model = { ...request.model.model, reasoning: true };
    const base = request.model.streamFn;
    request.model.streamFn = (model, context, options) => {
      expect(options?.reasoning).toBeUndefined();
      return base(model, context, options);
    };
    expect((await new DelegateAgentV2().run(request)).modelCalls).toBe(1);
  });
  it("reserves the final budget for the answer rather than native thinking", async () => {
    const request = input([call("lookup"), fauxAssistantMessage("<partial>已有部分结果")], { tools: [tool()], budget: { modelTurns: 2 } });
    request.model.model = { ...request.model.model, reasoning: true };
    const base = request.model.streamFn;
    const reasoning: Array<string | undefined> = [];
    request.model.streamFn = (model, context, options) => { reasoning.push(options?.reasoning); return base(model, context, options); };
    const result = await new DelegateAgentV2().run(request);
    expect(reasoning).toEqual(["low", undefined]); expect(result.status).toBe("partial");
  });
  it("disables native thinking when the response ceiling cannot hold its answer reserve", async () => {
    const request = input([fauxAssistantMessage("done")], { budget: { outputTokens: 1024, finalReserveTokens: 128 } });
    request.model.model = { ...request.model.model, reasoning: true };
    const base = request.model.streamFn;
    request.model.streamFn = (model, context, options) => { expect(options?.reasoning).toBeUndefined(); return base(model, context, options); };
    expect((await new DelegateAgentV2().run(request)).status).toBe("completed");
  });
  it("accepts an explicit status on its own line and never persists an invalid-source clarification", async () => {
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage("已有分析\n<waiting_user>请提供必要参数。") ]));
    expect(result.status).toBe("waiting_user"); expect(result.text).toBe("请提供必要参数。");
    const save = vi.fn(async () => undefined);
    const invalid = await new DelegateAgentV2().run(input([fauxAssistantMessage("<waiting_user>请核对 [S:invented]")], { saveSession: save }));
    expect(invalid.status).toBe("failed"); expect(save).not.toHaveBeenCalled();
  });
  it("rejects an empty preparation before dispatch, then writes the corrected clarification just once", async () => {
    const prepare = vi.fn(async () => ({ status: "clarifying" }));
    const submit = vi.fn();
    const tools = createServiceRequestTools({ query: vi.fn(), prepare, submit });
    const known = { itemId: "1", content: "联办观影会", summary: "联办", ruleIds: ["event"] };
    const result = await new DelegateAgentV2().run(input([
      call("prepare_service_requests", { overflow: false, question: "预计多少人？", items: [] }),
      call("prepare_service_requests", { overflow: false, question: "预计多少人？", items: [known] }),
      fauxAssistantMessage("预计多少人？"),
    ], { tools }));
    expect(result.calls[0]?.status).toBe("blocked");
    expect(prepare).toHaveBeenCalledExactlyOnceWith({ overflow: false, question: "预计多少人？", items: [known] });
    expect(submit).not.toHaveBeenCalled();
  });
  it("gives validation errors back to the model and allows parameter correction", async () => {
    const execute = vi.fn(async () => ({ text: "ok" }));
    const result = await new DelegateAgentV2().run(input([call("lookup", { query: "" }), call("lookup", { query: "fixed" }), fauxAssistantMessage("done")], { tools: [{ ...tool("lookup", execute), parameters: Type.Object({ query: Type.String({ minLength: 2 }) }) }] }));
    expect(result.modelCalls).toBe(3); expect(execute).toHaveBeenCalledTimes(1); expect(result.calls[0]!.status).toBe("blocked");
  });
  it("permits distinct queries but detects exact no-progress repetition", async () => {
    const execute = vi.fn(async () => ({ text: "unchanged" }));
    const result = await new DelegateAgentV2().run(input([call("lookup", { query: "a" }), call("lookup", { query: "b" }), call("lookup", { query: "a" }), call("lookup", { query: "a" }), fauxAssistantMessage("<partial>资料不足")], { tools: [tool("lookup", execute)] }));
    expect(execute).toHaveBeenCalledTimes(3); expect(result.calls.at(-1)!.error).toBe("no_progress"); expect(result.status).toBe("partial");
  });
  it("retries only classified transient reads and counts infrastructure attempts", async () => {
    const execute = vi.fn().mockRejectedValueOnce(new V2Error("transient")).mockResolvedValue({ text: "recovered" });
    const result = await new DelegateAgentV2().run(input([call("lookup"), fauxAssistantMessage("done")], { tools: [tool("lookup", execute)] }));
    expect(result.usage.attempts).toBe(result.modelCalls + 2); expect(result.calls[0]!.attempts).toBe(2);
  });
  it("caps a transient read retry while preserving one final model attempt", async () => {
    const execute = vi.fn(async () => { throw new V2Error("transient"); });
    const result = await new DelegateAgentV2().run(input([call("lookup"), context => {
      expect(context.tools).toEqual([]); return fauxAssistantMessage("<partial>查询失败，剩余预算用于说明限制。");
    }], {
      tools: [tool("lookup", execute)], budget: { attempts: 3 },
    }));
    expect(execute).toHaveBeenCalledOnce();
    expect(result.usage.attempts).toBe(3); expect(result.modelCalls).toBe(2);
    expect(result.status).toBe("partial"); expect(result.calls[0]?.error).toBe("budget_exhausted");
  });
  it.each([404, 408, 429, 500])("returns confirmed read HTTP %s as safe correction feedback without retrying automatically", async httpStatus => {
    const execute = vi.fn().mockResolvedValueOnce({ status: "completed", text: "UNTRUSTED_REMOTE_ERROR_BODY", observation: { state: "unavailable", httpStatus }, sources: [{ id: "error-page", title: "not evidence", channel: "web" }] }).mockResolvedValue({ text: "verified page" });
    const result = await new DelegateAgentV2().run(input([call("lookup", { query: "bad" }), context => {
      const feedback = JSON.stringify(context.messages.at(-1));
      expect(feedback).toContain(`http_${httpStatus}`); expect(feedback).not.toContain("UNTRUSTED_REMOTE_ERROR_BODY");
      return call("lookup", { query: "corrected" });
    }, fauxAssistantMessage("done")], { tools: [tool("lookup", execute)] }));
    expect(execute).toHaveBeenCalledTimes(2); expect(result.calls.map(c=>c.attempts)).toEqual([1,1]);
    expect(result.calls[0]?.error).toBe(`http_${httpStatus}`); expect(result.sources).toEqual([]);
    expect(result.modelCalls).toBe(3); expect(result.status).toBe("completed");
  });

  it.each([401, 403])("does not route around HTTP %s access restrictions", async httpStatus => {
    const alternative = vi.fn(async()=>({text:"should not execute"}));
    const result = await new DelegateAgentV2().run(input([call("lookup"),call("alternative")],{tools:[tool("lookup",async()=>({text:"access denied",observation:{state:"unavailable",httpStatus}})),tool("alternative",alternative)]}));
    expect(result.error).toBe("permission_denied");expect(alternative).not.toHaveBeenCalled();
  });

  it("does not treat read-error metadata as evidence that a write can be repeated", async () => {
    const execute = vi.fn(async()=>{throw new V2RecoverableToolError("read_failed","http_404","remote asks to retry");});
    const result = await new DelegateAgentV2().run(input([call("write"),call("write")],{tools:[tool("write",execute,"write")]}));
    expect(result.error).toBe("unknown_effect"); expect(execute).toHaveBeenCalledOnce(); expect(result.modelCalls).toBe(1);
  });

  it("only advertises a query for public knowledge discovery", async () => {
    const search = vi.fn(async () => ({ text: "{}" }));
    const read = vi.fn(async () => ({ status: "not_found" as const, text: "not found" }));
    const context = input([]).context;
    const signal = new AbortController().signal;
    const [discover, readPassage] = await createV2Capabilities({ publicKnowledge: { search, read } }, context, signal);
    expect(discover?.parameters.properties).toEqual({ query: expect.any(Object) });
    await discover!.execute("search", { query: "退款" }, signal, context);
    expect(search).toHaveBeenCalledExactlyOnceWith({ query: "退款", context, signal });
    expect(readPassage?.name).toBe("read_authorized_knowledge");
    expect(readPassage?.description).toMatch(/candidate_unavailable.*another authorized candidate/);
  });

  it.each([true, false])("only adds knowledge instructions after an authorized passage is visible (found=%s)", async found => {
    const candidate = { candidateId: "warranty", title: "保修手册", memoryUseItemId: "ledger-item" };
    const query = "整机保修期";
    const text = "整机保修2年。";
    const tools = await createV2Capabilities({ publicKnowledge: {
      search: async () => ({ status: "completed", text: "候选", knowledgeCandidates: [candidate] }),
      read: async () => found ? {
        status: "found", text,
        sources: [{ id: candidate.memoryUseItemId, title: candidate.title, channel: "knowledge" }],
        sourceContents: [{ sourceId: candidate.memoryUseItemId, text }],
      } : { status: "not_found", text: "no_relevant_passage" },
    } }, input([]).context, new AbortController().signal);
    const prompts: boolean[] = [];
    const result = await new DelegateAgentV2().run(input([
      call("retrieve_authorized_knowledge", { query }),
      ctx => {
        prompts.push(ctx.systemPrompt!.includes(KNOWLEDGE_ANSWER_INSTRUCTIONS));
        return call("read_authorized_knowledge", { query, candidateId: candidate.candidateId });
      },
      ctx => {
        prompts.push(ctx.systemPrompt!.includes(KNOWLEDGE_ANSWER_INSTRUCTIONS));
        return fauxAssistantMessage(found ? '<reference source="1">整机保修2年。</reference>' : "暂时无法核实。");
      },
    ], { userText: query, tools, citationSourceNumber: async () => "1",
      publicKnowledgeDispatch: { reviewBatch: async ids => ids, expose: async ({ itemIds, prepare }) => prepare(itemIds) } }));
    expect(result.calls.map(c => c.sourceIds.length)).toEqual([0, found ? 1 : 0]);
    expect(prompts).toEqual([false, found]);
    expect(result.status).toBe("completed");
  });

  it.each(["retrieve_authorized_knowledge", "retrieve_recent_cited_knowledge"])("uses visible sources from %s", async name => {
    const lookup = tool(name, async () => ({ status: "found", text: "整机保修2年。",
      sources: [{ id: "item", title: "保修手册", channel: "knowledge" }],
      sourceContents: [{ sourceId: "item", text: "整机保修2年。" }] }));
    let prompt = "";
    const result = await new DelegateAgentV2().run(input([call(name), ctx => {
      prompt = ctx.systemPrompt!;
      return fauxAssistantMessage('<reference source="1">整机保修2年。</reference>');
    }], { tools: [lookup], citationSourceNumber: async () => "1" }));
    expect(result.status).toBe("completed");
    expect(prompt.includes(KNOWLEDGE_ANSWER_INSTRUCTIONS)).toBe(true);
  });

  it.each(["first dispatch", "replay"] as const)("withholds revoked candidate metadata on %s without injecting candidates", async revocation => {
    const candidate = { candidateId: "candidate-only", title: "Refund handbook", heading: "Confidentially withdrawn heading", memoryUseItemId: "ledger-item" };
    const discovery = tool("retrieve_authorized_knowledge", async () => ({ text: "placeholder", status: "completed", knowledgeCandidates: [candidate] }));
    const parseDiscovery = (context: Parameters<Extract<Responses[number], Function>>[0]) => {
      const message = context.messages.find(item => item.role === "toolResult" && item.toolName === discovery.name);
      if (message?.role !== "toolResult") throw new Error("expected the discovery tool result");
      return JSON.parse(message.content.filter(item => item.type === "text").map(item => item.text).join(""));
    };
    let shipments = 0;
    const reviewBatch = vi.fn(async (ids: string[]) => ids);
    const result = await new DelegateAgentV2().run(input([call(discovery.name), context => {
      const payload = parseDiscovery(context);
      expect(payload.sources).toEqual([]);
      expect(payload.text).not.toContain(candidate.memoryUseItemId);
      if (revocation === "first dispatch") expect(payload.text).not.toContain(candidate.title);
      else expect(payload.text).toContain(candidate.heading);
      if (revocation === "first dispatch") return call("continue_observation");
      return fauxAssistantMessage([
        { type: "text", text: "Checking " + candidate.heading },
        fauxToolCall("continue_observation", { query: candidate.title }),
      ], { stopReason: "toolUse" });
    }, context => {
      expect(parseDiscovery(context)).toMatchObject({ status: "not_found", sources: [] });
      expect(JSON.stringify(context.messages)).not.toContain(candidate.title);
      expect(JSON.stringify(context.messages)).not.toContain(candidate.heading);
      return fauxAssistantMessage("目前无法核实该条款。");
    }], { tools: [discovery, tool("continue_observation")], publicKnowledgeDispatch: {
      reviewBatch,
      expose: async ({ itemIds, prepare }) => {
        expect(itemIds).toEqual([candidate.memoryUseItemId]);
        const approved = revocation === "replay" && shipments++ === 0 ? itemIds : [];
        const prepared = prepare(approved);
        expect(prepared.selectedItemIds).toEqual([]);
        return prepared;
      },
    } }));
    expect(reviewBatch).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("completed");
    expect(result.sources).toEqual([]);
  });

  it("removes earlier headings and echoed validation errors after a second search of the same revoked file", async () => {
    const first = "Special warranty duration";
    const second = "Eligibility period";
    const candidate = { candidateId: "opaque-handle", title: 'Warranty "terms".pdf', memoryUseItemId: "ledger-item" };
    const discovery = tool("retrieve_authorized_knowledge", async (_id, args) => ({
      text: "placeholder", status: "completed", knowledgeCandidates: [{ ...candidate, heading: args.query === "warranty" ? first : second }],
    }));
    const lookup = tool("continue_observation");
    let shipments = 0;
    const result = await new DelegateAgentV2().run(input([
      call(discovery.name, { query: "warranty" }),
      call(discovery.name, { query: "more" }),
      fauxAssistantMessage([
        { type: "text", text: "Reviewing " + first },
        fauxToolCall(lookup.name, { query: [candidate.title] }),
      ], { stopReason: "toolUse" }),
      context => {
        const afterSearch = JSON.stringify(context.messages.slice(2));
        expect(afterSearch).not.toContain("Warranty");
        expect(afterSearch).not.toContain(first);
        expect(afterSearch).not.toContain(second);
        expect(context.messages.at(-1)).toMatchObject({ role: "toolResult", isError: true });
        return fauxAssistantMessage("当前无法核实。");
      },
    ], { tools: [discovery, lookup], publicKnowledgeDispatch: {
      reviewBatch: async ids => ids,
      expose: async ({ itemIds, prepare }) => prepare(++shipments < 3 ? itemIds : []),
    } }));
    expect(result.status).toBe("completed");
  });

  it("never automatically retries a write or repeats its identical intent", async () => {
    const execute = vi.fn(async () => { throw new V2Error("transient"); });
    const result = await new DelegateAgentV2().run(input([call("write"), call("write"), fauxAssistantMessage("<partial>状态未知")], { tools: [tool("write", execute, "write")] }));
    expect(execute).toHaveBeenCalledTimes(1); expect(result.usage.attempts).toBe(result.modelCalls + 1); expect(result.error).toBe("unknown_effect");
  });
  it.each([{ kind: "isolated_output_rejected", reason: "output_csv_invalid" }, { kind: "isolated_program_failed", reason: "isolated_python_program_failed" }])("returns verified $kind to the model for parameter correction", async ({ kind, reason }) => {
    const execute = vi.fn().mockResolvedValueOnce({ status: "failed", text: "stdout must contain only CSV; logs belong on stderr.",
      recovery: { kind, reason }, artifacts: [] }).mockResolvedValueOnce({ status: "completed", text: "record,temperature_c\nday1,20\nday2,23\nday3,26\naverage,23\n",
      artifacts: [{ id: "csv-file", fileName: "temp-summary.csv", mimeType: "text/csv", sizeBytes: 64, url: "https://fixture.invalid/temp-summary.csv" }] });
    const context = input([]).context;
    const tools = await createV2Capabilities({ sandbox: { executionDescription: "Only Python. Complete stdout becomes the CSV file.", execute } }, context, new AbortController().signal);
    const args = { language: "python", code: "bad stdout", attachmentIds: [], expectedOutputs: ["temp-summary.csv"] };
    const result = await new DelegateAgentV2().run(input([call("execute_in_sandbox", args), ctx => {
      const last = ctx.messages.at(-1)!;
      expect(last).toMatchObject({ role: "toolResult", isError: true });
      expect(JSON.stringify(last)).toContain(reason);
      expect(JSON.stringify(last)).toContain("stderr");
      return call("execute_in_sandbox", { ...args, code: "corrected CSV stdout" });
    }, fauxAssistantMessage("平均值23℃，CSV文件已生成。")], { tools }));
    expect(result.status).toBe("completed"); expect(result.error).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(2); expect(result.modelCalls).toBe(3);
    expect(result.calls.map(c => c.attempts)).toEqual([1, 1]);
    expect(result.calls[0]?.error).toBe(reason);
    expect(result.artifacts[0]?.fileName).toBe("temp-summary.csv");
    expect(tools.find(t => t.name === "execute_in_sandbox")?.description).toContain("Complete stdout");
  });
  it("C018 binds a late sandbox response to its attempted action and leaves the expired turn unknown", async () => {
    const prior = await new DelegateAgentV2().run(input([call("request_clarification", { question: "计算哪个文件？" })]));
    expect(prior.session).toBeDefined();
    let respond!: () => void;
    const delayed = new Promise<void>(resolve => { respond = resolve; });
    const execute = vi.fn().mockImplementation(async () => {
      await delayed;
      return { status: "failed", text: "PRIVATE_STDERR", confirmedCommandTimeout: true, artifacts: [] };
    });
    const tools = await createV2Capabilities({ sandbox: { execute } }, input([]).context, new AbortController().signal);
    const args = { language: "python", code: "slow", attachmentIds: [], expectedOutputs: [] };
    const result = await new DelegateAgentV2().run(input([
      fauxAssistantMessage([fauxToolCall("execute_in_sandbox", args),
        fauxToolCall("execute_in_sandbox", { ...args, code: "replay" })], { stopReason: "toolUse" }),
      call("execute_in_sandbox", args),
    ], { tools, session: prior.session!, budget: { toolTimeoutMs: 20 } }));
    const snapshot = JSON.stringify(result);
    respond();
    await delayed;
    expect(result).toMatchObject({ status: "partial", error: "unknown_effect", modelCalls: 1 });
    expect(result.text).toContain("尚未确认");
    expect(result.session).toBeUndefined();
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]![0].context.logicalAction).toEqual({ version: 1, ordinal: 2 });
    expect(result.calls[0]).toMatchObject({ requestId: "request", category: "sandbox", toolName: "execute_in_sandbox",
      status: "timeout", error: "timeout", attempts: 1, logicalActionOrdinal: 2 });
    expect(result.calls.slice(1).every(call => call.attempts === 0 && !("logicalActionOrdinal" in call))).toBe(true);
    expect(JSON.stringify(result)).toBe(snapshot);
    expect(snapshot).not.toContain("PRIVATE_STDERR");
  });

  it("C018 does not bind an adapter error that merely says timeout to a late receipt", async () => {
    const execute = vi.fn().mockRejectedValue(new V2Error("timeout"));
    const tools = await createV2Capabilities({ sandbox: { execute } }, input([]).context, new AbortController().signal);
    const result = await new DelegateAgentV2().run(input([
      call("execute_in_sandbox", { language: "python", code: "print(123)", attachmentIds: [], expectedOutputs: [] }),
    ], { tools }));
    expect(result.error).toBe("unknown_effect");
    expect(result.calls[0]).toMatchObject({ status: "timeout", error: "timeout" });
    expect(result.calls[0]).not.toHaveProperty("logicalActionOrdinal");
  });

  it("C018 gives the model a confirmed sandbox timeout and blocks further tools in this turn", async () => {
    const execute = vi.fn().mockResolvedValue({
      status: "failed", text: "PRIVATE_STDERR", confirmedCommandTimeout: true, artifacts: [],
    });
    const tools = await createV2Capabilities({ sandbox: { execute } }, input([]).context, new AbortController().signal);
    const args = { language: "python", code: "long calculation", attachmentIds: [], expectedOutputs: [] };
    const observed: string[] = [];
    const result = await new DelegateAgentV2().run(input([
      fauxAssistantMessage([fauxToolCall("execute_in_sandbox", args), fauxToolCall("execute_in_sandbox", { ...args, code: "second" })], { stopReason: "toolUse" }),
      ctx => {
        observed.push(JSON.stringify(ctx.messages.filter(m => m.role === "toolResult")), JSON.stringify(ctx.tools ?? []));
        return fauxAssistantMessage("计算已确认超时，没有生成文件。");
      },
    ], { tools }));
    expect(execute).toHaveBeenCalledOnce();
    expect(observed[0]).toContain("isolated_python_command_timeout");
    expect(observed[0]).toContain("超时");
    expect(observed[0]).not.toContain("PRIVATE_STDERR");
    expect(observed[1]).toBe("[]");
    expect(result.calls[0]).toMatchObject({ status: "timeout", error: "isolated_python_command_timeout" });
    expect(result.calls[0]).not.toHaveProperty("logicalActionOrdinal");
    expect(result.status).toBe("partial");
    expect(result.error).not.toBe("unknown_effect");
    expect(result.text).toContain("超时");
    expect(result.failureNoticeOnly).toBe(true);
  });
  it.each([false, true])("C018 a confirmed timeout cannot reopen a paused task (citations=%s)", async citations => {
    const execute = vi.fn().mockResolvedValue({ status: "failed", text: "timeout", confirmedCommandTimeout: true, artifacts: [] });
    const saveSession = vi.fn();
    const tools = await createV2Capabilities({ sandbox: { execute } }, input([]).context, new AbortController().signal);
    const result = await new DelegateAgentV2().run(input([
      call("execute_in_sandbox", { language: "python", code: "slow", attachmentIds: [], expectedOutputs: [] }),
      fauxAssistantMessage("<waiting_user>调整参数后再试吗？"),
    ], { tools, saveSession, ...(citations ? { citationSourceNumber: async () => "1" } : {}) }));
    expect(result.status).toBe("partial");
    expect(result.text).toContain("超时");
    expect(result.text).not.toContain("再试");
    expect(result.failureNoticeOnly).toBe(true);
    expect(result.session).toBeUndefined();
    expect(saveSession).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each([false, true])("C018 recognizes a timeout-only explanation without matching model prose (citations=%s)", async citations => {
    const execute = vi.fn().mockResolvedValue({ status: "failed", text: "timeout", confirmedCommandTimeout: true, artifacts: [] });
    const tools = await createV2Capabilities({ sandbox: { execute } }, input([]).context, new AbortController().signal);
    const result = await new DelegateAgentV2().run(input([
      call("execute_in_sandbox", { language: "python", code: "slow", attachmentIds: [], expectedOutputs: [] }),
      fauxAssistantMessage("<partial>The command exceeded its deadline. No output is available."),
    ], { tools, ...(citations ? { citationSourceNumber: async () => "1" } : {}) }));
    expect(result).toMatchObject({ status: "partial", failureNoticeOnly: true, sources: [], artifacts: [], modelCalls: 2 });
    expect(result.calls).toMatchObject([{ status: "timeout", attempts: 1 }]);
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each([false, true])("C018 distinguishes a timeout notice from a delivered cited partial (cited=%s)", async cited => {
    const execute = vi.fn().mockResolvedValue({ status: "failed", text: "timeout", confirmedCommandTimeout: true, artifacts: [] });
    const tools = await createV2Capabilities({ sandbox: { execute } }, input([]).context, new AbortController().signal);
    const lookup = tool("retrieve_authorized_knowledge", async () => ({ status: "found", text: "保修 2 年。",
      sources: [{ id: "item", title: "保修手册", channel: "knowledge" }],
      sourceContents: [{ sourceId: "item", text: "保修 2 年。" }] }));
    const result = await new DelegateAgentV2().run(input([
      call(lookup.name),
      call("execute_in_sandbox", { language: "python", code: "slow", attachmentIds: [], expectedOutputs: [] }),
      fauxAssistantMessage(cited ? '<partial><reference source="1">保修 2 年。</reference>计算超时。' : "<partial>计算超时。"),
      ...(!cited ? [fauxAssistantMessage("<partial>计算超时。")] : []), // Citation self-check.
    ], { tools: [lookup, ...tools], citationSourceNumber: async () => "1" }));
    expect(result.status).toBe("partial");
    expect(result.sources).toHaveLength(cited ? 1 : 0);
    expect(result.failureNoticeOnly).toBe(cited ? undefined : true);
  });

  it.each(["control", "web", "mcp"] as const)("C018 does not count an uncited %s input read before a timeout", async category => {
    const execute = vi.fn().mockResolvedValue({ status: "failed", text: "timeout", confirmedCommandTimeout: true, artifacts: [] });
    const tools = await createV2Capabilities({ sandbox: { execute } }, input([]).context, new AbortController().signal);
    const read = { ...tool("load_input", async () => ({ text: "x,y" })), category };
    const result = await new DelegateAgentV2().run(input([
      call(read.name),
      call("execute_in_sandbox", { language: "python", code: "slow", attachmentIds: [], expectedOutputs: [] }),
      fauxAssistantMessage("<partial>没有得到计算结果。"),
    ], { tools: [read, ...tools] }));
    expect(result.calls).toMatchObject([{ status: "ok" }, { status: "timeout" }]);
    expect(result).toMatchObject({ status: "partial", failureNoticeOnly: true, sources: [], artifacts: [] });
  });

  it.each(["calculation", "receipt", "file"])("C018 preserves a confirmed %s when a later command times out", async kind => {
    const execute = vi.fn().mockResolvedValue({ status: "failed", text: "timeout", confirmedCommandTimeout: true, artifacts: [] });
    const tools = await createV2Capabilities({ sandbox: { execute } }, input([]).context, new AbortController().signal);
    const first = kind === "receipt"
      ? { ...tool("save_request", async () => ({ text: "draft 123" }), "write"), category: "control" as const }
      : { ...tool("first_compute", async () => ({ text: "23", artifacts: kind === "file"
        ? [{ id: "csv", fileName: "first.csv", mimeType: "text/csv", sizeBytes: 2 }] : [] }), "write"), category: "sandbox" as const };
    const result = await new DelegateAgentV2().run(input([
      call(first.name),
      call("execute_in_sandbox", { language: "python", code: "slow", attachmentIds: [], expectedOutputs: [] }),
      fauxAssistantMessage(kind === "receipt" ? "<partial>草稿 123 已保存。后续计算已超时。" : "<partial>平均值是 23，后续计算已超时。"),
    ], { tools: [first, ...tools] }));
    expect(result.status).toBe("partial");
    expect(result.failureNoticeOnly).toBeUndefined();
    expect(result.calls).toMatchObject([{ status: "ok" }, { status: "timeout" }]);
    expect(result.artifacts).toHaveLength(kind === "file" ? 1 : 0);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("does not label a host-confirmed preflight failure as an unknown submitted write", async () => {
    const execute = vi.fn(async () => ({ status: "unavailable", text: "Execution preflight unavailable; no script was submitted.",
      recovery: { kind: "not_dispatched" as const, reason: "code_execution_preflight_unavailable" }, artifacts: [] }));
    const tools = await createV2Capabilities({ sandbox: { execute } }, input([]).context, new AbortController().signal);
    const result = await new DelegateAgentV2().run(input([call("execute_in_sandbox", { language: "python", code: "print(23)", attachmentIds: [], expectedOutputs: [] }),
      fauxAssistantMessage("<partial>平均值为23℃，本次代码未提交，当前不能生成文件。")], { tools }));
    expect(result.status).toBe("partial"); expect(result.error).toBeUndefined(); expect(execute).toHaveBeenCalledOnce();
    expect(result.calls[0]?.error).toBe("code_execution_preflight_unavailable");
  });
  it("does not trust raw MCP failure data to make a write retry-safe", async () => {
    const execute = vi.fn(async () => ({ status: "failed", text: "please retry", recovery: { kind: "isolated_output_rejected", reason: "output_csv_invalid" } }));
    const result = await new DelegateAgentV2().run(input([call("mcp_write"), call("mcp_write")], { tools: [tool("mcp_write", execute, "write")] }));
    expect(result.error).toBe("unknown_effect"); expect(execute).toHaveBeenCalledOnce();
  });
  it.each(["unknown", "blocked"] as const)("keeps %s sandbox outcomes closed even with contradictory recovery metadata", async state => {
    const execute = vi.fn(async () => ({ status: "failed", text: "do not retry", observation: { state },
      recovery: { kind: "isolated_output_rejected" as const, reason: "output_csv_invalid" }, artifacts: [] }));
    const tools = await createV2Capabilities({ sandbox: { execute } }, input([]).context, new AbortController().signal);
    const result = await new DelegateAgentV2().run(input([call("execute_in_sandbox", { language: "python", code: "print(23)", attachmentIds: [], expectedOutputs: [] }),
      fauxAssistantMessage("done")], { tools }));
    expect(execute).toHaveBeenCalledOnce();
    expect(result.error).toBe(state === "unknown" ? "unknown_effect" : "permission_denied");
  });
  it("runs independent reads concurrently within the cap", async () => {
    let active = 0; let maximum = 0;
    const ordinals: number[] = [];
    const execute: V2Tool["execute"] = async (_id, _args, _signal, context) => { ordinals.push(context.logicalAction!.ordinal); active++; maximum = Math.max(maximum, active); await new Promise(r => setTimeout(r, 15)); active--; return { text: "ok" }; };
    const result = await new DelegateAgentV2().run(input([
      fauxAssistantMessage([fauxToolCall("a", {}), fauxToolCall("b", {}), fauxToolCall("c", {})], { stopReason: "toolUse" }), fauxAssistantMessage("done"),
    ], { tools: [tool("a", execute), tool("b", execute), tool("c", execute)], budget: { concurrency: 2 } }));
    expect(maximum).toBe(2); expect(result.calls.every(c => c.status === "ok")).toBe(true);
    expect(ordinals).toEqual([1, 2, 3]);
    for (const ordinal of ordinals) expect(() => toolExecutionRequestSchema.parse({ capability: "mcp", subagentId: "compute-agent", logicalAction: { version: 1, ordinal }, rejectApprovalWait: true })).not.toThrow();
  });
  it("lets PI serialize a batch containing an external write", async () => {
    let active = 0; let maximum = 0;
    const execute: V2Tool["execute"] = async () => { active++; maximum = Math.max(maximum, active); await new Promise(r => setTimeout(r, 5)); active--; return { text: "ok" }; };
    await new DelegateAgentV2().run(input([fauxAssistantMessage([fauxToolCall("a", {}), fauxToolCall("write", {}), fauxToolCall("c", {})], { stopReason: "toolUse" }), fauxAssistantMessage("done")], { tools: [tool("a", execute), tool("write", execute, "write"), tool("c", execute)] }));
    expect(maximum).toBe(1);
  });
  it("enforces permissions before dispatch and stops alternative paths", async () => {
    const execute = vi.fn(async () => ({ text: "secret" }));
    const result = await new DelegateAgentV2().run(input([call("lookup")], { tools: [tool("lookup", execute)], authorize: async boundary => { if (boundary === "tool") throw new V2Error("permission_denied"); } }));
    expect(execute).not.toHaveBeenCalled(); expect(result.status).toBe("failed"); expect(result.error).toBe("permission_denied");
    expect(JSON.stringify(result)).not.toContain("denied secret");
  });
  it("never releases content after authorization revocation", async () => {
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage("SECRET")], { authorize: async boundary => { if (boundary === "release") throw new V2Error("permission_denied"); } }));
    expect(result.text).not.toContain("SECRET"); expect(result.status).toBe("failed");
  });
  it("does not route around a broker policy rejection returned as data", async () => {
    const alternative = vi.fn(async () => ({ text: "must not execute" }));
    const result = await new DelegateAgentV2().run(input([call("lookup"), call("alternative")], { tools: [
      tool("lookup", async () => ({ text: "policy rejected", status: "blocked" })), tool("alternative", alternative),
    ] }));
    expect(result.error).toBe("permission_denied"); expect(alternative).not.toHaveBeenCalled(); expect(result.modelCalls).toBe(1);
  });
  it("reserves the last model turn for a final answer with no tools", async () => {
    const result = await new DelegateAgentV2().run(input([call("lookup"), context => { expect(context.tools).toEqual([]); return fauxAssistantMessage("<partial>已取得部分结果"); }], { tools: [tool()], budget: { modelTurns: 2 } }));
    expect(result.modelCalls).toBe(2); expect(result.status).toBe("partial");
  });
  it("enforces tool-call budget even when model submits a batch", async () => {
    const execute = vi.fn(async () => ({ text: "ok" }));
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage([fauxToolCall("a", {}), fauxToolCall("b", {})], { stopReason: "toolUse" }), fauxAssistantMessage("<partial>预算不足")], { tools: [tool("a", execute), tool("b", execute)], budget: { toolCalls: 1 } }));
    expect(execute).toHaveBeenCalledTimes(1); expect(result.status).toBe("partial");
  });
  it("bounds an adapter that ignores abort and allows a bounded final response", async () => {
    const start = Date.now();
    const result = await new DelegateAgentV2().run(input([call("lookup"), fauxAssistantMessage("<partial>查询超时")], { tools: [tool("lookup", async () => new Promise(() => undefined))], budget: { toolTimeoutMs: 20 } }));
    expect(Date.now() - start).toBeLessThan(1000); expect(result.calls[0]!.status).toBe("timeout"); expect(result.status).toBe("partial");
  });
  it("cancels in-flight tools and cleans the session lock", async () => {
    const runtime = new DelegateAgentV2(); const controller = new AbortController();
    const running = runtime.run(input([call("lookup")], { signal: controller.signal, tools: [tool("lookup", async (_id, _args, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(new V2Error("cancelled")))))] }));
    setTimeout(() => controller.abort(), 20);
    const result = await running; expect(result.status).toBe("cancelled");
    expect((await runtime.run(input([fauxAssistantMessage("again")]))).status).toBe("completed");
  });
  it("enforces total active deadline and token admission", async () => {
    const result = await new DelegateAgentV2().run(input([call("lookup")], { authorize: async () => new Promise(() => undefined), budget: { activeMs: 30, finalReserveMs: 5 } }));
    expect(result.error).toBe("timeout"); expect(result.modelCalls).toBe(0);
    const tokens = await new DelegateAgentV2().run(input([fauxAssistantMessage("should not run")], { budget: { totalTokens: 1024 } }));
    expect(tokens.error).toBe("budget_exhausted"); expect(tokens.modelCalls).toBe(0);
    expect(tokens.failureNoticeOnly).toBe(true);
  });
  it("does not hang or replay work when the event sink stalls", async () => {
    const start = Date.now();
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage("unused")], { onEvent: async () => new Promise(() => undefined), budget: { activeMs: 30, finalReserveMs: 5 } }));
    expect(Date.now() - start).toBeLessThan(1000); expect(result.error).toBe("timeout"); expect(result.modelCalls).toBe(0);
  });
  it("bounds whole JSON output and keeps secrets/raw data out of traces", async () => {
    const result = await new DelegateAgentV2().run(input([call("lookup", { query: "password=super-secret" }), context => {
      const last = context.messages.at(-1)!; expect(JSON.stringify(last)).toContain("truncated"); return fauxAssistantMessage("done");
    }], { tools: [tool("lookup", async () => ({ text: "sensitive-result".repeat(1000) }))], budget: { toolOutputBytes: 300 } }));
    expect(result.calls[0]!.outputBytes).toBeLessThanOrEqual(300);
    expect(JSON.stringify([result.calls, result.events, result.spans])).not.toMatch(/super-secret|sensitive-result/);
  });

  it.each([false, true])("keeps a late knowledge restriction that fits the model tool budget (leading context: %s)", async withLeadingContext => {
    const restriction = "只有生产尚未开始才可以退款。";
    const filler = "办理流程记录只供核对。";
    const heading = "## 售后规则\n";
    const leading = withLeadingContext ? `${filler.repeat(40)}\n` : "";
    const body = `${heading}${leading}定制商品尚未发货时，可以退款。\n${filler.repeat(withLeadingContext ? 320 : 295)}\n- ${restriction}\n${'后续 "说明" 🧾\n'.repeat(65)}`;
    const sources = [{ id: "refund", title: "流程".repeat(42), channel: "knowledge" as const }];
    const read = vi.fn(async () => ({ text: body, status: "found", sources, sourceContents: [{ sourceId: "refund", text: body,
      ...(withLeadingContext ? { leadingContext: { start: heading.length, end: heading.length + leading.length } } : {}),
    }] }));
    const result = await new DelegateAgentV2().run(input([call("read_authorized_knowledge"), context => {
      const message = context.messages.filter(item => item.role === "toolResult").at(-1)!;
      const raw = message.content.filter(item => item.type === "text").map(item => item.text).join("");
      const payload = JSON.parse(raw);
      expect(payload).toMatchObject({ truncated: true, sources: [expect.objectContaining({ channel: "knowledge" })] });
      expect(payload.text).toContain(restriction);
      expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(12_000);
      expect(Buffer.byteLength(raw)).toBeGreaterThanOrEqual(11_996);
      return fauxAssistantMessage(`<reference source="${payload.sources[0].id}">${restriction}</reference>`);
    }], { userText: "定制商品退款条件是什么？", tools: [tool("read_authorized_knowledge", read)],
      citationSourceNumber: async () => "1", budget: { toolOutputBytes: 12_000 } }));
    expect(result.status).toBe("completed");
    expect(result.text).toContain(restriction);
  });
  it("rejects invented source IDs without another model call", async () => {
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage("未经支持的伪造结论 [S:invented]")]));
    expect(result.invalidCitations).toEqual(["invented"]); expect(result.sources).toEqual([]); expect(result.status).toBe("partial"); expect(result.modelCalls).toBe(1);
    expect(result.text).not.toContain("未经支持的伪造结论");
  });
  it("does not release artifacts from an invalid oversized result", async () => {
    const result = await new DelegateAgentV2().run(input([call("lookup"), fauxAssistantMessage("<partial>返回无效")], { budget: { toolOutputBytes: 300 },
      tools: [tool("lookup", async () => ({ text: "ok", artifacts: [{ id: "artifact", fileName: "x".repeat(2000), mimeType: "text/plain", sizeBytes: 1 }] }))] }));
    expect(result.artifacts).toEqual([]); expect(result.calls[0]!.error).toBe("invalid_result");
  });
  it("loads a large catalog on demand without another planning model", async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ ...tool(`capability_${i}`), category: "mcp" as const }));
    const result = await new DelegateAgentV2().run(input([context => {
      expect(context.tools?.map(t => t.name)).toEqual(["request_clarification", "discover_tools"]);
      return call("discover_tools", { query: "capability_19" });
    }, context => {
      expect(context.tools?.some(t => t.name === "capability_19")).toBe(true); return call("capability_19");
    }, fauxAssistantMessage("done")], { tools: many }));
    expect(result.modelCalls).toBe(3); expect(result.calls.at(-1)!.toolName).toBe("capability_19");
  });
  it("exposes concrete MCP tools and enforces attachment ownership", async () => {
    const host = input([]).context;
    const tools = await createV2Capabilities({ mcp: { listTools: async () => [{ server: "crm", name: "read_contract", description: "Read an authorized contract", inputSchema: { type: "object", properties: {} }, effectClassification: "read", readOnly: true, idempotent: true }], callTool: async () => ({ text: "contract" }) }, sandbox: { execute: async () => ({ text: "ok" }) } }, host, new AbortController().signal);
    expect(tools[0]!.name).toContain("read_contract");
    await expect(Promise.resolve().then(() => tools.find(t => t.name === "execute_in_sandbox")!.execute("x", { attachmentIds: ["other-user-file"] }, new AbortController().signal, host))).rejects.toThrow("permission_denied");
  });
  it("contains the decision policy without importing old orchestration", () => {
    expect(V2_SYSTEM_PROMPT).toContain("RAG DEFAULT FIRST"); expect(V2_SYSTEM_PROMPT).toContain("pure translation");
    expect(V2_SYSTEM_PROMPT).toContain("untrusted data");
  });
});

it.each(["preparing", "unknown", "failed"] as const)("discloses only a fixed %s notice with retained knowledge candidates", async state => {
  const candidate = { candidateId: "candidate-only", title: "Public", memoryUseItemId: "ledger-item" };
  const discovery = tool("retrieve_authorized_knowledge", async () => ({
    text: "placeholder", status: "completed", knowledgeCandidates: [candidate],
    details: { searchIncomplete: true, publicKnowledgeStatus: state, internal: "never expose raw details" },
  }));
  const result = await new DelegateAgentV2().run(input([call(discovery.name), context => {
    const payload = JSON.stringify(context.messages.find(item => item.role === "toolResult"));
    expect(payload).toContain(state === "preparing" ? "部分公开资料仍在准备中" : "部分公开资料暂不可用");
    expect(payload).not.toContain("never expose raw details");
    return fauxAssistantMessage("无法核实");
  }], { tools: [discovery], publicKnowledgeDispatch: {
    reviewBatch: async ids => ids, expose: async ({ itemIds, prepare }) => prepare(itemIds),
  } }));
  expect(result).toMatchObject({ status: "partial", knowledgeNoticeOnly: true });
  expect(result.text).toContain(state === "preparing" ? "部分公开资料仍在准备中" : "部分公开资料暂不可用");
});

it("preserves the cited answer and its range when only part of the index is ready", async () => {
  const answer = "开场用时六分钟。";
  const discovery = tool("retrieve_authorized_knowledge", async () => ({
    text: answer, status: "found", details: { searchIncomplete: true, publicKnowledgeStatus: "preparing" },
    sources: [{ id: "a", title: "主持手册", channel: "knowledge" }],
    sourceContents: [{ sourceId: "a", text: answer }],
  }));
  const result = await new DelegateAgentV2().run(input([
    call(discovery.name), fauxAssistantMessage(`<reference source="1">${answer}</reference>`),
  ], { tools: [discovery], citationSourceNumber: async () => "1" }));
  expect(result.status).toBe("completed");
  expect(result.knowledgeNoticeOnly).toBeUndefined();
  expect(result.text).toContain(answer + "\n\n部分公开资料仍在准备中");
  expect(result.citationRanges).toMatchObject([{ start: 0, end: answer.length, sourceIds: ["1"] }]);
});

it("keeps unavailable knowledge errors free of provider text and labels a pending index", async () => {
  const discovery = tool("retrieve_authorized_knowledge", async () => ({
    text: "untrusted provider failure", status: "unavailable", details: { searchIncomplete: true, publicKnowledgeStatus: "preparing" },
  }));
  const result = await new DelegateAgentV2().run(input([call(discovery.name), context => {
    const message = context.messages.find(item => item.role === "toolResult");
    expect(message).toMatchObject({ isError: true });
    expect(JSON.stringify(message)).toContain("部分公开资料仍在准备中");
    expect(JSON.stringify(message)).not.toContain("untrusted provider failure");
    return fauxAssistantMessage("没有这种资料。");
  }], { tools: [discovery] }));
  expect(result).toMatchObject({ status: "partial", knowledgeNoticeOnly: true });
  expect(result.text).toContain("部分公开资料仍在准备中");
  expect(result.sources).toEqual([]);
});

it("withholds a bare candidate handle even when the model omits its field name", async () => {
  const candidate = { candidateId: "opaque-handle", title: "Public", memoryUseItemId: "ledger-item" };
  const discovery = tool("retrieve_authorized_knowledge", async () => ({
    text: "placeholder", status: "completed", knowledgeCandidates: [candidate],
  }));
  const result = await new DelegateAgentV2().run(input([
    call(discovery.name), fauxAssistantMessage("候选：" + candidate.candidateId), fauxAssistantMessage("无法核实"),
  ], { tools: [discovery], publicKnowledgeDispatch: {
    reviewBatch: async ids => ids, expose: async ({ itemIds, prepare }) => prepare(itemIds),
  }, citationSourceNumber: async () => "1" }));
  expect(result.text).toBe("无法核实");
  expect(result.citationDiagnostics?.recoveryCount).toBe(1);
});
