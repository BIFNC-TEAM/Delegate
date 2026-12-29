import { createAssistantMessageEventStream, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, Type } from "@earendil-works/pi-ai";
import { AgentContextAuthorizationError, AgentContextTemporaryError, AgentContextUnavailableError } from "@delegate/runtime";
import { describe, expect, it, vi } from "vitest";
import { CITATION_FAILURE_TEXT, DelegateAgentV2, V2Error, type V2RunInput, type V2Tool } from "../src/v2";

type Responses = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];
const call = (name = "lookup", args = {}) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const knowledgeItem = (id: string, text: string, title = id) => ({
  text, sources: [{ id, title, channel: "knowledge" as const }], sourceContents: [{ sourceId: id, text }],
});
const evidence = async () => knowledgeItem("memory-item", "SOURCE_BODY_FIXTURE", "资料");
const tool: V2Tool = { name: "lookup", label: "lookup", description: "Read fixture", category: "knowledge", effect: "read", parameters: Type.Object({}), execute: evidence };
const retainKnowledgeIds = async (ids: string[]) => ids;
const prepareExposure = (findEligible = retainKnowledgeIds, commit?: (eligibleIds: string[]) => void): NonNullable<V2RunInput["publicKnowledgeDispatch"]>["expose"] =>
  async ({ itemIds, prepare }) => {
    const eligible = await findEligible(itemIds);
    const decision = prepare(eligible);
    if (decision.accepted) commit?.(decision.selectedItemIds ?? eligible);
    return decision;
  };

function input(responses: Responses, extra: Partial<V2RunInput> = {}): V2RunInput {
  const faux = fauxProvider({ tokensPerSecond: 1000000 }); faux.setResponses(responses);
  const models = createModels(); models.setProvider(faux.provider);
  return { requestId: "r003-run", sessionId: "r003-session", scope: "tenant-user-episode", userText: "问题", timezone: "Asia/Shanghai",
    currentTime: "2026-11-23T00:00:00Z", model: { model: faux.getModel(), streamFn: models.streamSimple.bind(models), provider: "faux", modelId: "faux" },
    tools: [tool], context: { traceId: "trace", runId: "r003-run", sessionId: "r003-session", timezone: "Asia/Shanghai", attachments: [], idempotencyKey: "r003-run" },
    authorize: async () => undefined, citationSourceNumber: async () => "1", ...extra };
}
const answer = '<reference source="1">**结论😀**</reference>';

describe("cited duration consistency", () => {
  const original = "第二部结束后讨论 12 分钟";
  const duration = (time: string) => `| 环节 | 说明 |\n| --- | --- |\n| 映后 | <reference source="1">第二部结束后讨论 ${time} 分钟，所有环节均计入总时长</reference> |`;
  const bad = duration("12 120");
  const lookup = () => vi.fn(async () => knowledgeItem("guide", original));
  const dispatch = { reviewBatch: retainKnowledgeIds, expose: prepareExposure() };

  it("shares the existing citation repair, revalidates the answer and never calls an extra tool", async () => {
    const execute = lookup();
    const result = await new DelegateAgentV2().run(input([call(), fauxAssistantMessage(bad), context => {
      expect(context.tools ?? []).toHaveLength(0);
      const feedback = JSON.stringify(context.messages.at(-1));
      expect(feedback).toContain("ambiguous_duration");
      expect(feedback).not.toContain(original);
      return fauxAssistantMessage(duration("12"));
    }], { tools: [{ ...tool, execute }], publicKnowledgeDispatch: dispatch }));
    expect(execute).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ modelCalls: 3, toolCalls: 1, status: "completed", citationStatus: "valid",
      citationDiagnostics: { recoveryCount: 1, firstErrors: [{ code: "ambiguous_duration", offsetSpace: "body" }], finalErrors: [] } });
    expect(result.text).toContain(original);
    expect(result.text).not.toContain("12 120");
    expect(result.citationRanges?.map(r => result.text.slice(r.start, r.end))).toEqual([original + "，所有环节均计入总时长"]);
    expect(JSON.stringify(result.citationDiagnostics)).not.toContain(original);
  });

  it.each([bad, "第二部结束后讨论 12 120 分钟",
    '第二部结束后讨论 12 120 分钟。<reference source="1">所有环节均计入总时长。</reference>',
    '<reference source="8">讨论 12 分钟</reference>'])(
    "fails without billable output on a second invalid draft (%s)", async retry => {
      const result = await new DelegateAgentV2().run(input([call(), fauxAssistantMessage(bad), fauxAssistantMessage(retry),
        fauxAssistantMessage("must not run")], { tools: [{ ...tool, execute: lookup() }], publicKnowledgeDispatch: dispatch }));
      expect(result).toMatchObject({ modelCalls: 3, toolCalls: 1, text: CITATION_FAILURE_TEXT, failureNoticeOnly: true,
        citationStatus: "invalid", citationRanges: [], sources: [], citationDiagnostics: { recoveryCount: 1 } });
      expect(JSON.stringify(result.events)).not.toContain("12 120");
    });

  it("does not add a turn when the budget is exhausted", async () => {
    const result = await new DelegateAgentV2().run(input([call(), fauxAssistantMessage(bad)], {
      tools: [{ ...tool, execute: lookup() }], publicKnowledgeDispatch: dispatch, budget: { modelTurns: 2 },
    }));
    expect(result).toMatchObject({ modelCalls: 2, text: CITATION_FAILURE_TEXT, failureNoticeOnly: true,
      citationDiagnostics: { recoveryCount: 0, recovery: "budget_exhausted" } });
  });

  it("does not stack duration repair onto a previous citation self-check", async () => {
    const result = await new DelegateAgentV2().run(input([call(), fauxAssistantMessage("未标注出处"), fauxAssistantMessage(bad),
      fauxAssistantMessage(duration("12"))], { tools: [{ ...tool, execute: lookup() }], publicKnowledgeDispatch: dispatch }));
    expect(result).toMatchObject({ modelCalls: 3, toolCalls: 1, text: CITATION_FAILURE_TEXT, failureNoticeOnly: true,
      citationDiagnostics: { recoveryCount: 1, finalErrors: [{ code: "ambiguous_duration" }] } });
  });

  it("does not infer the only valid duration from a truncated passage", async () => {
    const body = original + "。\n" + "背景介绍。".repeat(200) + "\n合计为 12,120 分钟。";
    const result = await new DelegateAgentV2().run(input([call(), context => {
      const payload = JSON.stringify(context.messages.at(-1));
      expect(payload).toContain(original);
      expect(payload).not.toContain("12,120");
      return fauxAssistantMessage(bad);
    }], { tools: [{ ...tool, execute: async () => knowledgeItem("guide", body) }],
      publicKnowledgeDispatch: dispatch, budget: { toolOutputBytes: 600 } }));
    expect(result).toMatchObject({ modelCalls: 2, citationStatus: "valid", citationDiagnostics: { recoveryCount: 0 } });
  });

  it("does not use the wrong source in a multi-document turn", async () => {
    const execute = async () => knowledgeItem("grouped", "第二部结束后讨论 12,120 分钟");
    const second = { ...tool, name: "grouped", execute };
    const run = await new DelegateAgentV2().run(input([call(), call("grouped"), fauxAssistantMessage(bad)], {
      citationSourceNumber: async source => source.title === "grouped" ? "1" : "2",
      tools: [{ ...tool, execute: lookup() }, second], publicKnowledgeDispatch: dispatch,
    }));
    expect(run).toMatchObject({ modelCalls: 3, sourceBindings: { "1": "grouped", "2": "guide" },
      citationStatus: "valid", citationDiagnostics: { recoveryCount: 0 } });
  });
});

// Scripted provider decisions: mechanism evidence, not real-model/HTTP tests.
describe("inline Web citations", () => {
  it("instructs the model to cite the answer in place and state each conclusion once", async () => {
    const request = input([call(), fauxAssistantMessage(answer)]);
    const stream = vi.fn(request.model.streamFn);
    request.model.streamFn = stream;

    await new DelegateAgentV2().run(request);

    const systemPrompt = stream.mock.calls[1]?.[1].systemPrompt;
    expect(systemPrompt).toContain("直接在正文原位置用 reference 标签包住该句");
    expect(systemPrompt).toContain("同一条结论只写一次");
    expect(systemPrompt).toContain("先扣除例外组");
    expect(systemPrompt).toContain("组数乘每组数量再相加");
    expect(systemPrompt).toContain("并行步骤不要重复累加");
    expect(systemPrompt).toContain("标签内的文字就是用户看到的正文");
    expect(systemPrompt).toContain('<reference source="1">办理需要两天。</reference>');
    expect(systemPrompt).toContain('- **时长**：<reference source="1">两天</reference>');
  });

  const sentence = "每周记录体重趋势。";
  const after = '<reference source="1">保留之后的引用。</reference>';
  const tagged = `<reference source="1">${sentence}</reference>`;

  it.each([
    ["paragraph", `建议😀。\n${tagged}`, `建议😀。\n${sentence}`],
    ["list item", `- ${tagged}`, `- ${sentence}`],
    ["table cell", `| 做法 |\n| --- |\n| ${tagged} |`, `| 做法 |\n| --- |\n| ${sentence} |`],
  ])("delivers one cited copy in a %s and preserves a later citation", async (_container, draft, body) => {
    const result = await new DelegateAgentV2().run(input([call(), fauxAssistantMessage(`${draft}\n\n${after}`)]));
    expect(result).toMatchObject({
      status: "completed", citationStatus: "valid", modelCalls: 2,
      sourceBindings: { "1": "memory-item" },
    });
    expect(result.citationRanges?.map(({ start, end, sourceIds }) => ({
      text: result.text.slice(start, end), sourceIds,
    }))).toEqual([
      { text: sentence, sourceIds: ["1"] },
      { text: "保留之后的引用。", sourceIds: ["1"] },
    ]);
    expect(result.text).toBe(`${body}\n\n保留之后的引用。`);
  });

  it("preserves an adjacent blockquote and a cited paragraph with different punctuation under the current spec", async () => {
    const quote = "> 申请需在七天内\n> 保留订单号\n> 审核通过后原路退款";
    const paragraph = "申请需在七天内；保留订单号；审核通过后原路退款。";
    const result = await new DelegateAgentV2().run(input([
      call(), fauxAssistantMessage(`${quote}\n\n<reference source="1">${paragraph}</reference>`),
    ]));
    expect(result).toMatchObject({
      status: "completed", citationStatus: "valid", text: `${quote}\n\n${paragraph}`,
      citationRanges: [{ start: quote.length + 2, end: quote.length + 2 + paragraph.length, sourceIds: ["1"] }],
    });
  });
});

