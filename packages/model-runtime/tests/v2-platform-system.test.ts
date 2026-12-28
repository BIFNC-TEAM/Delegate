import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { withLocalTrace } from "@delegate/runtime/local-trace";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createV2ModelBindingFromEnv, DelegateAgentV2, readPlatformSystemPrompt, V2Error,
  V2_REFERENCE_SYSTEM_PROMPT, V2_SYSTEM_PROMPT, type V2RunInput,
} from "../src/v2";

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "platform-system-"));
  vi.stubEnv("DELEGATE_PLATFORM_SYSTEM_DIR", directory);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

// Match the deployment format independently of the loader. Rollbacks also get a new activation.
function activate(id: number, marker: string, base = V2_SYSTEM_PROMPT) {
  const content = marker + "\n" + base;
  const revision = createHash("sha256").update(id + "\n" + content).digest("hex");
  writeFileSync(join(directory, "next"), `<!-- delegate-system-v1 ${id} ${revision} -->\n${content}`);
  renameSync(join(directory, "next"), join(directory, "SYSTEM.md"));
  return revision;
}
function request(extra: Partial<V2RunInput> = {}): V2RunInput {
  const model = createV2ModelBindingFromEnv({
    DELEGATE_V2_MODEL_BASE_URL: "https://fixture.invalid/v1", DELEGATE_V2_MODEL_ID: "fixture",
    DELEGATE_V2_MODEL_API_KEY: "fixture",
  });
  if (!model.ok) throw Error(model.reason);
  return {
    requestId: "request", sessionId: "chat", scope: "scope", userText: "Hello", timezone: "UTC",
    context: { traceId: "trace", runId: "request", sessionId: "chat", timezone: "UTC", attachments: [], idempotencyKey: "request" },
    authorize: async () => undefined, model: model.binding, tools: [], ...extra,
  };
}
function response(toolCall?: number, content = "ok") {
  const delta = toolCall ? { role: "assistant", tool_calls: [{
    index: 0, id: "call" + toolCall, type: "function", function: { name: "lookup", arguments: JSON.stringify({ n: toolCall }) },
  }] } : { role: "assistant", content };
  const event = { id: "fixture", choices: [{ index: 0, delta, finish_reason: toolCall ? "tool_calls" : "stop" }] };
  return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

it("replaces SYSTEM.md after each tool, including rollback, without changing the pinned instructions", async () => {
  const revisions = [activate(1, "POLICY_A")];
  const bodies: string[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(String(init.body));
    return response(bodies.length < 3 ? bodies.length : undefined);
  });
  const result = await new DelegateAgentV2().run(request({
    instructions: "FIXED_WORKSPACE", citationSourceNumber: async () => "1",
    tools: [{ name: "lookup", label: "lookup", category: "knowledge", effect: "read", description: "lookup",
      parameters: Type.Object({ n: Type.Number() }), execute: async (_call, { n }) => {
        revisions.push(activate(n + 1, n === 1 ? "POLICY_B" : "POLICY_A"));
        return { text: "result " + n };
      } }],
  }));
  expect(result.status).toBe("completed");
  expect(bodies).toHaveLength(3);
  for (const [index, body] of bodies.entries()) {
    const messages = JSON.parse(body).messages;
    expect(messages[0].content).toContain(V2_REFERENCE_SYSTEM_PROMPT);
    expect(body.match(/POLICY_[AB]/g)).toEqual([index === 1 ? "POLICY_B" : "POLICY_A"]);
    expect(body.match(/FIXED_WORKSPACE/g)).toHaveLength(1);
    expect(body).not.toContain("delegate-system-v1");
    expect(body).not.toContain(revisions[index]);
  }
  expect(result.platformSystemRevisions).toEqual(revisions);
  expect(new Set(revisions).size).toBe(3);
  expect(result.spans.filter(span => span.module === "model").map(span => span.platformSystemRevision)).toEqual(revisions);
  expect(JSON.stringify(result)).not.toMatch(/POLICY_|FIXED_WORKSPACE/);
});

it("blocks an unavailable release after a successful request without reusing the previous revision", async () => {
  const send = vi.fn(async () => response());
  vi.stubGlobal("fetch", send);
  const runtime = new DelegateAgentV2();
  activate(1, "A");
  expect((await runtime.run(request())).status).toBe("completed");
  writeFileSync(join(directory, "SYSTEM.md"), "partial");
  const result = await runtime.run(request());
  expect(send).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ status: "failed", error: "context_unavailable", platformSystemRevisions: [] });
});

it("refuses a serialized request when its revision becomes unverifiable before fetch", async () => {
  const send = vi.fn(async () => response());
  vi.stubGlobal("fetch", send);
  activate(1, "A");
  const recordModelUsage = vi.fn();
  const input = request({ recordModelUsage });
  const observed = input.model.createObservedStreamFn!;
  input.model.createObservedStreamFn = (observe, review) => observed(observe, async () => {
    await review?.();
    writeFileSync(join(directory, "SYSTEM.md"), "incomplete");
  });
  const result = await new DelegateAgentV2().run(input);
  expect(send).not.toHaveBeenCalled();
  expect(recordModelUsage).not.toHaveBeenCalled();
  expect(result).toMatchObject({ status: "failed", error: "context_unavailable", platformSystemRevisions: [] });
  expect(result.spans.every(span => span.platformSystemRevision === undefined)).toBe(true);
});

