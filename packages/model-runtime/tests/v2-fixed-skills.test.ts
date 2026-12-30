import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type Context } from "@earendil-works/pi-ai";
import { withLocalTrace } from "@delegate/runtime/local-trace";
import { describe, expect, it, vi } from "vitest";
import {
  DelegateAgentV2,
  createV2Capabilities,
  type V2FixedSkillAdapter,
  type V2RunInput,
  type V2SkillIdentity,
} from "../src/v2";

const identity: V2SkillIdentity = { id: "@fixture/humanize", version: "1.0.0", contentDigest: "a".repeat(64) };
const descriptor = { id: identity.id, version: identity.version, name: "润色助手", description: "给中文周报润色" };
const guide = { id: "guide", name: "references/指南.md", sizeBytes: 200 };
const unused = { id: "examples", name: "examples/样例.md", sizeBytes: 100 };
const body = "只在申请润色时使用这个方法。";
const layeredBody = body + '\n\n[{"priority":2,"text":"保留金额。"},{"priority":4,"text":"不要客套。"}]';
const toolArgs = { id: identity.id, version: identity.version };
const call = (name: string, args: Record<string, unknown>) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const answer = (text = "改写已完成。") => fauxAssistantMessage(text);
type Responses = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];

function fixtures(overrides: Partial<V2FixedSkillAdapter> = {}) {
  return {
    discover: vi.fn(async () => ({ items: [{ ...descriptor, contentDigest: identity.contentDigest }], status: "complete" as const })),
    load: vi.fn(async () => ({ descriptor, contentDigest: identity.contentDigest, instructions: body, resources: [guide, unused] })),
    readResource: vi.fn(async () => ({ text: '末段采用“先结论后依据”。' })),
    authorize: vi.fn(async () => true),
    ...overrides,
  } satisfies V2FixedSkillAdapter;
}

async function setup(adapters: V2FixedSkillAdapter, responses: Responses, overrides: Partial<V2RunInput> = {}) {
  const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const context = {
    traceId: "trace", runId: "v2-run", sessionId: "session", timezone: "Asia/Shanghai", attachments: [], idempotencyKey: "run",
    ...overrides.context,
  };
  const input: V2RunInput = {
    requestId: "v2-run", sessionId: "session", scope: "tenant-owner", userText: "改写周报", timezone: context.timezone,
    context, authorize: async () => undefined,
    model: { model: faux.getModel(), provider: "faux", modelId: "faux", streamFn: models.streamSimple.bind(models) },
    tools: await createV2Capabilities({ fixedSkills: adapters }, context, new AbortController().signal),
    ...overrides,
  };
  return input;
}

function lastResult(context: Context) {
  const result = context.messages.filter(message => message.role === "toolResult").at(-1);
  if (result?.role !== "toolResult") throw new Error("expected tool result");
  const wire = result.content.flatMap(item => item.type === "text" ? [item.text] : []).join("");
  const envelope = JSON.parse(wire) as { status: string; truncated?: boolean; text: string };
  return { envelope, wire, error: result.isError };
}

function lastPage(context: Context) {
  const { envelope } = lastResult(context);
  return JSON.parse(envelope.text) as {
    kind: string;
    range: [number, number];
    complete: boolean;
    text?: string;
    continuation?: string;
    directoryContinuation?: string;
    resources?: Array<{ id: string; name: string }>;
    items?: Array<{ id: string; name: string }>;
  };
}

