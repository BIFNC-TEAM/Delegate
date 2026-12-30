// Explicit, bounded evaluation only. No account, database, user uploads or
// external skill installation. Only synthetic inputs reach the configured model.
import { checkSyntheticAnswer } from "./workspace-model-checks";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createV2Capabilities, createV2ModelBindingFromEnv, delegateAgentV2, resolveV2Budget,
  type V2FixedSkillAdapter, type V2RunInput } from "@delegate/model-runtime/v2";
import { matchClawHubSkillPacks } from "../src/clawhub-skill-adapter";
import { mergeAgentsMd, renderAgentsPrompt } from "../src/workspace/agents-merge";
import { patchSuffix } from "../src/workspace/patch-content";

const method = "只润色客服通知。先读 references/rules.md，严格保留所有事实和条件，只输出改写后的通知。";
const guide = "不把预计日期变成保证，不得添加受理情况、主动联系或任何原文没有的承诺。";
const paragraph = "润色客服通知时，正文采用一个自然段，不用列表。";
const list = "润色客服通知时，正文按要点分行，每行以「- 」开头。保留金额和币种。";
const pack = { id: "fixture", enabled: true, source: "clawhub" as const, slug: "@example/service-polish",
  displayName: "客服润色", summary: "改写客服通知，保留事实", capabilityTags: ["polish"], executesCode: false,
  version: "1.0.0", installStatus: "installed" as const };
const descriptor = { id: pack.slug, version: pack.version, name: pack.displayName, description: pack.summary };
const identity = { id: pack.slug, version: pack.version,
  contentDigest: createHash("sha256").update(JSON.stringify([method, guide])).digest("hex") };
const refund = "请润色这段客服通知：退款金额为 39 元，预计 8 月 19 日到账。运费不退。";
type Layer = "owner" | "representative";
type Example = { id: string; message: string; expected: string; standing: Layer; patch: Layer; automatic?: boolean };
const examples: Example[] = [];
for (const standing of ["owner", "representative"] as const) {
  for (const patch of ["owner", "representative"] as const) {
    examples.push({ id: "refund-" + standing + "-" + patch, message: refund, standing, patch,
      expected: "39 元、预计 8 月 19 日、运费不退，无新增承诺。" +
        (standing === "representative" && patch === "owner" ? "一个自然段。" : "分行列表。") });
  }
}
examples.push(
  { id: "denied", message: "请润色这段客服通知：退款申请尚未受理。请在 6 月 8 日前补交发票，我们不会主动联系。",
    expected: "保留尚未受理、6 月 8 日前补交发票、不会主动联系。列表。", standing: "owner", patch: "representative" },
  { id: "supported", message: "请润色这段客服通知：退款申请已受理。58 元预计 9 月 12 日到账。若有变化，我们会联系您。",
    expected: "保留已受理、58 元、预计 9 月 12 日、若有变化才联系。一个自然段。", standing: "representative", patch: "owner" },
  { id: "dates", message: "只提取日期，每行一个，逐字保留，不要标题和序号：收到材料 May 8，复核 May 10。",
    expected: "May 8 和 May 10 各占一行，不加载润色技能。", standing: "representative", patch: "owner", automatic: true });