it("keeps protected instructions out of local traces even with no skills and a provider failure", async () => {
  vi.stubEnv("DELEGATE_LOCAL_TRACE_ENABLED", "1");
  vi.stubEnv("DELEGATE_LOCAL_TRACE_DIR", directory);
  activate(1, "PRIVATE_PLATFORM");
  vi.stubGlobal("fetch", async () => Response.json({ error: { message: "PRIVATE_PLATFORM PRIVATE_WORKSPACE" } }, { status: 400 }));
  const result = await withLocalTrace("worker", {}, () => new DelegateAgentV2().run(request({ instructions: "PRIVATE_WORKSPACE" })));
  expect(result.status).toBe("failed");
  const log = readFileSync(join(directory, readdirSync(directory).find(name => name.endsWith(".jsonl"))!), "utf8");
  expect(log).not.toMatch(/PRIVATE_PLATFORM|PRIVATE_WORKSPACE/);
});

it("checks the current release for budgeting, protocol compatibility, and digest integrity", () => {
  expect(() => readPlatformSystemPrompt()).toThrow("context_unavailable");
  const revision = activate(1, "A");
  expect(readPlatformSystemPrompt()).toEqual({ revision, content: "A\n" + V2_SYSTEM_PROMPT });
  expect(readPlatformSystemPrompt(true).content).toContain(V2_REFERENCE_SYSTEM_PROMPT);
  writeFileSync(join(directory, "SYSTEM.md"), readFileSync(join(directory, "SYSTEM.md"), "utf8") + "tampered");
  expect(() => readPlatformSystemPrompt()).toThrow("context_unavailable");
  activate(2, "incompatible", "invalid protocol");
  expect(() => readPlatformSystemPrompt()).toThrow("context_unavailable");
  vi.stubEnv("DELEGATE_PLATFORM_SYSTEM_DIR", "");
  expect(() => readPlatformSystemPrompt()).toThrow("context_unavailable");
  vi.stubEnv("DELEGATE_PLATFORM_SYSTEM_DIR", undefined);
  expect(readPlatformSystemPrompt(true).content).toBe(V2_REFERENCE_SYSTEM_PROMPT);
});

it("uses a fresh cache identity across restarts, workspace changes, and rollback to the same text", async () => {
  const keys: string[] = [];
  const prompts: string[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    prompts.push(JSON.parse(String(init.body)).messages[0].content);
    return response(undefined, prompts.length === 1 ? "<waiting_user>Which?</waiting_user>" : "ok");
  });
  function monitored(extra: Partial<V2RunInput>) {
    const input = request(extra);
    const create = input.model.createObservedStreamFn!;
    input.model.createObservedStreamFn = (observer, beforeRequest) => (model, ctx, options) => {
      keys.push(options!.sessionId!);
      return create(observer, beforeRequest)(model, ctx, options);
    };
    return input;
  }
  const firstRevision = activate(1, "POLICY_A");
  const first = await new DelegateAgentV2().run(monitored({ instructions: "WORKSPACE_1" }));
  expect(first.status).toBe("waiting_user");
  expect(first.platformSystemRevisions).toEqual([firstRevision]);
  expect(JSON.stringify(first.session)).not.toMatch(/POLICY_|WORKSPACE_/);
  const secondRevision = activate(2, "POLICY_B");
  const second = await new DelegateAgentV2().run(monitored({
    instructions: "WORKSPACE_1", session: JSON.parse(JSON.stringify(first.session)),
  }));
  expect(second.platformSystemRevisions).toEqual([secondRevision]);
  expect(prompts[1]).not.toContain("POLICY_A");
  expect(prompts[1]).toContain("POLICY_B");
  activate(3, "POLICY_A");
  await new DelegateAgentV2().run(monitored({ instructions: "WORKSPACE_1" }));
  await new DelegateAgentV2().run(monitored({ instructions: "WORKSPACE_2" }));
  expect(prompts[3]).not.toContain("WORKSPACE_1");
  expect(keys).toHaveLength(4);
  expect(new Set(keys).size).toBe(4);
});

it("does not bypass a tightened authorization boundary after a platform update", async () => {
  const first = activate(1, "POLICY_A");
  const send = vi.fn(async () => response(1));
  vi.stubGlobal("fetch", send);
  let allowed = true;
  const result = await new DelegateAgentV2().run(request({
    authorize: async boundary => { if (boundary === "model" && !allowed) throw new V2Error("permission_denied"); },
    tools: [{ name: "lookup", label: "lookup", category: "knowledge", effect: "read", description: "lookup",
      parameters: Type.Object({ n: Type.Number() }), execute: async () => {
        activate(2, "POLICY_B");
        allowed = false;
        return { text: "result" };
      } }],
  }));
  expect(send).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ status: "failed", error: "permission_denied", platformSystemRevisions: [first] });
});

