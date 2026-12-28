import { agentsFormSchema, agentsKeys, agentsLabels, patchAgentsFields, yamlFence, yamlValue, type AgentsForm } from "./agents-form";
import { agentsDiagnostics, parseAgents, type AgentsMode, type AgentsScope } from "./agents-parser";

export type { AgentsForm, AgentsValues, AgentsKey, AgentsInheritance } from "./agents-form";
export type { AgentsDiagnostic, AgentsMode, AgentsScope, AgentsModule } from "./agents-parser";
export { agentsSwitch } from "./agents-parser";

export function checkAgentsMd(text: string, mode: AgentsMode, scope: AgentsScope) {
  const parsed = parseAgents(text, scope);
  const diagnostics = agentsDiagnostics(parsed, mode);
  const form = scope === "representative" && parsed.fields ? parsed.fields.fields as AgentsForm : null;
  return { ok: !diagnostics.some(d => d.severity === "error"), enabled: parsed.status === true, diagnostics, modules: parsed.modules, form };
}

function assertRoundTrip(text: string, expected: AgentsForm, mode: AgentsMode) {
  const result = checkAgentsMd(text, mode, "representative");
  if (!result.ok || !result.form || agentsKeys.some(key => JSON.stringify(result.form![key]) !== JSON.stringify(expected[key]))) {
    throw new Error("基础配置复读校验失败。");
  }
  return text;
}

export function generateAgentsMd(form: AgentsForm) {
  const input = agentsFormSchema.parse(form);
  const yaml = agentsKeys.map(key => agentsLabels[key] + ": " + yamlValue(input[key])).join("\n");
  const fence = yamlFence(yaml);
  const text = ["[开]", "# 基础配置", fence + "yaml", yaml, fence, "", "# 自定义指令 [关]"].join("\n");
  return assertRoundTrip(text, input, "strict");
}

export function updateAgentsForm(text: string, patch: Partial<AgentsForm>) {
  const { base, fields } = parseAgents(text, "representative");
  if (!base || !fields) throw new Error("基础配置无法唯一映射，请先修正文件。");
  const input = agentsFormSchema.parse({ ...fields.fields, ...patch });
  const changed = patchAgentsFields(base.body, fields, patch);
  return assertRoundTrip(text.slice(0, base.bodyStart) + changed + text.slice(base.bodyEnd), input, "loose");
}

export {
  AgentsParseCache, AGENTS_RULE_VERSION, mergeAgentsMd, renderAgentsPrompt,
  type AgentsMergeResult, type AgentsSegment, type AgentsSource, type AgentsFile,
} from "./agents-merge";