describe("public FAQ navigation", () => {
  const messages = { browse: "请查看常见问题。", empty: "该代表暂未发布常见问题，你可以直接问我具体问题。", unanswered: "本次没能回答你的具体问题。" };

  it.each([true, false])("completes a browse-only request from the trusted FAQ result (%s)", async available => {
    const hasPublishedEntries = vi.fn(async () => available);
    const request = input([call("show_faq_link", { intent: "browse_only" })], {
      userText: "打开 FAQ", tools: [], faqNavigation: { hasPublishedEntries, ...messages },
    });

    const result = await new DelegateAgentV2().run(request);

    expect(hasPublishedEntries).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: "completed", text: available ? messages.browse : messages.empty, modelCalls: 1, toolCalls: 1 });
    expect(result.publicFaqLink).toBe(available ? "browse_only" : undefined);
  });

  it.each([
    ["length", "", true],
    ["length", "   ", true],
    ["stop", "<partial></partial>", true],
    ["length", "<answer>  </answer>", true],
    ["stop", "\n<answer> </answer>", true],
    ["length", "\n<answer> </answer>", true],
    ["stop", "  <partial></partial>", true],
    ["length", "  <partial></partial>", true],
    ["length", "", false],
    ["stop", "", false],
  ] as const)("handles final %s with body %j and FAQ availability %s", async (stopReason, body, available) => {
    const result = await new DelegateAgentV2().run(input([
      call("show_faq_link", { intent: "also_answer" }), call(),
      fauxAssistantMessage(body || [], { stopReason }),
    ], {
      budget: { modelTurns: 3 },
      faqNavigation: { hasPublishedEntries: async () => available, ...messages },
    }));

    expect(result).toMatchObject({
      status: "partial", text: available ? messages.unanswered : `${messages.unanswered}\n\n${messages.empty}`,
      citationRanges: [], modelCalls: 3, toolCalls: 2,
    });
    expect(Boolean(result.publicFaqLink)).toBe(available);
  });

  it("keeps an indented protocol example as visible Markdown code", async () => {
    const code = "    <answer> </answer>";
    const result = await new DelegateAgentV2().run(input([
      call("show_faq_link", { intent: "also_answer" }), fauxAssistantMessage(code),
    ], { faqNavigation: { hasPublishedEntries: async () => true, ...messages } }));
    expect(result.text).toBe(code);
  });

  it.each([
    ["length", ""],
    ["stop", "\n<answer> </answer>"],
    ["length", "\n<answer> </answer>"],
    ["stop", "  <partial></partial>"],
    ["length", "  <partial></partial>"],
  ] as const)("preserves the FAQ notice in short-answer mode for %s and %j", async (stopReason, body) => {
    const request = input([
      call("show_faq_link", { intent: "also_answer" }), call(), fauxAssistantMessage(body || [], { stopReason }),
    ], { faqNavigation: { hasPublishedEntries: async () => true, ...messages } });
    const stream = vi.fn(request.model.streamFn);
    request.model.streamFn = (model, context, options) => {
      if (stream.mock.calls.length === 1) request.model.model.maxTokens = 180;
      return stream(model, context, options);
    };
    const result = await new DelegateAgentV2().run(request);
    expect(stream.mock.calls[2]?.[2]?.maxTokens).toBe(180);
    expect(result).toMatchObject({ status: "partial", publicFaqLink: "also_answer", text: messages.unanswered });
    expect(result.error).toBeUndefined();
  });

  it("keeps the existing answer-only retry before falling back to a mixed FAQ notice", async () => {
    const result = await new DelegateAgentV2().run(input([
      call("show_faq_link", { intent: "also_answer" }), call(),
      fauxAssistantMessage([], { stopReason: "length" }), fauxAssistantMessage(answer),
    ], {
      budget: { modelTurns: 4 },
      faqNavigation: { hasPublishedEntries: async () => true, ...messages },
    }));
    expect(result).toMatchObject({ modelCalls: 4, toolCalls: 2, text: "**结论😀**", citationStatus: "valid" });
    expect(result.publicFaqLink).toBeTruthy();
  });

  it.each(["cited answer", "empty stop", "provider error"])("handles a mixed request with %s", async scenario => {
    const request = input([
      call("show_faq_link", { intent: "also_answer" }),
      call(),
      scenario === "cited answer" ? fauxAssistantMessage(answer)
        : fauxAssistantMessage([], { stopReason: scenario === "empty stop" ? "stop" : "error" }),
    ], {
      userText: "退款多久到账？顺便给我 FAQ 链接",
      budget: { modelTurns: 3 },
      faqNavigation: { hasPublishedEntries: async () => true, ...messages },
    });

    const result = await new DelegateAgentV2().run(request);

    expect(result).toMatchObject({ modelCalls: 3, toolCalls: 2 });
    if (scenario === "cited answer") {
      expect(result).toMatchObject({ status: "partial", citationStatus: "valid", publicFaqLink: "also_answer", text: "**结论😀**" });
    } else if (scenario === "empty stop") {
      expect(result).toMatchObject({ status: "partial", publicFaqLink: "also_answer", text: messages.unanswered, citationRanges: [] });
    } else {
      expect(result.status).toBe("failed");
      expect(result.publicFaqLink).toBeUndefined();
    }
  });

  it.each([true, false])("leaves FAQ navigation to the app while answering the factual question (%s)", async available => {
    const request = input([
      call("show_faq_link", { intent: "also_answer" }), call(), fauxAssistantMessage(answer),
    ], { faqNavigation: { hasPublishedEntries: async () => available, ...messages } });
    const stream = vi.fn(request.model.streamFn);
    request.model.streamFn = stream;

    const result = await new DelegateAgentV2().run(request);

    const nextTurn = stream.mock.calls[1]?.[1];
    const navigation = nextTurn?.messages.find(message => message.role === "toolResult" && message.toolName === "show_faq_link");
    expect(JSON.stringify(navigation?.content)).toContain("Answer only the factual question");
    expect(result).toMatchObject({ status: "completed", citationStatus: "valid", modelCalls: 3 });
    expect(result.text).toBe(available ? "**结论😀**" : `**结论😀**\n\n${messages.empty}`);
    expect(result.publicFaqLink).toBe(available ? "also_answer" : undefined);
  });
});

describe("FAQ evidence at the Web model-turn limit", () => {
  const faq = "办理时间：周一到周五。费用：免费。所需材料：订单号。";

  it.each(["empty truncation", "cited answer"])("characterizes the last allowed turn with %s", async finalOutput => {
    const searchFaq: V2Tool = {
      ...tool, name: "search_faq", parameters: Type.Object({ query: Type.String() }),
      execute: async () => ({ text: "Candidate: faq/index.md" }),
    };
    const readFaq: V2Tool = {
      ...tool, name: "read_faq", parameters: Type.Object({ query: Type.String() }),
      execute: async (_id, { query }) => query === "概览" || query === "办理时间"
        ? knowledgeItem("published-faq", faq, "常见问题")
        : { status: "not_found", text: "No further matches." },
    };

    let finalInput = "";
    let finalTools: string[] | undefined;
    const result = await new DelegateAgentV2().run(input([
      call("search_faq", { query: "常见问题" }),
      call("search_faq", { query: "办事指南" }),
      ...["概览", "办理时间", "例外", "补充", "限制"].map(query => call("read_faq", { query })),
      context => {
        finalInput = JSON.stringify(context.messages.filter(message => message.role === "toolResult"));
        finalTools = context.tools?.map(entry => entry.name);
        return finalOutput === "cited answer"
          ? fauxAssistantMessage(`<reference source="1">${faq}</reference>`)
          : fauxAssistantMessage([], { stopReason: "length" });
      },
    ], {
      userText: "有哪些常见问题？", tools: [searchFaq, readFaq],
      budget: { modelTurns: 8, toolCalls: 10 },
    }));

    expect(finalInput).toContain(faq);
    expect(finalTools).toEqual([]);
    expect(result).toMatchObject({ modelCalls: 8, toolCalls: 7 });
    if (finalOutput === "cited answer") {
      expect(result).toMatchObject({
        status: "partial", text: faq, citationStatus: "valid",
        sourceBindings: { "1": "published-faq" },
        citationRanges: [{ start: 0, end: faq.length, sourceIds: ["1"] }],
      });
    } else {
      expect(result).toMatchObject({
        status: "failed", error: "model_failed", citationStatus: "not_cited", citationRanges: [],
      });
    }
  });
});

