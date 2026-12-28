import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { AgentContextAuthorizationError } from "@delegate/runtime";
import { DelegateAgentV2, createV2Capabilities } from "../../src/v2";
import { observeSkillDenial } from "../../src/v2/skill-denial";
import { readOnlySkillPackage } from "../../src/skill-package";
import { FIXTURE_DIGEST, SKILL_FIXTURE } from "./fixture";
import { TARGET } from "./cases";
import { getExample } from "./harness";
import { collectDenials, readDenials } from "./denials";

const base = { runId: "run1", representativeId: "rep", representativeVersionId: "v1" };
const row = { runId: base.runId, caseId: "negative-03", arm: "C", dispatch: { publishedVersionId: "v1", phase: "accepted" } };
const fixture = new Map([["rep", "v1"]]);
const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function directory() {
  const dir = mkdtempSync(join(tmpdir(), "skill-denials-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function simulate(scenario: string, runId = base.runId) {
  const userText = getExample("negative-03").input;
  const pkg = readOnlySkillPackage(SKILL_FIXTURE, userText);
  const context = { ...base, runId, sessionId: runId, traceId: runId, attachments: [], timezone: "UTC", idempotencyKey: runId };
  const identity = { ...TARGET, contentDigest: FIXTURE_DIGEST };
  let proposed = false;
  let reads = 0;
  let reviewsAfterRead = 0;
  const tools = await createV2Capabilities({ fixedSkills: {
    discover: async () => ({ items: [], status: "complete" }),
    load: async () => ({ descriptor: { ...TARGET, name: "Humanize", description: "fixture" },
      instructions: pkg.instructions, resources: pkg.directory, contentDigest: FIXTURE_DIGEST }),
    readResource: async ({ resourceId }) => { reads++; return { text: pkg.read(resourceId)! }; },
    authorize: async () => {
      if (reads && scenario === "dispatch" && ++reviewsAfterRead === 2) return false;
      if (reads && scenario === "check_error") throw Error("private provider error");
      return !(proposed && scenario === "revoked") && !(reads && scenario === "review");
    },
  } }, context, new AbortController().signal);
  const provider = fauxProvider({ tokensPerSecond: 1_000_000 });
  const models = createModels();
  models.setProvider(provider.provider);
  const answer = "原样输出";
  provider.setResponses([ctx => {
    proposed = true;
    const result = ctx.messages.find(m => m.role === "toolResult");
    if (result?.role !== "toolResult" || result.content[0]?.type !== "text") throw Error("missing fixture");
    const page = JSON.parse(JSON.parse(result.content[0].text).text);
    const resourceId = page.resources[0].id;
    const call = (name: string, args: Record<string, unknown>) =>
      fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
    switch (scenario) {
      case "direct": return fauxAssistantMessage(answer);
      case "skill": return call("load_skill", { ...TARGET, id: "other" });
      case "version": return call("load_skill", { ...TARGET, version: "private" });
      case "cursor": return call("load_skill", { ...TARGET, continuation: "private" });
      case "unknown": return call("read_skill_resource", { resourceId: "r_000000000000" });
      default: return call("read_skill_resource", { resourceId });
    }
  }, fauxAssistantMessage(answer)]);
  const streamFn = vi.fn(models.streamSimple.bind(models));
  const result = await new DelegateAgentV2().run({
    context, tools, userText, selectedSkill: identity, requestId: runId, sessionId: runId, scope: "offline", timezone: "UTC",
    authorize: async boundary => { if (proposed && scenario === boundary) throw new AgentContextAuthorizationError(); },
    model: { provider: "faux", modelId: "faux", model: provider.getModel(), streamFn },
  });
  // A late refusal occurs after the turn is counted, before the next provider invocation.
  expect(streamFn).toHaveBeenCalledTimes(1);
  return result;
}

it.each([
  ["skill", "load_skill", "selection", "skill_mismatch"],
  ["version", "load_skill", "selection", "version_mismatch"],
  ["cursor", "load_skill", "lookup", "invalid_continuation"],
  ["unknown", "read_skill_resource", "lookup", "unknown_reference"],
  ["revoked", "read_skill_resource", "access", "authorization_denied"],
  ["tool", "read_skill_resource", "tool", "context_denied"],
  ["tool_result", "read_skill_resource", "tool_result", "context_denied"],
  ["review", "load_skill", "review", "authorization_denied"],
  ["dispatch", "load_skill", "dispatch", "authorization_denied"],
  ["check_error", "load_skill", "review", "authorization_error"],
])("keeps the original denial and only the fixed classification for %s", async (scenario, tool, stage, reason) => {
  const dir = directory();
  cleanup.push(collectDenials(dir, fixture));
  const result = await simulate(scenario);
  expect(result).toMatchObject({ error: "permission_denied", status: "failed", modelCalls: scenario === "dispatch" ? 2 : 1 });
  expect(result.deliveredSkillContent?.map(p => p.kind)).toEqual(["instructions", "directory"]);
  expect(readDenials(dir, [row])).toEqual([{ coordinate: "negative-03/C", tool, stage, reason }]);
  const files = readdirSync(dir);
  expect(files).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(dir, files[0]!), "utf8"))).toEqual({ tool, stage, reason });
});

it("isolates concurrent runs, ignores non-fixture versions, and keeps the first observation", async () => {
  const dir = directory();
  cleanup.push(collectDenials(dir, fixture));
  for (const other of [{ representativeId: "other" }, { representativeVersionId: "other" }]) {
    observeSkillDenial({ ...base, ...other }, "load_skill", "selection", "version_mismatch");
  }
  expect(readdirSync(dir)).toEqual([]);
  const [first, second, ok] = await Promise.all([simulate("unknown"), simulate("version", "run2"), simulate("direct", "run3")]);
  expect([first.status, second.status, ok.status]).toEqual(["failed", "failed", "completed"]);
  observeSkillDenial(base, "load_skill", "selection", "version_mismatch");
  expect(readDenials(dir, [row, { ...row, runId: "run2", arm: "B" }, { ...row, runId: "run3" }])
    .map(d => d.reason)).toEqual(["unknown_reference", "version_mismatch"]);
  expect(readdirSync(dir)).toHaveLength(2);
  expect(readDenials(dir, [{ ...row, dispatch: { ...row.dispatch, publishedVersionId: "other" } }, { ...row, dispatch: undefined }])).toEqual([]);
});

it("does not leak malformed records or let storage failure affect a refusal", async () => {
  const dir = directory();
  cleanup.push(collectDenials(dir, fixture));
  observeSkillDenial(base, "load_skill", "selection", "version_mismatch");
  const path = join(dir, readdirSync(dir)[0]!);
  for (const content of ["{", "private", JSON.stringify({ tool: "load_skill", stage: "selection", reason: "private" }),
    JSON.stringify({ tool: "load_skill", stage: "selection", reason: "version_mismatch", args: "private" })]) {
    writeFileSync(path, content);
    expect(readDenials(dir, [row])).toEqual([]);
  }
  rmSync(dir, { recursive: true });
  expect(await simulate("unknown")).toMatchObject({ status: "failed", error: "permission_denied", modelCalls: 1 });
});