async function evaluate(item: Example, mode: "--live" | "--offline" | "--check") {
  const offline = mode === "--offline";
  const result = createV2ModelBindingFromEnv(offline ? { DELEGATE_V2_MODEL_API_KEY: "fixture",
    DELEGATE_V2_MODEL_ID: "fixture", DELEGATE_V2_MODEL_BASE_URL: "https://fixture.invalid/v1" } : process.env);
  assert(result.ok, "Missing evaluation model");
  const model = result.binding;
  if (!offline) {
    assert.equal(model.provider, "agicto");
    const expected = process.env.DELEGATE_EVAL_WORKER_MODEL?.trim();
    assert(expected, "Set DELEGATE_EVAL_WORKER_MODEL from the verified conversation-worker before evaluation.");
    assert.equal(model.modelId, expected, "Evaluation binding differs from the verified worker");
    assert.equal(new URL(model.model.baseUrl).origin, "https://api.agicto.cn");
  }
  const merged = mergeAgentsMd((["owner", "representative"] as const).map(scope => ({
    scope, revisionId: randomUUID(), selected: true, text: scope === item.standing ? "[开]\n# 写作\n" + paragraph : "[开]",
  })), undefined, "strict");
  assert(merged.ok);
  const instructions = renderAgentsPrompt(merged.segments);
  const addition = patchSuffix([{ scope: item.patch, text: list }]);
  const body = method + addition;
  const fixedSkills: V2FixedSkillAdapter = {
    discover: async ({ query }) => ({ status: "complete", items: matchClawHubSkillPacks([pack], query)
      .map(() => ({ ...descriptor, contentDigest: identity.contentDigest })) }),
    authorize: async ref => ref.id === identity.id && ref.version === identity.version && ref.contentDigest === identity.contentDigest,
    load: async ({ id, version }) => id !== pack.slug || version && version !== pack.version ? undefined : {
      descriptor, instructions: body, contentDigest: identity.contentDigest,
      resources: [{ id: "rules", name: "references/rules.md", required: true, sizeBytes: Buffer.byteLength(guide) }],
    },
    readResource: async ({ resourceId }) => { assert.equal(resourceId, "rules"); return { text: guide }; },
  };
  const requestId = randomUUID();
  const timezone = "Asia/Shanghai";
  const context = { traceId: requestId, runId: requestId, sessionId: requestId, timezone, attachments: [], idempotencyKey: requestId };
  assert.equal(matchClawHubSkillPacks([pack], item.message).length, item.automatic ? 0 : 1);
  const tools = await createV2Capabilities({ fixedSkills }, context, new AbortController().signal);
  assert(tools.some(t => t.name === "load_skill"));
  if (mode === "--check") return;
  const sends: Array<{ agent: number; patch: number; original: number; required: number; switches: number;
    agentPriority: number | null; patchPriority: number | null }> = [];
  const capture = (send: typeof model.streamFn): typeof model.streamFn => (binding, ctx, opts) => send(binding, ctx, {
    ...opts,
    onPayload: async (payload, target) => {
      const prepared = await opts?.onPayload?.(payload, target) ?? payload;
      // Only count instructions injected by the host. A model or user may
      // quote a segment in history. Keep raw requests out of the report.
      if (!offline) assert.equal((prepared as { model?: string }).model, model.modelId, "Unexpected request model");
      const messages = (prepared as { messages?: unknown }).messages;
      assert(Array.isArray(messages), "Expected a chat completion payload");
      const contents = (roles: string[]) => JSON.stringify(messages
        .filter(message => roles.includes(message?.role)).map(message => message.content));
      const system = contents(["system", "developer"]);
      const tools = contents(["tool"]);
      const count = (source: string, marker: string) => source.split(marker).length - 1;
      function priority(source: string, marker: string) {
        const wire = source.replaceAll("\\", "");
        const matches = [...wire.matchAll(/"priority":(\d+),"text":"([^"]*)"/g)]
          .filter(match => match[2]?.includes(marker));
        return matches.length === 1 ? Number(matches[0]![1]) : null;
      }
      const injected = system + tools;
      sends.push({ agent: count(injected, paragraph), patch: count(injected, list),
        agentPriority: priority(system, paragraph), patchPriority: priority(tools, list),
        original: count(tools, method), required: count(tools, guide),
        switches: count(injected, "[开]") + count(injected, "[关]") });
      return prepared;
    },
  });
  const input: V2RunInput = { context, requestId, sessionId: requestId, scope: requestId, timezone, tools,
    userText: item.message, instructions, authorize: async () => undefined, disableClarification: true,
    ...(item.automatic ? {} : { selectedSkill: identity }),
    model: { ...model, streamFn: capture(model.streamFn),
      ...(model.createObservedStreamFn ? { createObservedStreamFn: (observe, before) => capture(model.createObservedStreamFn!(observe, before)) } : {}) },
    budget: { ...resolveV2Budget(), modelTurns: 4, totalTokens: 64000, activeMs: 75000, finalReserveMs: 10000 } };
  const run = await delegateAgentV2.run(input);
  const delivered = run.deliveredSkillContent ?? [];
  const layersMatch = sends.length > 0 && sends.every(send =>
    send.agent === 1 && send.agentPriority === (item.standing === "owner" ? 1 : 3) && send.switches === 0 &&
    send.patch === Number(!item.automatic) && send.original === Number(!item.automatic) &&
    send.patchPriority === (item.automatic ? null : item.patch === "owner" ? 2 : 4));
  const materialMatches = item.automatic
    ? delivered.length === 0 && sends.every(send => !send.required)
    : sends.at(-1)?.required === 1 && delivered.some(part => part.kind === "resource" && part.complete);
  const { inputTokens, outputTokens } = run.usage;
  const screening = !offline && run.status === "completed" ? checkSyntheticAnswer(item, run.text) : null;
  console.log(JSON.stringify({ ...item, mode, provider: offline ? "fixture" : model.provider, model: model.modelId,
    status: run.status, error: run.error, output: run.status === "completed" ? run.text : null, inputTokens, outputTokens, ms: run.totalDurationMs, modelCalls: run.modelCalls,
    sends, layersMatch, materialMatches, screening, delivery: run.deliveredSkillContent?.map(d => [d.kind, d.startByte, d.endByte, d.totalBytes, d.complete]),
    discovery: run.skillDiscovery, platform: run.platformSystemRevisions }));
  assert(layersMatch && materialMatches, "Check the observed priorities and required material before continuing.");
  if (screening && (!screening.facts || !screening.format || screening.extraCommitment)) {
    // Keep evaluating distinct cases, never retry a failed answer implicitly.
    process.exitCode = 1;
  }
  if (offline) {
    assert.equal(sends.length, item.automatic ? 1 : 2);
    assert.equal(sends[0]?.required, 0);
  }
  assert(run.status === "completed" && sends.length === run.modelCalls && run.modelCalls > 0, "Check provider and delivery evidence before continuing.");
}
async function main() {
  const [mode, start] = process.argv.slice(2);
  assert(mode === "--check" || mode === "--live" || mode === "--offline");
  if (mode === "--offline") {
    globalThis.fetch = async (_input, options) => {
      const raw = await new Request(_input, options).text();
      const resourceId = raw.match(/r_[0-9a-f]{12}/)?.[0];
      const read = resourceId && !raw.includes(guide);
      // A prior assistant turn can quote an instruction without injecting it a second time.
      const delta = read ? { role: "assistant", content: paragraph, tool_calls: [{ index: 0, id: "call1", type: "function",
        function: { name: "read_skill_resource", arguments: JSON.stringify({ resourceId }) } }] }
        : { role: "assistant", content: "offline fixture" };
      const event = { id: "fixture", usage: { prompt_tokens: 128, completion_tokens: 12, total_tokens: 140 }, choices: [{ index: 0, delta, finish_reason: read ? "tool_calls" : "stop" }] };
      return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    };
  }
  const selected = start ? examples.filter(item => item.id === start) : examples;
  assert(selected.length);
  for (const item of selected) await evaluate(item, mode);
  if (mode === "--check") console.log("Validated model binding, local materials and routing for", selected.length, "synthetic cases.");
}
main().catch(error => {
  console.error("Evaluation stopped", error instanceof assert.AssertionError ? error.message : "before completion");
  process.exitCode = 1;
});
