import { describe, expect, it } from "vitest";
import { planSkillDelivery, readOnlySkillPackage, skillDescriptor } from "../src/skill-package";
import { resolveV2Budget } from "../src/v2/config";
import { createFixedSkillTools } from "../src/v2/skill-tools";

const descriptor = skillDescriptor({ slug: "@example/guide", version: "0.1", displayName: "字节", summary: "Short advice" });
const identity = { id: descriptor.id, version: descriptor.version, contentDigest: "a".repeat(64) };
const name = "policy/规则.toml";

describe("fixed skill package delivery", () => {
  it.each([false, true])("plans the same wire boundaries as real dispatched tools, automatic=%s", async automatic => {
    const instructions = '内容"🦊\\\n'.repeat(67);
    const text = "词语\n\n".repeat(190);
    const other = Array.from({ length: 16 }, (_, n) => ({ path: "guides/" + n + ".md", text: "x", size: 1 }));
    const view = readOnlySkillPackage({ instructions, contentIndex: { required: [name], scenes: {} },
      textResources: [...other, { path: name, text, size: Buffer.byteLength(text) }] });
    const budget = { ...resolveV2Budget({}), toolOutputBytes: 950, modelTurns: 32, toolCalls: 32, attempts: 64 };
    const plan = planSkillDelivery(view, descriptor, automatic, budget);
    expect(plan.pages.some(p => p.kind === "directory")).toBe(true);
    expect(plan.pages.filter(p => p.kind === "resource").length).toBeGreaterThan(1);
    const tools = createFixedSkillTools({
      discover: async () => ({ items: [{ ...descriptor, contentDigest: identity.contentDigest }], status: "complete" }),
      load: async () => ({ descriptor, contentDigest: identity.contentDigest, instructions, resources: view.directory }),
      readResource: async ({ resourceId }) => ({ text: view.read(resourceId)! }),
      authorize: async () => true,
    }, undefined);
    const actual: typeof plan.pages = [];
    const context = { traceId: "t", runId: "r", sessionId: "s", idempotencyKey: "k", timezone: "UTC", attachments: [] };
    async function send(toolName: string, args: object) {
      const result = await tools.find(t => t.name === toolName)!.execute("call", args, new AbortController().signal, context,
        { toolOutputBytes: budget.toolOutputBytes, ...(automatic ? { automaticSkillQuery: "你好" } : { selectedSkill: identity }) });
      result.skillDelivery!.onDispatch!();
      const p = JSON.parse(result.text);
      actual.push({ kind: p.kind, end: p.range?.[1] ?? p.items.length });
      return p;
    }
    if (automatic) await send("discover_skills", { query: "你好" });
    let page = await send("load_skill", { id: identity.id });
    while (page.continuation || page.directoryContinuation) {
      page = await send("load_skill", { id: identity.id, continuation: page.continuation ?? page.directoryContinuation });
    }
    const resourceId = page.items.at(-1).id;
    let delivered = "";
    do {
      page = await send("read_skill_resource", { resourceId, continuation: page.continuation });
      delivered += page.text;
    } while (page.continuation);
    expect(delivered).toEqual(text);
    expect(actual).toEqual(plan.pages);
    const exact = { ...budget, attempts: plan.attempts, toolCalls: actual.length, modelTurns: actual.length, contextBytes: plan.contextBytes };
    expect(planSkillDelivery(view, descriptor, automatic, exact)).toEqual(plan);
    for (const key of ["attempts", "toolCalls", "modelTurns", "contextBytes"] as const) {
      expect(() => planSkillDelivery(view, descriptor, automatic, { ...exact, [key]: exact[key] - 1 })).toThrow("budget_exhausted");
    }
  });

  it("marks conditional resources only for the matching task and reads by ID, never by path", () => {
    const content = { instructions: "draft", contentIndex: { required: [], scenes: { "when:通知": [name] } },
      textResources: [{ path: name, text: "x", size: 1 }] };
    expect(readOnlySkillPackage(content).directory[0]).not.toHaveProperty("required");
    const view = readOnlySkillPackage(content, "请改写通知");
    expect(view.directory[0]?.required).toBe(true);
    expect(view.read(name)).toBeUndefined();
    expect(view.read(view.directory[0]!.id)).toBe("x");
  });
});