describe("reference recovery within the native PI loop", () => {
  it.each(["web", "private"])("checks citation presence on the only short response for %s", async channel => {
    const referenceProtocol = channel === "web";
    const citedText = referenceProtocol ? '<reference source="1">Cited statement</reference>' : "Cited statement [S:SOURCE_ID]";
    for (const withCitation of [false, true]) {
      let sourceId = "";
      const request = input([call(), context => {
        const result = context.messages.find(message => message.role === "toolResult");
        if (result?.content[0]?.type !== "text") throw new Error("Expected the first lookup result");
        sourceId = JSON.parse(result.content[0].text).sources[0].id;
        return fauxAssistantMessage(withCitation ? citedText.replace("SOURCE_ID", sourceId) : "Unsupported statement");
      }]);
      if (!referenceProtocol) delete request.citationSourceNumber;
      const stream = vi.fn(request.model.streamFn);
      request.model.streamFn = (model, context, options) => {
        // Only the final response is constrained to the short-answer range.
        request.model.model.maxTokens = 180;
        return stream(model, context, options);
      };
      const result = await new DelegateAgentV2().run(request);
      expect(stream).toHaveBeenCalledTimes(2);
      expect(stream.mock.calls[1]?.[1].tools).toEqual([]);
      expect(stream.mock.calls[1]?.[2]?.maxTokens).toBe(180);
      if (withCitation) {
        expect(result.text).toContain("Cited statement");
        expect(result.sources.map(source => source.id)).toEqual([sourceId]);
      } else {
        expect(result.text).toBe(CITATION_FAILURE_TEXT);
        expect(result.sources).toEqual([]);
      }
    }
  });

  it.each([
    { publicKnowledgeDispatch: { reviewBatch: retainKnowledgeIds } },
    { publicKnowledgeDispatch: { expose: retainKnowledgeIds } },
    { reviewPublicKnowledgeBatch: retainKnowledgeIds },
    { exposePublicKnowledge: retainKnowledgeIds },
  ])("rejects incomplete knowledge-dispatch configuration before tools or models start (%j)", async configuration => {
    const execute = vi.fn(evidence);
    const request = { ...input([call()], { tools: [{ ...tool, execute }] }), ...configuration } as unknown as V2RunInput;
    const stream = vi.fn(request.model.streamFn);
    request.model.streamFn = stream;
    await expect(new DelegateAgentV2().run(request)).rejects.toMatchObject({
      code: "agent_context_unavailable", cause: { message: "invalid_public_knowledge_dispatch" },
    });
    expect(stream).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps a successful search with no matches separate from a temporary transaction failure", async () => {
    const exposePublicKnowledge = vi.fn(async (itemIds: string[]) => itemIds);
    const result = await new DelegateAgentV2().run(input([call(), context => {
      const message = context.messages.find(item => item.role === "toolResult")!;
      expect(message.content[0]).toMatchObject({ type: "text", text: expect.stringContaining('"status":"not_found"') });
      return fauxAssistantMessage("<partial>没有查到支持此问题的资料。");
    }], {
      publicKnowledgeDispatch: { reviewBatch: retainKnowledgeIds, expose: prepareExposure(exposePublicKnowledge) },
      tools: [{ ...tool, execute: async () => ({ status: "not_found", text: "No matches." }) }],
    }));
    expect(exposePublicKnowledge).not.toHaveBeenCalled();
    expect(result.publicKnowledgeIncomplete).toBeUndefined();
    expect(result.calls[0]).toMatchObject({ status: "ok", attempts: 1 });
    expect(result.sources).toEqual([]);
  });

  it("preserves a parallel successful retrieval after one source transaction exhausts its retries", async () => {
    const executeFailed = vi.fn(async () => { throw new AgentContextTemporaryError(); });
    const executeSuccessful = vi.fn(evidence);
    const exposePublicKnowledge = vi.fn(async (itemIds: string[]) => itemIds);
    const result = await new DelegateAgentV2().run(input([
      fauxAssistantMessage([fauxToolCall("failed_lookup", {}), fauxToolCall("lookup", {})], { stopReason: "toolUse" }),
      context => {
        const messages = context.messages.filter(m => m.role === "toolResult");
        expect(messages).toHaveLength(2);
        expect(JSON.parse(messages[0]!.content.filter(c => c.type === "text").map(c => c.text).join("")))
          .toMatchObject({ status: "unavailable", searchIncomplete: true, sources: [] });
        expect(exposePublicKnowledge).toHaveBeenCalledExactlyOnceWith(["memory-item"]);
        return fauxAssistantMessage(answer);
      },
    ], { publicKnowledgeDispatch: { reviewBatch: retainKnowledgeIds, expose: prepareExposure(exposePublicKnowledge) }, budget: { readRetries: 2 }, tools: [
      { ...tool, name: "failed_lookup", execute: executeFailed }, { ...tool, execute: executeSuccessful },
    ] }));
    expect(executeFailed).toHaveBeenCalledTimes(1);
    expect(executeSuccessful).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ publicKnowledgeIncomplete: true, status: "completed", citationStatus: "valid",
      sourceBindings: { "1": "memory-item" } });
    expect(result.calls.find(call => call.toolName === "failed_lookup")).toMatchObject({
      status: "error", error: "agent_context_temporarily_unavailable", attempts: 1, sourceIds: [],
    });
  });

  it.each(["missing bodies", "missing sources", "duplicate ids", "mismatched ids", "blank body"] as const)(
    "rejects a knowledge batch with %s before numbering, while another batch can support an answer",
    async defect => {
      const sources = ["menu", "guide"].map(id => ({ id, title: id, channel: "knowledge" as const }));
      const invalid = {
        status: "found", text: "UNPAIRED_BODY",
        sources: defect === "missing sources" ? [] : sources,
        ...(defect === "missing bodies" ? {} : { sourceContents: [
          { sourceId: "menu", text: "UNPAIRED_MENU" },
          { sourceId: defect === "duplicate ids" ? "menu" : defect === "mismatched ids" ? "other" : "guide",
            text: defect === "blank body" ? "  " : "UNPAIRED_GUIDE" },
        ] }),
      };
      const citationSourceNumber = vi.fn(async () => "1");
      const exposePublicKnowledge = vi.fn(async (ids: string[]) => ids);
      const result = await new DelegateAgentV2().run(input([
        fauxAssistantMessage([fauxToolCall("invalid_lookup", {}), fauxToolCall("lookup", {})], { stopReason: "toolUse" }),
        context => {
          const results = context.messages.filter(message => message.role === "toolResult");
          expect(results.map(result => result.isError)).toEqual([true, false]);
          const payload = JSON.stringify(results);
          expect(payload).toContain("unavailable");
          expect(payload).not.toContain("UNPAIRED");
          expect(payload).toContain("SOURCE_BODY_FIXTURE");
          return fauxAssistantMessage(answer);
        },
      ], { citationSourceNumber, publicKnowledgeDispatch: { reviewBatch: retainKnowledgeIds, expose: prepareExposure(exposePublicKnowledge) }, tools: [
        { ...tool, name: "invalid_lookup", execute: async () => invalid }, tool,
      ] }));
      expect(citationSourceNumber).toHaveBeenCalledTimes(1);
      expect(exposePublicKnowledge).toHaveBeenCalledExactlyOnceWith(["memory-item"]);
      expect(result).toMatchObject({ status: "completed", publicKnowledgeIncomplete: true,
        sourceBindings: { "1": "memory-item" }, citationStatus: "valid" });
      expect(result.calls.find(trace => trace.toolName === "invalid_lookup")).toMatchObject({
        status: "error", error: "invalid_knowledge_source_pairing", sourceIds: [],
      });
    },
  );

  it("removes a batch that fails model-dispatch revalidation and keeps both earlier and parallel evidence", async () => {
    const execute = (id: string) => vi.fn(async () => knowledgeItem(id, `${id}_BODY`));
    const early = execute("early");
    const failed = execute("failed");
    const later = execute("later");
    const sourceNumbers = new Map([["early", "1"], ["failed", "2"], ["later", "3"]]);
    const result = await new DelegateAgentV2().run(input([
      call("early"),
      fauxAssistantMessage([fauxToolCall("failed", {}), fauxToolCall("later", {})], { stopReason: "toolUse" }),
      context => {
        const tools = context.messages.filter(message => message.role === "toolResult");
        expect(tools.map(message => message.isError)).toEqual([false, true, false]);
        const payload = JSON.stringify(tools);
        expect(payload).toContain("early_BODY");
        expect(payload).toContain("later_BODY");
        expect(payload).not.toContain("failed_BODY");
        return fauxAssistantMessage('<reference source="1">Previous evidence</reference> and <reference source="3">Current evidence</reference>.');
      },
    ], {
      tools: [{ ...tool, name: "early", execute: early }, { ...tool, name: "failed", execute: failed }, { ...tool, name: "later", execute: later }],
      citationSourceNumber: async source => sourceNumbers.get(source.id)!,
      publicKnowledgeDispatch: {
        reviewBatch: async ids => {
          if (ids.includes("failed")) throw new AgentContextTemporaryError();
          return ids;
        },
        expose: prepareExposure(),
      },
    }));
    for (const executeLookup of [early, failed, later]) expect(executeLookup).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: "completed", publicKnowledgeIncomplete: true, citationStatus: "valid",
      sourceBindings: { "1": "early", "3": "later" } });
    expect(result.sourceBindings).not.toHaveProperty("2");
    expect(result.calls.find(trace => trace.toolName === "failed")).toMatchObject({
      status: "error", error: "agent_context_temporarily_unavailable", sourceIds: [],
    });
  });

  it.each([
    [new AgentContextTemporaryError(), "context_temporarily_unavailable"],
    [new AgentContextAuthorizationError(), "permission_denied"],
    [new AgentContextUnavailableError(), "context_unavailable"],
  ] as const)("still stops when the active proof fails after dropping a new batch (%s)", async (error, code) => {
    const authorize = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockImplementation(async boundary => { if (boundary === "model") throw error; });
    const answerModel = vi.fn(() => fauxAssistantMessage("This must not be produced"));
    const result = await new DelegateAgentV2().run(input([call(), answerModel], {
      authorize,
      publicKnowledgeDispatch: {
        reviewBatch: async () => { throw new AgentContextTemporaryError(); },
        expose: prepareExposure(),
      },
    }));
    expect(answerModel).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "failed", error: code, sources: [] });
  });

  it.each(["review", "exposure"] as const)("stops a dispatch with the generic server message when %s cannot complete", async stage => {
    const unavailable = async () => { throw new AgentContextUnavailableError({ cause: new Error("internal fixture") }); };
    const accept = async (ids: string[]) => ids;
    const nextModelTurn = vi.fn(() => fauxAssistantMessage("This request must not reach the model."));
    const result = await new DelegateAgentV2().run(input([call(), nextModelTurn], {
      publicKnowledgeDispatch: {
        reviewBatch: stage === "review" ? unavailable : accept,
        expose: prepareExposure(stage === "exposure" ? unavailable : accept),
      },
    }));
    expect(nextModelTurn).not.toHaveBeenCalled();
    expect(result).toMatchObject({ error: "context_unavailable", status: "failed",
      text: "服务器异常，请稍候重试", sources: [], citationRanges: [], modelCalls: 1 });
  });

  it.each([
    ["context_limit", false],
    ["context_limit", true],
    ["budget_exhausted", false],
    ["budget_exhausted", true],
  ] as const)("rechecks active evidence before shrinking an oversized candidate (%s, withdrawn: %s)", async (limit, withdrawn) => {
    let menuRetrieved = false;
    const authorization = vi.fn(async (boundary: string) => {
      if (boundary === "model" && menuRetrieved && withdrawn) throw new AgentContextAuthorizationError();
    });
    const reviewPublicKnowledgeBatch = vi.fn(async (ids: string[]) => ids);
    const exposePublicKnowledge = vi.fn(async (ids: string[]) => ids);
    const thirdModelTurn = vi.fn(() => fauxAssistantMessage('<reference source="2">Recovered answer</reference>'));
    const result = await new DelegateAgentV2().run(input([
      call(),
      call("menu"),
      thirdModelTurn,
    ], {
      tools: [tool, { ...tool, name: "menu", execute: async () => {
        menuRetrieved = true;
        return knowledgeItem("long-menu", "M".repeat(65_000));
      } }],
      budget: { toolOutputBytes: 72_000, ...(limit === "context_limit" ? { contextBytes: 32_000 } : { contextBytes: 120_000, totalTokens: 40_000 }) },
      citationSourceNumber: async source => source.id === "long-menu" ? "2" : "1",
      authorize: authorization,
      publicKnowledgeDispatch: { reviewBatch: reviewPublicKnowledgeBatch, expose: prepareExposure(exposePublicKnowledge) },
    }));
    expect(menuRetrieved, `expected lookup before ${result.error}, after ${result.modelCalls} model calls`).toBe(true);
    expect(authorization.mock.calls.filter(([boundary]) => boundary === "model")).toHaveLength(3);
    expect(reviewPublicKnowledgeBatch.mock.calls.filter(([ids]) => ids.includes("memory-item"))).toEqual([[["memory-item"]]]);
    expect(exposePublicKnowledge.mock.calls.filter(([ids]) => ids.includes("memory-item"))).toEqual([[["memory-item"]]]);
    if (withdrawn) {
      expect(exposePublicKnowledge).not.toHaveBeenCalledWith(["long-menu"]);
      expect(thirdModelTurn).not.toHaveBeenCalled();
      expect(result).toMatchObject({ modelCalls: 2, sources: [], citationRanges: [], status: "failed", error: "permission_denied" });
      expect(result.sourceBindings).not.toHaveProperty("2");
    } else {
      expect(thirdModelTurn).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ modelCalls: 3, status: "completed", text: "Recovered answer" });
      expect(result.sourceBindings).toHaveProperty("2", "long-menu");
    }
  });

  it("commits only the sources that fit after a wider authorized rewrite", async () => {
    const lookup = (id: string): V2Tool => ({ ...tool, name: id, execute: async () => knowledgeItem(id, "x") });
    async function run(contextBytes: number, failFirstReview: boolean) {
      const committed = vi.fn();
      const reviewBatch = vi.fn(async (ids: string[]) => {
        if (failFirstReview && ids.includes("first")) throw new AgentContextTemporaryError();
        return ids;
      });
      const requests: Array<{ bytes: number; messages: string }> = [];
      const request = input([
        fauxAssistantMessage([fauxToolCall("first", {}), fauxToolCall("second", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage('<reference source="2">Result</reference>'),
        fauxAssistantMessage("No verified source fits this request."),
      ], {
        tools: [lookup("first"), lookup("second")],
        citationSourceNumber: async source => source.id === "first" ? "1" : "2",
        publicKnowledgeDispatch: { reviewBatch, expose: prepareExposure(retainKnowledgeIds, committed) },
        budget: { contextBytes },
      });
      const stream = request.model.streamFn;
      request.model.streamFn = (model, context, options) => {
        requests.push({ bytes: Buffer.byteLength(JSON.stringify(context), "utf8") + 128, messages: JSON.stringify(context.messages) });
        return stream(model, context, options);
      };
      const result = await new DelegateAgentV2().run(request);
      return { result, committed, requests, reviewBatch };
    }

    const original = await run(64_000, false);
    const control = await run(64_000, true);
    expect(control.result.status).toBe("completed");
    expect(original.requests).toHaveLength(2);
    expect(control.requests).toHaveLength(2);
    expect(control.requests[1]?.messages).toContain("本批资料暂时未能核验");
    expect(control.committed).toHaveBeenCalledExactlyOnceWith(["second"]);

    // The unavailable-batch message is longer than the original short result.
    const originalBytes = original.requests[1]!.bytes;
    const revisedBytes = control.requests[1]!.bytes;
    expect(revisedBytes).toBeGreaterThan(originalBytes);
    const limit = Math.floor((originalBytes + revisedBytes) / 2);
    const limited = await run(limit, true);
    expect(limited.reviewBatch).toHaveBeenCalledTimes(2);
    expect(limited.reviewBatch).toHaveBeenCalledWith(["first"]);
    expect(limited.reviewBatch).toHaveBeenCalledWith(["second"]);
    // The second response refers to a dropped source. Permit one citation correction.
    expect(limited.requests).toHaveLength(3);
    for (const request of limited.requests.slice(1)) expect(request.bytes).toBeLessThanOrEqual(limit);
    expect(limited.result).toMatchObject({ status: "completed", modelCalls: 3, toolCalls: 2,
      text: "No verified source fits this request.", publicKnowledgeIncomplete: true, sources: [],
      citationDiagnostics: { recoveryCount: 1 },
    });
    expect(limited.result.sourceBindings).toEqual({});
    expect(limited.committed).toHaveBeenCalledOnce();
    expect(limited.committed).toHaveBeenCalledWith([]);
  });

  it("keeps a relevant passage near the end when a knowledge result is too large", async () => {
    const relevant = "冷藏时间以食品标签为准。";
    const prefix = "无关的背景资料。".repeat(2_000);
    let toolText: string | undefined;
    const result = await new DelegateAgentV2().run(input([
      call(),
      context => {
        const message = context.messages.find(entry => entry.role === "toolResult");
        if (message?.content[0]?.type === "text") toolText = JSON.parse(message.content[0].text).text;
        return fauxAssistantMessage('<reference source="1">冷藏时间见食品标签。</reference>');
      },
    ], {
      userText: "冷藏时间怎么看？",
      tools: [{ ...tool, execute: async () => knowledgeItem("guide", `${prefix}\n${relevant}`) }],
      budget: { contextBytes: 32_000, toolOutputBytes: 72_000 },
      publicKnowledgeDispatch: { reviewBatch: retainKnowledgeIds, expose: prepareExposure() },
    }));

    expect(result).toMatchObject({ status: "completed", modelCalls: 2, sourceBindings: { "1": "guide" } });
    expect(toolText?.includes(relevant)).toBe(true);
    expect(toolText?.includes(prefix)).toBe(false);
  });

  it.each([
    ["请找《寻子遇仙记》的映后讨论题原话", 72_000],
    ["请找寻子遇仙记的映后讨论题原话", 72_000],
    ["《寻子遇仙记》", 1_024],
  ] as const)("keeps an exact title at the end through public excerpt limits (%s, %i)", async (userText, toolOutputBytes) => {
    const target = "《寻子遇仙记》映后聊聊：哪一个日常动作让你感到他们是一家人？";
    const body = "《寻子遇仙记续集》映后讨论题原话在附录。\n" + "无关的背景资料。".repeat(2_000) + "\n" + target;
    let text: string | undefined;
    const result = await new DelegateAgentV2().run(input([call(), context => {
      const message = context.messages.find(entry => entry.role === "toolResult");
      if (message?.content[0]?.type === "text") text = JSON.parse(message.content[0].text).text;
      return fauxAssistantMessage(answer);
    }], {
      userText, tools: [{ ...tool, execute: async () => knowledgeItem("guide", body) }],
      budget: { contextBytes: 32_000, toolOutputBytes },
      publicKnowledgeDispatch: { reviewBatch: retainKnowledgeIds, expose: prepareExposure() },
    }));
    expect(result).toMatchObject({ status: "completed", modelCalls: 2, sourceBindings: { "1": "guide" } });
    expect(text).toContain(target);
    expect(text).not.toContain("续集");
    expect(result.calls[0]!.outputBytes).toBeLessThanOrEqual(toolOutputBytes);
  });

  it("keeps the more relevant later batch when only one source fits", async () => {
    const relevant = "冷藏时间以食品标签为准。";
    async function run(contextBytes: number, selectGuideOnly = false) {
      const committed = vi.fn();
      const request = input([
        fauxAssistantMessage([fauxToolCall("lookup", {}), fauxToolCall("guide", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage('<reference source="2">冷藏时间见食品标签。</reference>'),
      ], {
        userText: "冷藏时间怎么看？",
        tools: [
          { ...tool, execute: async () => knowledgeItem("background", "无关的背景资料。".repeat(500)) },
          { ...tool, name: "guide", execute: async () => knowledgeItem("guide", relevant) },
        ],
        budget: { contextBytes, toolOutputBytes: 16_000 },
        citationSourceNumber: async source => source.id === "guide" ? "2" : "1",
        publicKnowledgeDispatch: {
          reviewBatch: async ids => selectGuideOnly ? ids.filter(id => id === "guide") : ids,
          expose: prepareExposure(retainKnowledgeIds, committed),
        },
      });
      const sizes: number[] = [];
      const stream = request.model.streamFn;
      request.model.streamFn = (model, context, options) => {
        sizes.push(Buffer.byteLength(JSON.stringify(context), "utf8") + 128);
        return stream(model, context, options);
      };
      return { result: await new DelegateAgentV2().run(request), committed, sizes };
    }

    const control = await run(64_000, true);
    expect(control.sizes).toHaveLength(2);
    const limited = await run(control.sizes[1]! + 80);

    expect(limited.result).toMatchObject({ status: "completed", modelCalls: 2, sourceBindings: { "2": "guide" } });
    expect(limited.committed).toHaveBeenCalledExactlyOnceWith(["guide"]);
  });

  it("excludes a newly reviewed source withdrawn between batches without losing earlier evidence", async () => {
    const lookup = (id: string): V2Tool => ({ ...tool, name: id, execute: async () => knowledgeItem(id, `${id}_BODY`) });
    const active = new Set<string>();
    let withdrawn = false;
    const reviewPublicKnowledgeBatch = async (ids: string[]) => {
      if (ids.includes("second")) withdrawn = true;
      if (withdrawn && active.has("first")) throw new AgentContextAuthorizationError();
      return ids.filter(id => !withdrawn || id !== "first");
    };
    const guard = {
      reviewBatch: reviewPublicKnowledgeBatch,
      expose: prepareExposure(reviewPublicKnowledgeBatch, eligible => {
        for (const id of eligible) active.add(id);
      }),
    };
    const result = await new DelegateAgentV2().run(input([
      call("earlier"),
      fauxAssistantMessage([fauxToolCall("first", {}), fauxToolCall("second", {})], { stopReason: "toolUse" }),
      context => {
        const messages = JSON.stringify(context.messages.filter(message => message.role === "toolResult"));
        expect(messages).toContain("earlier_BODY");
        expect(messages).toContain("second_BODY");
        expect(messages).not.toContain("first_BODY");
        return fauxAssistantMessage('<reference source="1">Earlier</reference> and <reference source="3">second</reference>.');
      },
    ], {
      publicKnowledgeDispatch: guard,
      tools: [lookup("earlier"), lookup("first"), lookup("second")],
      citationSourceNumber: async source => new Map([["earlier", "1"], ["first", "2"], ["second", "3"]]).get(source.id)!,
    }));
    expect(result).toMatchObject({ status: "completed", sourceBindings: { "1": "earlier", "3": "second" } });
    expect(result.sourceBindings).not.toHaveProperty("2");
  });

  it("keeps the receipt only for a cited tool result", async () => {
    const result = await new DelegateAgentV2().run(input([call("browser"), fauxAssistantMessage(answer)], {
      tools: [{ ...tool, name: "browser", category: "web", execute: async () => ({
        text: "Synthetic web result",
        contextSourceRef: "execution:revision",
        sources: [{ id: "result-artifact", title: "Source", channel: "web" }],
      }) }],
    }));
    expect(result.citedSourceReceipts).toEqual({ "1": { reference: "execution:revision", toolName: "browser" } });
  });

  it("reports the 12-source protocol cap as truncation with each retained body still paired", async () => {
    const sources = Array.from({ length: 13 }, (_, index) => ({ id: `item-${index}`, title: `Source ${index}`, channel: "knowledge" as const }));
    const { citationSourceNumber: _, ...nonReference } = input([call(), context => {
      const result = context.messages.find(message => message.role === "toolResult");
      const part = result?.content[0];
      expect(part?.type).toBe("text");
      const envelope = JSON.parse(part?.type === "text" ? part.text : "");
      expect(envelope.sources).toHaveLength(12);
      expect(envelope.truncated).toBe(true);
      expect(envelope.text).toContain("BODY_11");
      expect(envelope.text).not.toContain("BODY_12");
      return fauxAssistantMessage(`<answer>Verified [S:${envelope.sources[0].id}]`);
    }], { tools: [{ ...tool, execute: async () => ({ text: "Sources", sources,
      sourceContents: sources.map((source, index) => ({ sourceId: source.id, text: `BODY_${index}` })) }) }] });
    expect((await new DelegateAgentV2().run(nonReference)).status).toBe("completed");
  });

  it("removes a withdrawn candidate's body and reference before every model request", async () => {
    const sources = [{ id: "retained", title: "Retained", channel: "knowledge" as const },
      { id: "withdrawn", title: "Withdrawn", channel: "knowledge" as const }];
    const readContext = (context: Parameters<Extract<Responses[number], (...args: any[]) => unknown>>[0]) => {
      const messages = context.messages.filter(message => message.role === "toolResult");
      const envelope = JSON.parse(messages[0]!.content.filter(part => part.type === "text").map(part => part.text).join(""));
      expect(envelope.sources.map((source: { id: string }) => source.id)).toEqual(["1"]);
      expect(envelope.text).toContain("retained_BODY");
      expect(envelope.text).not.toContain("withdrawn_BODY");
      expect(envelope.text).not.toContain("〔来源编号：2〕");
      expect(JSON.stringify(messages[1])).toContain("HOURS_BODY");
    };
    const result = await new DelegateAgentV2().run(input([
      fauxAssistantMessage([fauxToolCall("lookup", {}), fauxToolCall("hours", {})], { stopReason: "toolUse" }),
      context => { readContext(context); return fauxAssistantMessage('<reference source="2">invalid</reference>'); },
      context => { readContext(context); return fauxAssistantMessage(`${answer} <reference source="3">营业时间</reference>`); },
    ], {
      publicKnowledgeDispatch: {
        reviewBatch: retainKnowledgeIds,
        expose: prepareExposure(async itemIds => itemIds.filter(id => id !== "withdrawn")),
      },
      citationSourceNumber: async source => new Map([["retained", "1"], ["withdrawn", "2"], ["hours", "3"]]).get(source.id)!,
      tools: [{ ...tool, execute: async () => ({ text: "sources", sources,
        sourceContents: sources.map(source => ({ sourceId: source.id, text: `${source.id}_BODY` })) }) },
        { ...tool, name: "hours", execute: async () => knowledgeItem("hours", "HOURS_BODY") }],
    }));
    expect(result).toMatchObject({ status: "completed", sourceBindings: { "1": "retained", "3": "hours" }, citationStatus: "valid" });
    expect(result.sourceBindings).not.toHaveProperty("2");
  });

  it("[r004] keeps repeated sources aligned across parallel tool results", async () => {
    let release!: (id: string) => void;
    const breakfastNumber = new Promise<string>(resolve => { release = resolve; });
    const sources = [{ id: "breakfast", title: "Breakfast", channel: "knowledge" as const },
      { id: "chicken", title: "Chicken", channel: "knowledge" as const }];
    const execute = async () => ({ text: "legacy", sources,
      sourceContents: sources.map(source => ({ sourceId: source.id, text: `${source.id}_BODY` })) });
    const payloads: Array<{ text: string; sources: Array<{ id: string }> }> = [];
    const result = await new DelegateAgentV2().run(input([
      fauxAssistantMessage([fauxToolCall("lookup", {}), fauxToolCall("another_lookup", {})], { stopReason: "toolUse" }),
      context => {
        for (const message of context.messages.filter(m => m.role === "toolResult")) {
          payloads.push(JSON.parse(message.content.filter(c => c.type === "text").map(c => c.text).join("")));
        }
        return fauxAssistantMessage('<reference source="2">Breakfast</reference> <reference source="1">Chicken</reference>');
      },
    ], { tools: [{ ...tool, execute }, { ...tool, name: "another_lookup", execute }], citationSourceNumber: async source => {
      if (source.id === "breakfast") return breakfastNumber;
      queueMicrotask(() => release("2")); return "1";
    } }));
    expect(payloads).toHaveLength(2);
    for (const payload of payloads) {
      expect(payload.sources.map(source => source.id)).toEqual(["2", "1"]);
      expect(payload.text).toBe("〔来源编号：2〕 Breakfast\nbreakfast_BODY\n\n〔来源编号：1〕 Chicken\nchicken_BODY");
    }
    expect(result.toolCalls).toBe(2);
    expect(result.sourceBindings).toEqual({ "1": "chicken", "2": "breakfast" });
  });
  it("[r004] clips a reverse-numbered result without retaining omitted bindings", async () => {
    let release!: (id: string) => void;
    const first = new Promise<string>(resolve => { release = resolve; });
    const sources = [{ id: "breakfast", title: "Breakfast", channel: "knowledge" as const },
      { id: "chicken", title: "Chicken", channel: "knowledge" as const }];
    let payload: { text: string; sources: Array<{ id: string }>; truncated: boolean; searchIncomplete: boolean } | undefined;
    const exposePublicKnowledge = vi.fn(async (itemIds: string[]) => itemIds);
    const result = await new DelegateAgentV2().run(input([call(), context => {
      const message = context.messages.filter(m => m.role === "toolResult").at(-1)!;
      payload = JSON.parse(message.content.filter(c => c.type === "text").map(c => c.text).join(""));
      return fauxAssistantMessage('<reference source="2">Breakfast</reference>');
    }], { publicKnowledgeDispatch: { reviewBatch: retainKnowledgeIds, expose: prepareExposure(exposePublicKnowledge) },
      budget: { toolOutputBytes: 600 }, tools: [{ ...tool, execute: async () => ({ text: "legacy", sources,
      details: { searchIncomplete: true }, sourceContents: sources.map(source => ({ sourceId: source.id, text: `${source.id}_BODY `.repeat(200) })) }) }],
      citationSourceNumber: async source => {
        if (source.id === "breakfast") return first;
        queueMicrotask(() => release("2")); return "1";
      } }));
    expect(payload?.sources.map(source => source.id)).toEqual(["2"]);
    expect(payload).toMatchObject({ truncated: true, searchIncomplete: true });
    expect(payload?.text).toContain("breakfast_BODY"); expect(payload?.text).not.toContain("chicken_BODY");
    expect(result.calls[0]?.outputBytes).toBeLessThanOrEqual(600);
    expect(result.sourceBindings).toEqual({ "2": "breakfast" });
    expect(exposePublicKnowledge).toHaveBeenCalledExactlyOnceWith(["breakfast"]);
  });
  it.each(["failure", "cancel"] as const)("[r004] does not publish pending sources after numbering %s", async mode => {
    const controller = new AbortController();
    let release!: (id: string) => void;
    const pending = new Promise<string>(resolve => { release = resolve; });
    const extraSources = [{ id: "pending", title: "Pending", channel: "knowledge" as const },
      { id: "rejected", title: "Rejected", channel: "knowledge" as const }];
    const result = await new DelegateAgentV2().run(input([call(), call("second_lookup"), fauxAssistantMessage(answer)], {
      signal: controller.signal,
      tools: [tool, { ...tool, name: "second_lookup", execute: async () => ({ text: "new bodies", sources: extraSources,
        sourceContents: extraSources.map(source => ({ sourceId: source.id, text: source.title })) }) }],
      citationSourceNumber: async source => {
        if (source.id === "memory-item") return "1";
        if (source.id === "pending") return pending;
        if (mode === "cancel") controller.abort();
        throw new V2Error("invalid_result");
      },
    }));
    release("2"); await pending; await Promise.resolve();
    expect(result.sourceBindings).toEqual({ "1": "memory-item" });
    expect(result.citationRanges?.some(range => range.sourceIds.includes("2"))).toBe(false);
    expect(result.status).toBe(mode === "cancel" ? "cancelled" : "completed");
  });
  it("[r004] keeps bodies with their sources when numbering finishes in reverse order", async () => {
    let resolveFirst!: (id: string) => void;
    const first = new Promise<string>(resolve => { resolveFirst = resolve; });
    const sources = [{ id: "breakfast", title: "Breakfast", channel: "knowledge" as const },
      { id: "chicken", title: "Chicken", channel: "knowledge" as const }];
    let received: { text: string; sources: Array<{ id: string }> } | undefined;
    const result = await new DelegateAgentV2().run(input([call(), context => {
      const message = context.messages.filter(m => m.role === "toolResult").at(-1)!;
      const payload = JSON.parse(message.content.filter(c => c.type === "text").map(c => c.text).join(""));
      received = payload;
      return fauxAssistantMessage('<reference source="2">Breakfast</reference>');
    }], { citationSourceNumber: async source => {
      if (source.id === "breakfast") return first;
      queueMicrotask(() => resolveFirst("2"));
      return "1";
    }, tools: [{ ...tool, execute: async () => ({ text: "legacy", sources,
      sourceContents: [{ sourceId: "breakfast", text: "BREAKFAST_BODY" }, { sourceId: "chicken", text: "CHICKEN_BODY" }] }) }] }));
    expect(received?.sources.map(s => s.id)).toEqual(["2", "1"]);
    expect(received?.text).toBe("〔来源编号：2〕 Breakfast\nBREAKFAST_BODY\n\n〔来源编号：1〕 Chicken\nCHICKEN_BODY");
    expect(result.sourceBindings).toEqual({ "2": "breakfast", "1": "chicken" });
    expect(result.citationStatus).toBe("valid");
  });
  it("rejects an envelope whose metadata cannot fit a tiny budget without leaking source bindings", async () => {
    const source = { id: "memory-item", title: "T".repeat(256), channel: "knowledge" as const };
    const result = await new DelegateAgentV2().run(input([call(), fauxAssistantMessage("Insufficient tool output space.")], {
      budget: { toolOutputBytes: 256 }, tools: [{ ...tool, execute: async () => ({ text: "body", sources: [source],
        sourceContents: [{ sourceId: source.id, text: "BODY".repeat(2000) }] }) }],
    }));
    expect(result.calls[0]?.status).toBe("error");
    expect(result.calls[0]?.error).toBe("invalid_result");
    expect(result.sources).toEqual([]); expect(result.sourceBindings).toEqual({});
  });
  it("preserves incomplete search state while rebuilding and truncating bodies", async () => {
    const sources = [{ id: "memory-item", title: "Source", channel: "knowledge" as const }];
    const result = await new DelegateAgentV2().run(input([call(), context => {
      const message = context.messages.filter(m => m.role === "toolResult").at(-1)!;
      const payload = JSON.parse(message.content.filter(c => c.type === "text").map(c => c.text).join(""));
      expect(payload.searchIncomplete).toBe(true);
      expect(payload.truncated).toBe(true);
      expect(payload.sources).toHaveLength(1);
      return fauxAssistantMessage(answer);
    }], { tools: [{ ...tool, execute: async () => ({ text: "Incomplete search", sources, details: { searchIncomplete: true },
      sourceContents: [{ sourceId: "memory-item", text: "BODY ".repeat(2000) }] }) }], budget: { toolOutputBytes: 600 } }));
    expect(result.citationStatus).toBe("valid");
    expect(result.calls[0]!.outputBytes).toBeLessThanOrEqual(600);
  });
  it("does not self-check ordinary clarification after retrieving sources", async () => {
    for (const clarification of [call("request_clarification", { question: "Which day?" }), fauxAssistantMessage("<waiting_user>Which day?")]) {
      const saveSession = vi.fn(async () => undefined);
      const result = await new DelegateAgentV2().run(input([call(), clarification], { saveSession }));
      expect(result.status).toBe("waiting_user"); expect(result.text).toBe("Which day?");
      expect(result.modelCalls).toBe(2); expect(result.citationDiagnostics?.recoveryCount).toBe(0);
      expect(saveSession).toHaveBeenCalledOnce();
    }
  });
  it("preserves clarification state during invalid-reference repair", async () => {
    for (const clarification of [call("request_clarification", { question: '<reference source="99">Which day?</reference>' }), fauxAssistantMessage('<waiting_user><reference source="99">Which day?</reference>')]) {
      const saveSession = vi.fn(async () => undefined);
      const result = await new DelegateAgentV2().run(input([call(), clarification, context => {
        expect(context.tools ?? []).toHaveLength(0);
        return fauxAssistantMessage("Which day?");
      }], { saveSession }));
      expect(result.status).toBe("waiting_user"); expect(result.text).toBe("Which day?");
      expect(result.citationDiagnostics?.recoveryCount).toBe(1); expect(saveSession).toHaveBeenCalledOnce();
    }
  });
  it("keeps more than twelve acquired source bodies aligned with their numbered list", async () => {
    const sources = Array.from({ length: 15 }, (_, index) => ({ id: `doc-${index + 1}`, title: `Doc ${index + 1}`, channel: "knowledge" as const }));
    const execute = async () => ({ text: "legacy assembled text", sources, sourceContents: sources.map(source => ({ sourceId: source.id, text: `BODY_${source.id}` })) });
    const result = await new DelegateAgentV2().run(input([call(), context => {
      const message = context.messages.filter(m => m.role === "toolResult").at(-1)!;
      const payload = JSON.parse(message.content.filter(c => c.type === "text").map(c => c.text).join(""));
      expect(payload.sources).toHaveLength(15);
      for (let number = 1; number <= 15; number++) expect(payload.text).toContain(`〔来源编号：${number}〕`);
      return fauxAssistantMessage('<reference source="15">最后一份资料</reference>');
    }], { tools: [{ ...tool, execute }], citationSourceNumber: async source => source.id.replace("doc-", "") }));
    expect(result.citationStatus).toBe("valid"); expect(result.sourceBindings["15"]).toBe("doc-15");
  });
  it("drops a truncated source body and its legal-source entry together", async () => {
    const sources = Array.from({ length: 15 }, (_, index) => ({ id: `doc-${index + 1}`, title: `Doc ${index + 1}`, channel: "knowledge" as const }));
    const execute = async () => ({ text: "legacy assembled text", sources, sourceContents: sources.map(source => ({ sourceId: source.id, text: `BODY_${source.id} `.repeat(200) })) });
    const result = await new DelegateAgentV2().run(input([call(), context => {
      const message = context.messages.filter(m => m.role === "toolResult").at(-1)!;
      const payload = JSON.parse(message.content.filter(c => c.type === "text").map(c => c.text).join(""));
      expect(payload.sources).toHaveLength(1); expect(payload.truncated).toBe(true);
      expect(payload.text).toContain("BODY_doc-1"); expect(payload.text).not.toContain("BODY_doc-15");
      return fauxAssistantMessage(answer);
    }], { budget: { toolOutputBytes: 600 }, tools: [{ ...tool, execute }], citationSourceNumber: async source => source.id.replace("doc-", "") }));
    expect(result.citationStatus).toBe("valid"); expect(result.calls[0]!.outputBytes).toBeLessThanOrEqual(600);
    expect(Object.keys(result.sourceBindings)).toEqual(["1"]);
  });
  it("delivers a valid range without a review call and preserves host source binding", async () => {
    const result = await new DelegateAgentV2().run(input([call(), context => {
      expect(context.systemPrompt).toContain('<reference source="1,2">');
      expect(context.systemPrompt).not.toContain("格式为 [S:来源id]");
      return fauxAssistantMessage(answer);
    }]));
    expect(result.status).toBe("completed");
    expect(result.text).toBe("**结论😀**");
    expect(result.citationRanges).toEqual([{ start: 0, end: 8, sourceIds: ["1"] }]);
    expect(result.citationStatus).toBe("valid");
    expect(result.modelCalls).toBe(2);
    expect(result.sourceBindings).toEqual({ "1": "memory-item" });
    expect(result.citationDiagnostics?.recoveryCount).toBe(0);
  });
  it.each([
    '<reference source="9">DRAFT_FIXTURE</reference>',
    '<Reference source="1">DRAFT_FIXTURE</Reference>',
    '<reference source="1">DRAFT_FIXTURE',
    '<reference source="1,">DRAFT_FIXTURE</reference>',
  ])("[citation-recovery-01/10] corrects a malformed draft once: %s", async draft => {
    const execute = vi.fn(evidence);
    const authorize = vi.fn<V2RunInput["authorize"]>(async () => undefined);
    const result = await new DelegateAgentV2().run(input([call(), fauxAssistantMessage(draft), context => {
      expect(context.tools ?? []).toHaveLength(0);
      expect(JSON.stringify(context.messages)).toContain("DRAFT_FIXTURE");
      expect(JSON.stringify(context.messages.at(-1))).toContain('legalSourceNumbers');
      expect(JSON.stringify(context.messages.at(-1))).toContain("不调用工具");
      return fauxAssistantMessage(answer);
    }], { tools: [{ ...tool, execute }], authorize }));
    expect(result.text).toBe("**结论😀**");
    expect(result.citationStatus).toBe("valid"); expect(result.modelCalls).toBe(3);
    expect(result.citationDiagnostics?.recoveryCount).toBe(1);
    expect(result.citationDiagnostics?.firstErrors.length).toBeGreaterThan(0);
    expect(result.citationDiagnostics?.finalErrors).toEqual([]);
    expect(execute).toHaveBeenCalledOnce();
    expect(result.taskUsage).toEqual(result.usage);
    expect(authorize.mock.calls.at(-1)?.[0]).toBe("release");
    expect(JSON.stringify([result.events, result.spans, result.calls, result.citationDiagnostics])).not.toContain("SOURCE_BODY_FIXTURE");
  });
  it("[citation-recovery-04] allows empty-set correction and passes the empty legal set explicitly", async () => {
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage(answer), context => {
      expect(JSON.stringify(context.messages.at(-1))).toContain('legalSourceNumbers\\\":[]');
      return fauxAssistantMessage("通用回答");
    }]));
    expect(result.modelCalls).toBe(2); expect(result.text).toBe("通用回答");
    expect(result.citationStatus).toBe("not_cited");
  });
  it("[citation-recovery-07] shares one chance between missing-citation self-check and unknown-source recovery", async () => {
    const result = await new DelegateAgentV2().run(input([call(), fauxAssistantMessage("独立通用解释"), fauxAssistantMessage('<reference source="9">仍错误</reference>'), fauxAssistantMessage("must not run")]));
    expect(result.modelCalls).toBe(3); expect(result.text).toBe(CITATION_FAILURE_TEXT);
    expect(result.citationStatus).toBe("invalid"); expect(result.citationRanges).toEqual([]);
    expect(result.sources).toEqual([]);
  });
  it("[citation-recovery-06/09] does not require a citation after a conditional self-check", async () => {
    const result = await new DelegateAgentV2().run(input([call(), fauxAssistantMessage("通用解释"), fauxAssistantMessage("仍为通用解释")]));
    expect(result.modelCalls).toBe(3); expect(result.text).toBe("仍为通用解释");
    expect(result.status).toBe("completed"); expect(result.citationStatus).toBe("not_cited");
  });
  it("does not self-check code samples or source-free general answers", async () => {
    for (const text of ["通用解释", '`<reference source="1">代码示例</reference>`']) {
      const result = await new DelegateAgentV2().run(input([fauxAssistantMessage(text)]));
      expect(result.modelCalls).toBe(1); expect(result.text).toBe(text);
    }
  });
  it("[citation-recovery-05] returns the fixed failure after one unsuccessful recovery, never the draft", async () => {
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage(answer), fauxAssistantMessage(answer), fauxAssistantMessage("must not run")]));
    expect(result.text).toBe(CITATION_FAILURE_TEXT); expect(result.status).toBe("partial");
    expect(result.modelCalls).toBe(2); expect(result.citationStatus).toBe("invalid");
    expect(result.events.filter(e => e.type === "response.delta")).toHaveLength(1);
    expect(JSON.stringify(result.events)).not.toContain("<reference");
  });
  it("blocks tools during recovery even if the provider ignores the empty tool list", async () => {
    const execute = vi.fn(evidence);
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage(answer), call(), fauxAssistantMessage("must not run")], { tools: [{ ...tool, execute }] }));
    expect(execute).not.toHaveBeenCalled(); expect(result.modelCalls).toBe(2);
    expect(result.text).toBe(CITATION_FAILURE_TEXT);
  });
  it("does not save an invalid clarification, including the control-tool path", async () => {
    for (const first of [fauxAssistantMessage(`<waiting_user>${answer}`), call("request_clarification", { question: answer })]) {
      const saveSession = vi.fn(async () => undefined);
      const result = await new DelegateAgentV2().run(input([first, fauxAssistantMessage(answer)], { saveSession }));
      expect(saveSession).not.toHaveBeenCalled(); expect(result.session).toBeUndefined();
      expect(result.modelCalls).toBe(2); expect(result.text).toBe(CITATION_FAILURE_TEXT);
    }
  });
  it("saves only the corrected clarification", async () => {
    const saveSession = vi.fn(async () => undefined);
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage(`<waiting_user>${answer}`), fauxAssistantMessage("<waiting_user>请提供城市。")], { saveSession }));
    expect(result.status).toBe("waiting_user"); expect(result.text).toBe("请提供城市。");
    expect(saveSession).toHaveBeenCalledOnce(); expect(JSON.stringify(result.session)).not.toContain("<reference");
  });
  it("[citation-recovery-02] does not extend an exhausted attempt budget", async () => {
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage(answer), fauxAssistantMessage("must not run")], { budget: { attempts: 1 } }));
    expect(result.modelCalls).toBe(1); expect(result.text).toBe(CITATION_FAILURE_TEXT);
    expect(result.failureNoticeOnly).toBe(true);
    expect(result.citationDiagnostics?.recovery).toBe("budget_exhausted");
  });
  it("does not schedule a third turn when the original turn budget is exhausted", async () => {
    const result = await new DelegateAgentV2().run(input([call(), fauxAssistantMessage('<reference source="9">错误</reference>'), fauxAssistantMessage("must not run")], { budget: { modelTurns: 2 } }));
    expect(result.modelCalls).toBe(2); expect(result.citationDiagnostics?.recoveryCount).toBe(0);
    expect(result.text).toBe(CITATION_FAILURE_TEXT);
  });
  it("does not stack citation recovery onto empty-truncation finalization", async () => {
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage([], { stopReason: "length" }), fauxAssistantMessage(answer), fauxAssistantMessage("must not run")]));
    expect(result.modelCalls).toBe(2); expect(result.text).toBe(CITATION_FAILURE_TEXT);
    expect(result.citationDiagnostics?.recoveryCount).toBe(0);
  });
  it("does not invoke a correction provider when its projected input exhausts tokens", async () => {
    const request = input([fauxAssistantMessage(answer), fauxAssistantMessage("must not run")]);
    let modelCalls = 0;
    const stream = request.model.streamFn;
    request.model.streamFn = (model, context, options) => {
      modelCalls++;
      // Keep enough for the first admitted call, not a second complete context.
      return stream(model, context, options);
    };
    request.budget = { totalTokens: 16_500, outputTokens: 1024, finalReserveTokens: 64 };
    const result = await new DelegateAgentV2().run(request);
    expect(modelCalls).toBe(1);
    expect(result.modelCalls).toBe(1);
    expect(result.error).toBe("budget_exhausted");
    expect(result.citationDiagnostics?.recoveryCount).toBe(0);
    expect(result.text).toBe(CITATION_FAILURE_TEXT);
  });
  it("uses the original active deadline while authorizing a correction", async () => {
    let models = 0;
    const authorize: V2RunInput["authorize"] = async boundary => {
      if (boundary === "model" && ++models === 2) await new Promise(() => undefined);
    };
    const runtime = new DelegateAgentV2();
    const result = await runtime.run(input([fauxAssistantMessage(answer), fauxAssistantMessage("must not run")], { authorize, budget: { activeMs: 100, finalReserveMs: 1 } }));
    expect(result.error).toBe("timeout"); expect(result.modelCalls).toBe(1);
    expect(result.text).toBe(CITATION_FAILURE_TEXT);
    expect((await runtime.run(input([fauxAssistantMessage("next")]))).text).toBe("next");
  });
  it("does not increase the original cost allowance for a correction", async () => {
    const request = input([fauxAssistantMessage(answer), fauxAssistantMessage("must not run")]);
    request.model.model = { ...request.model.model, cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } };
    request.model.streamFn = () => {
      const stream = createAssistantMessageEventStream();
      const message = fauxAssistantMessage(answer);
      message.usage = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110,
        cost: { input: 0.009, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.01 } };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: "stop", message });
        stream.end();
      });
      return stream;
    };
    // The first admission fits, then its reported usage leaves too little cost.
    request.budget = { costUsd: 0.02, outputTokens: 2048 };
    const result = await new DelegateAgentV2().run(request);
    expect(result.modelCalls).toBe(1); expect(result.error).toBe("budget_exhausted");
    expect(result.citationDiagnostics?.recoveryCount).toBe(0);
    expect(result.text).toBe(CITATION_FAILURE_TEXT);
  });
  it("retains release authorization after a successful correction", async () => {
    const authorize: V2RunInput["authorize"] = async boundary => { if (boundary === "release") throw new V2Error("permission_denied"); };
    const result = await new DelegateAgentV2().run(input([call(), fauxAssistantMessage('<reference source="9">错误</reference>'), fauxAssistantMessage(answer)], { authorize }));
    expect(result.modelCalls).toBe(3); expect(result.status).toBe("failed");
    expect(result.citationRanges).toEqual([]); expect(result.sources).toEqual([]);
    expect(result.text).not.toContain("结论");
  });
  it("[citation-recovery-08] validates partial text as well as complete text", async () => {
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage(`<partial>${answer}`), fauxAssistantMessage(`<partial>${answer}`)]));
    expect(result.text).toBe(CITATION_FAILURE_TEXT); expect(result.modelCalls).toBe(2);
  });
  it("[citation-recovery-03] rechecks model/release permissions and never releases a revoked result", async () => {
    let models = 0;
    const authorize: V2RunInput["authorize"] = async boundary => { if (boundary === "model" && ++models === 3) throw new V2Error("permission_denied"); };
    const result = await new DelegateAgentV2().run(input([call(), fauxAssistantMessage('<reference source="9">错误</reference>'), fauxAssistantMessage(answer)], { authorize }));
    expect(result.status).toBe("failed"); expect(result.error).toBe("permission_denied");
    expect(result.citationRanges).toEqual([]); expect(result.sources).toEqual([]);
    expect(result.events.some(e => e.type === "response.delta")).toBe(false);
  });
  it("[citation-recovery-03] cleans up the active-session lock on cancellation during recovery", async () => {
    const controller = new AbortController();
    const runtime = new DelegateAgentV2();
    const result = await runtime.run(input([fauxAssistantMessage(answer), () => { controller.abort(); return fauxAssistantMessage("must not deliver"); }], { signal: controller.signal }));
    expect(result.status).toBe("cancelled"); expect(result.session).toBeUndefined();
    expect((await runtime.run(input([fauxAssistantMessage("新请求")]))).text).toBe("新请求");
  });
});

