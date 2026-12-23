import { parseDelegateMarkdown } from "@delegate/model-runtime/markdown";
import { readAgentsFields, type AgentsInheritance, type AgentsKey } from "./agents-form";

export type AgentsScope = "owner" | "representative";
export type AgentsMode = "strict" | "loose";
export type AgentsDiagnostic = {
  scope: AgentsScope | "group";
  line: number;
  severity: "warning" | "error";
  code: "switch" | "suffix" | "duplicate" | "base" | "reference" | "source";
  message: string;
  path?: string[];
  key?: AgentsKey;
};
export type AgentsModule = {
  line: number;
  depth: number;
  path: string[];
  enabled: boolean;
  active: boolean;
  inherit: AgentsInheritance | null;
  body: string;
  bodyStart: number;
  bodyEnd: number;
};

function controls(raw: string) {
  const toggle = /\[(开|关)\]$/u.exec(raw);
  const name = raw.slice(0, toggle?.index).trimEnd();
  const reference = /\{继承: (Owner|最近上级)\}$/u.exec(name);
  const title = name.slice(0, reference?.index).trim();
  const broken = /(?:\[[开关][^\[]*|\{继承[^{}]*\}?)$/u.exec(title);
  const inherit = reference ? reference[1] as AgentsInheritance : null;
  return { enabled: toggle?.[1] !== "关", title, broken, inherit };
}

export function agentsSwitch(text: string) {
  const first = /^[^\r\n]*/u.exec(text)![0];
  return first === "[开]" ? true : first === "[关]" ? false : null;
}

export function parseAgents(text: string, scope: AgentsScope | "group") {
  const diagnostics: AgentsDiagnostic[] = [];
  const modules: AgentsModule[] = [];
  const status = agentsSwitch(text);
  if (status === null) {
    diagnostics.push({ scope, code: "switch", severity: "error", line: 1, message: "文件首行须单独写 [开] 或 [关]。" });
  }
  const start = text.search(/[\r\n]/u);
  const first = start < 0 ? text.length : start + (text.startsWith("\r\n", start) ? 2 : 1);
  const stack: AgentsModule[] = [];
  const seen = new Map<string, AgentsModule>();
  const bases: AgentsModule[] = [];
  let preamble = text.slice(first);

  // Parse each file independently. Only root ATX headings are switches.
  // Removing the file switch first also prevents it joining a setext heading.
  for (const node of parseDelegateMarkdown(preamble).children) {
    if (node.type !== "heading" || node.depth > 3 || (!modules.length && node.depth !== 1)) continue;
    const position = node.position!;
    const offset = first + position.start.offset!;
    if (text[offset] !== "#") continue;
    const line = position.start.line + 1;
    const end = first + position.end.offset!;
    const raw = text.slice(offset + node.depth, end).trim();
    const { title, enabled, inherit, broken } = controls(raw);
    const isBase = node.depth === 1 && title.slice(0, broken?.index).trimEnd() === "基础配置";
    if (broken || (isBase && inherit)) {
      diagnostics.push({ scope, line, code: "suffix", severity: "warning", message: "标题控制标记无效，请检查开关和继承格式。" });
    }
    while (stack.length && stack.at(-1)!.depth >= node.depth) stack.pop();
    const parent = stack.at(-1);
    const path = [...(parent?.path ?? []), isBase ? "基础配置" : title];
    const active = enabled && (parent ? parent.active : status === true);
    const bodyStart = end + (text.startsWith("\r\n", end) ? 2 : end < text.length ? 1 : 0);
    const module = { line, depth: node.depth, path, enabled, active, inherit, body: "", bodyStart, bodyEnd: text.length };
    const previous = modules.at(-1);
    const lineStart = offset - position.start.column + 1;
    if (previous) previous.bodyEnd = lineStart;
    else preamble = text.slice(first, lineStart);
    modules.push(module);
    stack.push(module);
    if (isBase) bases.push(module);
    else if (active) {
      const key = JSON.stringify(path);
      const duplicate = seen.get(key);
      if (duplicate) {
        diagnostics.push({ scope, line, code: "duplicate", severity: "warning", path,
          message: "同路径标题重复，采用第 " + duplicate.line + " 行标题的直属正文。" });
      } else seen.set(key, module);
    }
  }
  for (const module of modules) module.body = text.slice(module.bodyStart, module.bodyEnd);

  const activeBases = bases.filter(m => m.active);
  const base = activeBases.length === 1 ? activeBases[0] : bases.length === 1 ? bases[0] : undefined;
  const fields = base && readAgentsFields(base.body, base.line + 1, scope === "representative");
  const baseMessage = scope === "representative"
    ? "基础配置无法唯一映射，表单只读。开启时原文及其中的继承写法将直接发送，请核对内容。"
    : "上级基础配置无法唯一映射，整块不提供继承值。";
  if (activeBases.length > 1) {
    for (const block of activeBases) diagnostics.push({ scope, line: block.line, code: "base", severity: "warning", message: baseMessage });
  } else if (fields && !fields.valid) {
    diagnostics.push({ scope, line: fields.line, code: "base", severity: "warning", message: baseMessage });
  }
  return { status, preamble, modules, diagnostics, base, activeBases, fields: fields?.valid ? fields : null };
}

export type ParsedAgents = ReturnType<typeof parseAgents>;

export function agentsDiagnostics(parsed: ParsedAgents, mode: AgentsMode): AgentsDiagnostic[] {
  return parsed.diagnostics.map(d => ({ ...d, severity: mode === "strict" ? "error" : d.severity }));
}