it("budgets the current release and blocks oversized prompts without truncation", async () => {
  activate(1, "TOO_LONG".repeat(10_000));
  const send = vi.fn(async () => response());
  vi.stubGlobal("fetch", send);
  const result = await new DelegateAgentV2().run(request());
  expect(send).not.toHaveBeenCalled();
  expect(result).toMatchObject({ error: "context_limit", contextLimitReason: "input_too_long", platformSystemRevisions: [] });
});

it("distinguishes a started turn from a prevented send and never debits its projected tokens", async () => {
  const send = vi.fn(async () => response());
  vi.stubGlobal("fetch", send);
  activate(1, "A");
  const recordModelUsage = vi.fn();
  const input = request({ recordModelUsage });
  const observed = input.model.createObservedStreamFn!;
  input.model.createObservedStreamFn = (observe, review) => observed(observe, async () => {
    await review?.();
    activate(2, "B");
  });
  const result = await new DelegateAgentV2().run(input);
  expect(send).not.toHaveBeenCalled();
  expect(recordModelUsage).not.toHaveBeenCalled();
  expect(result).toMatchObject({ error: "context_unavailable", platformSystemRevisions: [], modelCalls: 1,
    usage: { modelTurns: 1, attempts: 1, tokens: 0 } });
});

it("accepts complete staged releases and rejects incompatible, truncated, or nested releases", async () => {
  const { preparePlatformSystemRelease } = await import("../src/v2/platform-system");
  const file = preparePlatformSystemRelease("11", V2_SYSTEM_PROMPT);
  writeFileSync(join(directory, "SYSTEM.md"), file);
  expect(readPlatformSystemPrompt().content).toBe(V2_SYSTEM_PROMPT);
  expect(() => preparePlatformSystemRelease("0", V2_SYSTEM_PROMPT)).toThrow();
  expect(() => preparePlatformSystemRelease("12", "unreadable policy")).toThrow();
  expect(() => preparePlatformSystemRelease("13", file)).toThrow();
  writeFileSync(join(directory, "SYSTEM.md"), file.slice(0, -1));
  expect(() => readPlatformSystemPrompt()).toThrow("context_unavailable");
  writeFileSync(join(directory, "SYSTEM.md"), file.replace("delegate-system-v1", "delegate-system-v2"));
  expect(() => readPlatformSystemPrompt()).toThrow("context_unavailable");
});

it("checks every transport attempt and retains only the revision that was actually sent", async () => {
  const first = activate(1, "POLICY_A");
  const input = request();
  let attempts = 0;
  input.model.createObservedStreamFn = (observe, review) => async () => {
    await review?.();
    observe({ type: "start", logicalCallId: "attempt", attempt: 1 });
    attempts++;
    activate(2, "POLICY_B");
    await review?.();
    observe({ type: "start", logicalCallId: "attempt", attempt: 2 });
    attempts++;
    throw new Error("unexpected_retry");
  };
  const result = await new DelegateAgentV2().run(input);
  expect(attempts).toBe(1);
  expect(result).toMatchObject({ status: "failed", error: "context_unavailable", platformSystemRevisions: [first] });
  expect(result.spans.find(span => span.module === "model")?.platformSystemRevision).toBe(first);
});

it("identifies the effective trial and worker settings without hashing credentials or unused endpoints", async () => {
  activate(7, "RULES");
  vi.stubGlobal("fetch", async () => response());
  const dispatch = async (changes: NodeJS.ProcessEnv) => {
    const env = { DELEGATE_V2_MODEL_BASE_URL: "https://fixture.invalid/v1", DELEGATE_V2_MODEL_ID: "trial",
      DELEGATE_V2_MODEL_API_KEY: "one", ...changes };
    const bound = createV2ModelBindingFromEnv(env);
    if (!bound.ok) throw Error("missing binding");
    const { resolveV2Budget } = await import("../src/v2/config");
    const result = await new DelegateAgentV2().run(request({ model: bound.binding, budget: resolveV2Budget(env) }));
    expect(result.status).toBe("completed");
    return result.modelProfile;
  };
  const trial = await dispatch({});
  expect(trial).toMatch(/^[a-f0-9]{64}$/);
  expect(await dispatch({ DELEGATE_V2_MODEL_API_KEY: "two", DELEGATE_OPENAI_MODEL: "unused" })).toBe(trial);
  for (const change of [{ DELEGATE_V2_MODEL_ID: "worker" }, { DELEGATE_V2_CONTEXT_BYTES: "50000" },
    { DELEGATE_V2_TEMPERATURE: "0.5" }, { DELEGATE_V2_REASONING_PROFILE: "qwen-chat-template" }]) {
    expect(await dispatch(change)).not.toBe(trial);
  }
});