describe("public replies containing serialized tool calls", () => {
  const leak = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="read_authorized_knowledge">\n'
    + '<｜｜DSML｜｜ parameter name="candidateId" string="true">fixture-private-id</｜｜DSML｜｜ parameter>\n'
    + '</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';

  it("repairs a plain-text call after a valid lookup, with no replay or unsafe delta", async () => {
    const execute = vi.fn(evidence);
    const request = input([call(), fauxAssistantMessage("排片结果：" + leak), fauxAssistantMessage(answer)], {
      tools: [{ ...tool, execute }],
    });
    const stream = vi.fn(request.model.streamFn);
    request.model.streamFn = stream;
    const result = await new DelegateAgentV2().run(request);
    expect(result).toMatchObject({ status: "completed", text: "**结论😀**", citationStatus: "valid", modelCalls: 3,
      citationDiagnostics: { recoveryCount: 1, firstErrors: [{ code: "tool_protocol" }] } });
    expect(execute).toHaveBeenCalledOnce();
    expect(stream.mock.calls[2]?.[1].tools).toEqual([]);
    expect(JSON.stringify(stream.mock.calls[2]?.[1].messages)).not.toContain("fixture-private-id");
    expect(result.events.filter(event => event.type === "response.delta")).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain("fixture-private-id");
  });

  it.each([
    ["second malformed answer", fauxAssistantMessage(leak)],
    ["structured call", call()],
    ["invalid citation", fauxAssistantMessage(answer)],
    ["empty text", fauxAssistantMessage([])],
  ] as const)("fails safely when the one answer-only correction returns %s", async (_, second) => {
    const execute = vi.fn(evidence);
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage(leak), second, fauxAssistantMessage("must not run")], {
      tools: [{ ...tool, execute }],
    }));
    expect(result).toMatchObject({ status: "failed", error: "invalid_result", text: "本次未能生成有效回答，请重试。",
      citationRanges: [], sources: [], modelCalls: 2, citationDiagnostics: { recoveryCount: 1 } });
    expect(execute).not.toHaveBeenCalled();
    expect(result.events.some(event => event.type === "response.delta")).toBe(false);
    expect(JSON.stringify(result)).not.toContain("fixture-private-id");
  });

  it("shares the existing recovery with citation repair and never saves an unsafe clarification", async () => {
    const saveSession = vi.fn();
    const result = await new DelegateAgentV2().run(input([
      fauxAssistantMessage(answer), fauxAssistantMessage("<waiting_user>" + leak), fauxAssistantMessage("must not run"),
    ], { saveSession }));
    expect(result).toMatchObject({ status: "failed", error: "invalid_result", modelCalls: 2, citationRanges: [], sources: [] });
    expect(saveSession).not.toHaveBeenCalled();
    expect(result.session).toBeUndefined();
  });

  it("only saves the corrected question after an unsafe native clarification", async () => {
    const saveSession = vi.fn();
    const request = input([call("request_clarification", { question: leak }), fauxAssistantMessage("<waiting_user>想看哪一场？")], { saveSession });
    const stream = vi.fn(request.model.streamFn);
    request.model.streamFn = stream;
    const result = await new DelegateAgentV2().run(request);
    expect(result).toMatchObject({ status: "waiting_user", text: "想看哪一场？", modelCalls: 2 });
    expect(saveSession).toHaveBeenCalledOnce();
    expect(JSON.stringify([result, saveSession.mock.calls, stream.mock.calls[1]?.[1].messages])).not.toContain("fixture-private-id");
  });

  it("rejects even a validly cited, truncated call at the turn limit", async () => {
    const result = await new DelegateAgentV2().run(input([call(), fauxAssistantMessage(answer + '<||DSML|| para', { stopReason: "length" })],
      { budget: { modelTurns: 2 } }));
    expect(result).toMatchObject({ status: "failed", error: "invalid_result", modelCalls: 2,
      citationRanges: [], sources: [], sourceBindings: {}, citationDiagnostics: { recoveryCount: 0 } });
    expect(result.events.some(event => event.type === "response.delta")).toBe(false);
  });
});