describe("V2 fixed skill delivery", () => {
  const rewrite = "请把这封客服回信改得自然一点：退回39元，预计8月19日到账，运费不退。";
  const unsupported = "我们会做什么\n您好，您的退款已受理。如到账时间有变化，我们会再与您联系。";

  it("corrects unsupported service claims once without replaying tools or releasing a draft", async () => {
    const adapter = fixtures();
    const corrected = "我们会做什么\n将退回39元，预计8月19日到账。运费不退。";
    const input = await setup(adapter, [
      call("load_skill", toolArgs), answer(unsupported),
      context => {
        expect(context.tools ?? []).toEqual([]);
        expect(context.messages.at(-1)?.content).toContain("source text");
        return answer(corrected);
      },
    ], { userText: rewrite });
    const result = await new DelegateAgentV2().run(input);
    expect(result).toMatchObject({ status: "completed", text: corrected, modelCalls: 3 });
    expect(adapter.load).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result)).not.toContain("已受理");
  });

  it.each([
    [rewrite, "已受理您的退款。"],
    [rewrite, "我们已为您办理退款。"],
    ["请润色：申请已受理。", "申请已办理。"],
    ["改写：超期不再受理了。", "材料已经受理。"],
    ["润色：超期不予受理了。", "材料受理了。"],
    ["润色：超期不受理。", "超期无法受理了，但这份材料受理了。"],
    ["请润色：申请尚未受理，我们不会主动与您联系。", "我们将主动与您联系。"],
    ["Rewrite the reply: Your request is pending.", "Your request has been approved."],
    ["Polish this note: Please check back later.", "We'll get back to you."],
  ])("withholds repeated unsupported statements in %s", async (userText, bad) => {
    const input = await setup(fixtures(), [answer(bad), answer(bad)], { userText, selectedSkill: identity });
    const result = await new DelegateAgentV2().run(input);
    expect(result).toMatchObject({ status: "failed", error: "invalid_result", modelCalls: 2 });
    expect(result.text).not.toContain(bad);
  });

  it.each([
    ["润色：申请已受理，我们会再与您联系。", "申请已经受理，我们将联系您。"],
    ["润色：材料受理了。", "您的材料已受理。"],
    ["润色：已办理登记。", "已经为您办理登记。"],
    ["润色：尚未办理。", "还没有办理。"],
    ["帮我改写：我们不会再与您联系。", "我们不会再与您联系。"],
    ["Rewrite this: We'll contact you.", "We will get back to you."],
    ["查询申请进度", "申请已受理。"],
  ])("keeps supported statements and unrelated tasks in %s", async (userText, text) => {
    const input = await setup(fixtures(), [answer(text)], { userText, selectedSkill: identity });
    expect(await new DelegateAgentV2().run(input)).toMatchObject({ status: "completed", text, modelCalls: 1 });
  });

  it.each(["不再", "不予", "无法", "没法", "没有", "未予", "不能再", "不会再"])(
    "delivers a negative deadline reminder without correction: %s受理了",
    async negation => {
      const userText = "按截止提醒的场景，把下文改得自然一点：本轮27份材料请于6月18日16:30前提交，超期不受理。";
      const text = `请在以下时间前完成\n本轮27份材料，请在6月18日16:30前提交，超期${negation}受理了。`;
      const input = await setup(fixtures(), [answer(text)], { userText, selectedSkill: identity });
      expect(await new DelegateAgentV2().run(input)).toMatchObject({ status: "completed", text, modelCalls: 1 });
    },
  );

  it("does not apply rewrite checks to a shortlist alone", async () => {
    const input = await setup(fixtures(), [answer(unsupported)], { userText: rewrite });
    expect(await new DelegateAgentV2().run(input)).toMatchObject({ status: "completed", text: unsupported, modelCalls: 1 });
  });

  it("will not replay tools on the answer-only correction", async () => {
    const adapter = fixtures();
    const input = await setup(adapter, [answer(unsupported), call("load_skill", toolArgs)], { userText: rewrite, selectedSkill: identity });
    const result = await new DelegateAgentV2().run(input);
    expect(result).toMatchObject({ status: "failed", error: "invalid_result", modelCalls: 2 });
    expect(adapter.load).toHaveBeenCalledTimes(1);
    expect(result.text).not.toContain("已受理");
  });

  it("rechecks permission before sending a draft back for correction", async () => {
    let allowed = true;
    const adapter = fixtures({ authorize: vi.fn(async () => allowed) });
    const input = await setup(adapter, [() => { allowed = false; return answer(unsupported); }], { userText: rewrite, selectedSkill: identity });
    const result = await new DelegateAgentV2().run(input);
    expect(result).toMatchObject({ status: "failed", error: "permission_denied", modelCalls: 1 });
    expect(result.text).not.toContain("已受理");
  });

  it("does not release a bad draft or exceed a depleted correction budget", async () => {
    const input = await setup(fixtures(), [call("load_skill", toolArgs), answer(unsupported)], { userText: rewrite, budget: { modelTurns: 2 } });
    const result = await new DelegateAgentV2().run(input);
    expect(result).toMatchObject({ status: "failed", error: "invalid_result", modelCalls: 2 });
    expect(result.text).not.toContain("已受理");
  });

  it("records a failed provider HTTP status without provider text or a retry", async () => {
    const adapter = fixtures({ discover: vi.fn(async () => ({ items: [], status: "complete" as const })) });
    const input = await setup(adapter, [fauxAssistantMessage("", { stopReason: "error", errorMessage: "sensitive-provider-body" })],
      { userText: "Extract only the dates: May 8 and May 10." });
    const underlying = input.model.streamFn;
    input.model.createObservedStreamFn = (observe, beforeRequest) => async (model, context, options) => {
      await beforeRequest?.();
      observe({ type: "start", logicalCallId: "hidden", attempt: 1, timeoutMs: 30000 });
      observe({ type: "end", logicalCallId: "hidden", attempt: 1, status: "error", httpStatus: 429, error: "sensitive-provider-body" });
      return underlying(model, context, options);
    };
    const result = await new DelegateAgentV2().run(input);
    expect(result).toMatchObject({ status: "failed", error: "model_failed", modelCalls: 1 });
    expect(result.spans).toContainEqual(expect.objectContaining({ module: "model", status: "error", resultRef: "http:429",
      transport: expect.objectContaining({ guardMs: expect.any(Number), fetchStartOffsetMs: expect.any(Number) }) }));
    expect(JSON.stringify(result)).not.toContain("sensitive-provider-body");
  });

  it.each([false, true])("keeps the loader through the last UTF-8 body and directory page, explicit=%s", async explicit => {
    const limit = 1350;
    const instructions = '润色“好吗”\\保持原意。\n\n'.repeat(64) + "【正文尾端】" + layeredBody;
    const resource = '保留金额 "1280" 与日期。\n\n'.repeat(83) + "【末段独有规则】";
    const seen: Record<string, string> = {};
    let resourceId: string | undefined;
    const next: Responses[number] = context => {
      const wire = lastResult(context);
      expect(Buffer.byteLength(wire.wire)).toBeLessThanOrEqual(limit);
      expect(wire.envelope.truncated).toBe(false);
      expect(context.systemPrompt).toContain("one ready-to-use revision");
      const page = lastPage(context);
      if (page.kind !== "directory") {
        const prefix = seen[page.kind] ?? "";
        expect(page.range[0]).toBe(Buffer.byteLength(prefix));
        seen[page.kind] = prefix + page.text;
        expect(page.range[1]).toBe(Buffer.byteLength(seen[page.kind]!));
      }
      const more = page.kind !== "resource" && (page.continuation ?? page.directoryContinuation);
      expect(context.tools?.some(tool => tool.name === "load_skill")).toBe(!explicit || !!more);
      if (page.kind === "directory") resourceId ??= page.items?.find(item => item.name === guide.name)?.id;
      if (more) return call("load_skill", { ...toolArgs, continuation: more });
      if (page.kind === "directory") return call("read_skill_resource", { resourceId });
      return page.complete ? answer() : call("read_skill_resource", { resourceId, continuation: page.continuation });
    };
    const adapter = fixtures({
      load: vi.fn(async () => ({ descriptor, contentDigest: identity.contentDigest, instructions, resources: [guide, unused,
        ...Array.from({ length: 20 }, (_, index) => ({
          id: `reference-${index}`, name: `references/长说明${index}.md`, sizeBytes: 150,
        })),
      ] })),
      readResource: vi.fn(async () => ({ text: resource })),
    });
    const pages = Array.from({ length: 24 }, () => next);
    const input = await setup(adapter, explicit ? pages : [call("load_skill", toolArgs), ...pages], {
      ...(explicit ? { selectedSkill: identity } : {}),
      budget: { toolOutputBytes: limit, modelTurns: 26, toolCalls: 25, attempts: 52, contextBytes: 64000 },
    });
    const result = await new DelegateAgentV2().run(input);
    expect(result.status).toBe("completed");
    expect(seen).toEqual({ instructions, resource });
    expect(result.deliveredSkillContent?.filter(row => row.kind === "directory").length).toBeGreaterThan(1);
    expect(result.deliveredSkillContent?.filter(row => row.kind === "instructions").length).toBeGreaterThan(1);
    expect(result.deliveredSkillContent?.at(-1)).toMatchObject({ kind: "resource", resourceId: guide.id, endByte: Buffer.byteLength(resource), complete: true });
    expect(vi.mocked(adapter.readResource).mock.calls.every(([args]) => args.resourceId === guide.id)).toBe(true);
  });

  it("delivers only the authorized shortlist on the first automatic model request and leaves loading optional", async () => {
    const adapter = fixtures();
    const input = await setup(adapter, [context => {
      const result = lastResult(context);
      expect(context.systemPrompt).not.toContain("one ready-to-use revision");
      expect(result.wire).not.toContain(body);
      expect(JSON.parse(result.envelope.text)).toMatchObject({ kind: "candidates", items: [{ id: descriptor.id }] });
      return answer("本轮无需使用该技能。");
    }]);
    const result = await new DelegateAgentV2().run(input);
    expect(result.skillDiscovery).toBe("matched");
    expect(adapter.discover).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ query: input.userText }));
    expect(adapter.load).not.toHaveBeenCalled();
    expect(result.deliveredSkillContent).toBeUndefined();
  });

  it("keeps knowledge trial references out of the skill query and system instructions", async () => {
    const adapter = fixtures();
    const trialReference = "FAQ: Use CSV or rewrite";
    const input = await setup(adapter, [context => {
      expect(context.systemPrompt).not.toContain(trialReference);
      expect(JSON.stringify(context.messages.filter(m => m.role === "user"))).toContain(trialReference);
      return answer("12月18日");
    }], { userText: "订单日期？", trialReference });
    expect((await new DelegateAgentV2().run(input)).status).toBe("completed");
    expect(adapter.discover).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ query: input.userText }));
  });

  it("does not offer a model a load tool after a complete empty lookup", async () => {
    const adapter = fixtures({ discover: vi.fn(async () => ({ items: [], status: "complete" as const })) });
    let names: string[] | undefined;
    const input = await setup(adapter, [context => {
      names = context.tools?.map(tool => tool.name);
      return answer("12月18日");
    }], { userText: "只提取日期，不要改写：12月18日" });
    const result = await new DelegateAgentV2().run(input);
    expect(result.status).toBe("completed");
    expect(result.skillDiscovery).toBe("no_match");
    expect(names).toBeDefined();
    expect(names?.filter(name => name.includes("skill"))).toEqual([]);
    expect(adapter.load).not.toHaveBeenCalled();
  });

  it("does not let model query changes override an explicit negative task or authorize direct loading", async () => {
    const negative = "只提取日期，不要改写";
    const discover = vi.fn(async ({ query }) => ({
      items: query === negative ? [] : [{ ...descriptor, contentDigest: identity.contentDigest }], status: "partial" as const,
    }));
    const adapter = fixtures({ discover });
    const input = await setup(adapter, [
      context => {
        expect(JSON.parse(lastResult(context).envelope.text)).toMatchObject({ items: [] });
        return call("discover_skills", { query: "润色改写" });
      },
      context => {
        expect(JSON.parse(lastResult(context).envelope.text)).toMatchObject({ items: [] });
        return call("load_skill", toolArgs);
      },
      answer(),
    ], { userText: negative });
    const result = await new DelegateAgentV2().run(input);
    expect(discover.mock.calls.map(([request]) => request.query)).toEqual([negative, negative]);
    expect(result.skillDiscovery).toBe("partial");
    expect(result.skillDeliveryIssue).toBe("permission_denied");
    expect(result.deliveredSkillContent).toBeUndefined();
    expect(adapter.load).not.toHaveBeenCalled();
  });

  it("hides the completed loader for an empty directory, including subsequent tool discovery", async () => {
    const adapter = fixtures({ load: vi.fn(async () => ({ descriptor, contentDigest: identity.contentDigest, instructions: body, resources: [] })) });
    const advertised: string[][] = [];
    const input = await setup(adapter, [
      context => {
        advertised.push(context.tools!.map(tool => tool.name));
        return call("discover_tools", { query: "load_skill" });
      },
      context => {
        advertised.push(JSON.parse(lastResult(context).envelope.text).enabledToolNames, context.tools!.map(tool => tool.name));
        return answer();
      },
    ], { selectedSkill: identity, budget: { directTools: 1 } });
    const result = await new DelegateAgentV2().run(input);
    expect(result.status).toBe("completed");
    expect(advertised).toHaveLength(3);
    for (const tools of advertised) {
      expect(tools).not.toContain("load_skill");
      expect(tools).not.toContain("read_skill_resource");
    }
  });

  it("offers no file lookup for a body-only skill, even when its text mentions guides", async () => {
    const adapter = fixtures({ load: async () => ({ descriptor, contentDigest: identity.contentDigest,
      instructions: "Read the matching package guide when available.", resources: [] }) });
    const input = await setup(adapter, [context => {
      expect(context.tools?.map(t => t.name)).not.toContain("read_skill_resource");
      expect(context.systemPrompt).not.toContain("read every resource marked required");
      expect(context.systemPrompt).toContain("no attached resources");
      return answer();
    }], { selectedSkill: identity });
    expect((await new DelegateAgentV2().run(input)).status).toBe("completed");
    expect(adapter.readResource).not.toHaveBeenCalled();
  });

  it("still denies unlisted handles when the selected skill has no files", async () => {
    const adapter = fixtures({ load: async () => ({ descriptor, contentDigest: identity.contentDigest, instructions: body, resources: [] }) });
    const input = await setup(adapter, [call("read_skill_resource", { resourceId: "r_000000000000" })], { selectedSkill: identity });
    expect((await new DelegateAgentV2().run(input)).skillDeliveryIssue).toBe("permission_denied");
    expect(adapter.readResource).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps optional guides available without directing a search, explicit=%s", async explicit => {
    const adapter = fixtures();
    const check: Responses[number] = context => {
      expect(context.tools?.some(t => t.name === "read_skill_resource")).toBe(true);
      expect(context.systemPrompt).toContain("Keep the original structure");
      expect(context.systemPrompt).toContain("Do not browse");
      expect(context.systemPrompt).not.toContain("no attached resources");
      return answer("仅开放十个名额。");
    };
    const input = await setup(adapter, explicit ? [check] : [call("load_skill", toolArgs), check],
      { userText: "帮我润色：仅开放十个名额。", ...(explicit ? { selectedSkill: identity } : {}) });
    expect((await new DelegateAgentV2().run(input)).status).toBe("completed");
    expect(adapter.readResource).not.toHaveBeenCalled();
  });

  it("still rejects an unsolicited continuation after explicit delivery", async () => {
    const adapter = fixtures();
    const input = await setup(adapter, [call("load_skill", { ...toolArgs, continuation: "not-issued" }), answer()],
      { selectedSkill: identity });
    const result = await new DelegateAgentV2().run(input);
    expect(result.skillDeliveryIssue).toBe("permission_denied");
    expect(adapter.load).toHaveBeenCalledTimes(1);
  });

  it("preloads the selected exact version before the first model request and skips an initial duplicate", async () => {
    const adapter = fixtures();
    const input = await setup(adapter, [
      context => {
        expect(context.systemPrompt).toContain("Preserve time boundaries");
        expect(lastPage(context)).toMatchObject({ kind: "instructions", text: body });
        return call("load_skill", toolArgs);
      },
      context => {
        expect(lastPage(context)).toMatchObject({ status: "already_loaded" });
        return answer();
      },
    ], { selectedSkill: identity });
    const result = await new DelegateAgentV2().run(input);
    expect(result.status).toBe("completed");
    expect(adapter.load).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(toolArgs));
    expect(result.deliveredSkillContent).toEqual([
      expect.objectContaining({ ...identity, kind: "instructions", complete: true }),
      expect.objectContaining({ ...identity, kind: "directory", complete: true }),
    ]);
  });

  it("lists opaque resource IDs alongside small selected instructions and allows the required guide on the next turn", async () => {
    const adapter = fixtures({ load: async () => ({ descriptor, contentDigest: identity.contentDigest,
      instructions: body, resources: [{ ...guide, required: true }, unused] }) });
    const input = await setup(adapter, [
      context => {
        const page = lastPage(context);
        expect(context.tools?.some(tool => tool.name === "load_skill")).toBe(false);
        expect(context.systemPrompt).toContain("read every resource marked required");
        expect(page.resources?.[0]).toMatchObject({ name: guide.name, required: true });
        expect(page.resources?.[1]).not.toHaveProperty("required");
        const resourceId = page.resources?.find(entry => entry.name === guide.name)?.id;
        expect(resourceId).toMatch(/^r_[0-9a-f]{12}$/u);
        expect(lastResult(context).wire).not.toContain(identity.contentDigest);
        expect(page.directoryContinuation).toBeUndefined();
        return call("read_skill_resource", { resourceId });
      },
      context => {
        expect(context.tools?.some(tool => tool.name === "load_skill")).toBe(false);
        expect(context.tools?.some(tool => tool.name === "read_skill_resource")).toBe(true);
        expect(lastPage(context)).toMatchObject({ kind: "resource", text: '末段采用“先结论后依据”。' });
        return answer();
      },
    ], { selectedSkill: identity });
    const result = await new DelegateAgentV2().run(input);
    expect(result.status).toBe("completed");
    expect(result.deliveredSkillContent?.map(item => item.kind)).toEqual(["instructions", "directory", "resource"]);
    expect(adapter.readResource).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ resourceId: guide.id }));
  });

  it("activates handles only at dispatch and binds them to the authorized run, version and page", async () => {
    let allowed = true;
    const adapter = fixtures({ authorize: vi.fn(async () => allowed),
      readResource: vi.fn(async () => ({ text: "长文".repeat(900) })) });
    const { tools, context } = await setup(adapter, []);
    const tool = (name: string) => tools.find(item => item.name === name)!;
    const signal = new AbortController().signal;
    const loaded = await tool("load_skill").execute("load", toolArgs, signal, context, { selectedSkill: identity, toolOutputBytes: 1300 });
    const [first, second] = JSON.parse(loaded.text).resources;
    const read = (args: Record<string, unknown>, ctx = context, target = identity) =>
      tool("read_skill_resource").execute("read", args, signal, ctx, { selectedSkill: target, toolOutputBytes: 1300 });
    const params = { resourceId: first.id };
    await expect(read(params)).rejects.toThrow("permission_denied");
    loaded.skillDelivery!.onDispatch!();
    await expect(read({ resourceId: guide.id })).rejects.toThrow("permission_denied");
    await expect(read({ ...params, version: "2" })).rejects.toThrow("permission_denied");
    await expect(read(params, { ...context, runId: "different" })).rejects.toThrow("permission_denied");
    await expect(read(params, context, { ...identity, version: "2" })).rejects.toThrow("permission_denied");
    expect(adapter.readResource).not.toHaveBeenCalled();
    const page = await read(params);
    page.skillDelivery!.onDispatch!();
    const { continuation } = JSON.parse(page.text);
    expect(continuation).toBeTruthy();
    expect(page.skillDelivery!.evidence).toMatchObject({ ...identity, resourceId: guide.id });
    await expect(read({ resourceId: second.id, continuation })).rejects.toThrow("permission_denied");
    allowed = false;
    await expect(read({ ...params, continuation })).rejects.toThrow("permission_denied");
    expect(adapter.readResource).toHaveBeenCalledTimes(1);
  });

  it.each(["load_skill", "discover_skills"] as const)("withholds %s when revoked after acquisition without delivering evidence", async tool => {
    let granted = true;
    const adapter = fixtures({ authorize: vi.fn(async () => granted) });
    const input = await setup(adapter, [
      call(tool, tool === "load_skill" ? toolArgs : { query: "润色" }),
      context => {
        const result = lastResult(context);
        expect(result.envelope.status).toBe("permission_denied");
        expect(result.error).toBe(true);
        expect(result.wire).not.toContain(body);
        expect(result.wire).not.toContain(descriptor.name);
        return answer();
      },
    ], { authorize: async boundary => { if (boundary === "tool_result") granted = false; } });
    input.tools = input.tools.map(tool => {
      const { fixedSkillDirectory: _skipInitialDirectory, ...manual } = tool;
      return manual;
    });
    const result = await new DelegateAgentV2().run(input);
    expect(result.deliveredSkillContent).toBeUndefined();
    expect(result.skillDeliveryIssue).toBe("permission_denied");
  });

  it.each([body, layeredBody])("blocks serialization retries after revocation, body variant %#", async instructions => {
    let granted = true;
    let attemptedHttp = 0;
    const adapter = fixtures({ authorize: vi.fn(async () => granted),
      load: async () => ({ descriptor, contentDigest: identity.contentDigest, instructions, resources: [guide, unused] }) });
    const input = await setup(adapter, [answer()], { selectedSkill: identity });
    const underlying = input.model.streamFn;
    input.model.createObservedStreamFn = (observe, beforeRequest) => async (model, context, options) => {
      await beforeRequest?.();
      observe({ type: "start", logicalCallId: "hidden", attempt: 1 });
      attemptedHttp++;
      expect(lastPage(context)).toMatchObject({ kind: "instructions", text: instructions });
      granted = false;
      await beforeRequest?.();
      observe({ type: "start", logicalCallId: "hidden", attempt: 2 });
      attemptedHttp++;
      return underlying(model, context, options);
    };
    const result = await new DelegateAgentV2().run(input);
    expect(attemptedHttp).toBe(1);
    expect(result.status).toBe("failed");
    expect(result.error).toBe("permission_denied");
    // Historical fact: the first attempt was allowed. This failed run cannot yield a successful receipt.
    expect(result.deliveredSkillContent).toHaveLength(2);
  });

  it("does not send previous turns when an embedded result was revoked and an assistant may have echoed it", async () => {
    let granted = true;
    const providerRetry = vi.fn(() => answer("unexpected transmission"));
    const input = await setup(fixtures({ authorize: vi.fn(async () => granted) }), [
      context => {
        expect(lastPage(context)).toMatchObject({ text: body });
        granted = false;
        return fauxAssistantMessage(body, { stopReason: "stop" });
      },
      providerRetry,
    ], { selectedSkill: identity, finalFeedback: () => "Confirm the same output." });
    const result = await new DelegateAgentV2().run(input);
    expect(providerRetry).not.toHaveBeenCalled();
    expect(result.status).toBe("failed");
    expect(result.text).not.toContain(body);
  });

  it("does not send external skill tool history without in-run delivery provenance", async () => {
    const send = vi.fn(() => answer());
    const input = await setup(fixtures(), [send], { history: [{
      role: "toolResult", toolName: "load_skill", toolCallId: "external", isError: false, content: [{ type: "text", text: body }],
      timestamp: Date.now(),
    }] });
    const result = await new DelegateAgentV2().run(input);
    expect(send).not.toHaveBeenCalled();
    expect(result.error).toBe("permission_denied");
  });

  it("rejects more pages when the task-wide model budget is exhausted", async () => {
    const adapter = fixtures({ load: vi.fn(async () => ({
      descriptor, contentDigest: identity.contentDigest, instructions: "后续内容不可声称已读。\n\n".repeat(3000), resources: [],
    })) });
    const input = await setup(adapter, [
      context => {
        expect(lastPage(context)).toMatchObject({ kind: "instructions", complete: false });
        return answer("本轮只读取了首段。");
      },
    ], { selectedSkill: identity, budget: { toolOutputBytes: 1400, modelTurns: 2, toolCalls: 1 } });
    const result = await new DelegateAgentV2().run(input);
    expect(result.deliveredSkillContent).toEqual([expect.objectContaining({ kind: "instructions", complete: false })]);
    expect(result.status).toBe("partial");
  });

  it("rejects a continuation issued to another run even if the tool factory is reused", async () => {
    const adapter = fixtures({ load: vi.fn(async () => ({
      descriptor, contentDigest: identity.contentDigest, instructions: "长正文内容。\n\n".repeat(500), resources: [],
    })) });
    let token: string | undefined;
    const first = await setup(adapter, [
      call("load_skill", toolArgs),
      context => { token = lastPage(context).continuation; return answer(); },
    ], { budget: { toolOutputBytes: 1200 } });
    await new DelegateAgentV2().run(first);
    expect(token).toBeTruthy();
    const loadCount = vi.mocked(adapter.load).mock.calls.length;
    const second = await setup(adapter, [call("load_skill", { ...toolArgs, continuation: token }), answer()], {
      requestId: "new-run", context: { ...first.context, runId: "new-run" }, tools: first.tools,
    });
    const result = await new DelegateAgentV2().run(second);
    expect(adapter.load).toHaveBeenCalledTimes(loadCount);
    expect(result.skillDeliveryIssue).toBe("permission_denied");
    expect(result.deliveredSkillContent).toBeUndefined();
  });

  it("keeps raw content out of local traces even when the model echoes it in the output", async () => {
    const directory = mkdtempSync(join(tmpdir(), "skill-v2-trace-"));
    vi.stubEnv("DELEGATE_LOCAL_TRACE_ENABLED", "1");
    vi.stubEnv("DELEGATE_LOCAL_TRACE_DIR", directory);
    try {
      const input = await setup(fixtures(), [call("load_skill", toolArgs), () => answer(body)]);
      const result = await withLocalTrace("worker", {}, () => new DelegateAgentV2().run(input));
      expect(result.text).toBe(body);
      const records = readFileSync(join(directory, readdirSync(directory)[0]!), "utf8");
      expect(records).not.toContain(body);
      expect(records).not.toContain(input.userText);
      expect(records).toContain("skillContentRedacted");
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