it("buffers split SDK text frames until the answer has passed the shared output guard", async () => {
  const { createV2ModelBindingFromEnv } = await import("../src/v2/provider");
  const binding = createV2ModelBindingFromEnv({ DELEGATE_MODEL_PROVIDER: "agicto", DELEGATE_AGICTO_API_KEY: "fixture",
    DELEGATE_AGICTO_BASE_URL: "https://fixture.invalid/v1", DELEGATE_AGICTO_MODEL: "fixture" });
  if (!binding.ok) throw new Error(binding.reason);
  const turns = [["完整建议：", "<｜", "｜DS", "ML｜｜ parameter name=\"candidate", "Id\">fixture-private-id"], ["已核实的回答"]];
  const requests: string[] = [];
  const deltas: string[] = [];
  const { createObservedStreamFn: _observed, ...sdk } = binding.binding;
  const request = input([], {
    model: { ...sdk, streamFn: (model, context, options) => sdk.streamFn(model, context, { ...options, fetch: async (_, init) => {
      requests.push(String(init?.body));
      const parts = turns.shift()!;
      const frames = parts.map((content, index) => "data: " + JSON.stringify({
        id: "fixture", choices: [{ index: 0, delta: { content }, finish_reason: index === parts.length - 1 ? "stop" : null }],
      }) + "\n\n");
      return new Response(frames.join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    } }) },
    onEvent: event => { if (event.type === "response.delta") deltas.push(event.delta!); },
  });
  const result = await new DelegateAgentV2().run(request);
  expect(deltas).toEqual(["已核实的回答"]);
  expect(result).toMatchObject({ status: "completed", modelCalls: 2, toolCalls: 0 });
  expect(requests).toHaveLength(2);
  expect(requests[1]).not.toContain("fixture-private-id");
  expect(JSON.parse(requests[1]!)).not.toHaveProperty("tools");
});

it("keeps cancellation and revocation authoritative while correcting malformed text", async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const result = await new DelegateAgentV2().run(input([fauxAssistantMessage("<||DSML|| calls>"), () => {
      if (cancel) controller.abort();
      return fauxAssistantMessage("never deliver");
    }], {
      signal: controller.signal,
      authorize: async stage => { if (stage === "release") throw new AgentContextAuthorizationError(); },
    }));
    expect(result.status).toBe(cancel ? "cancelled" : "failed");
    expect(result.error).toBe(cancel ? "cancelled" : "permission_denied");
    expect(result.events.some(event => event.type === "response.delta")).toBe(false);
    expect(result.text).not.toContain("never deliver");
  }
});
