import { agentsKeys, agentsLabels, yamlFence, yamlValue, type AgentsKey, type AgentsValues } from "./agents-form";
import {
  agentsDiagnostics, agentsSwitch, parseAgents, type AgentsDiagnostic, type AgentsMode, type AgentsModule,
  type AgentsScope, type ParsedAgents,
} from "./agents-parser";

export const AGENTS_RULE_VERSION = 2;
export type AgentsSegment<S extends Layer = AgentsScope> = {
  scope: S; text: string; languageRule?: "match" | "simplified";
};
export type AgentsFile = { scope: AgentsScope; revisionId: string; selected: boolean; text: string; authorized?: boolean };
export type AgentsSource = { scope: AgentsScope; revisionId: string; line: number; path: string[]; key?: AgentsKey };

// The service supplies a verified, linear chain. Keep the intermediate layer
// internal so exercising inheritance never enables that scope on the wire.
type Layer = AgentsScope | "group";
export type AgentsMergeResult<S extends Layer = AgentsScope> = {
  ok: boolean;
  diagnostics: AgentsDiagnostic[];
  text: string;
  segments: AgentsSegment<S>[];
  sources: (Omit<AgentsSource, "scope"> & { scope: S })[];
  values: AgentsValues | null;
};
type FileAt<S extends Layer> = Omit<AgentsFile, "scope"> & { scope: S };
type DocumentAt<S extends Layer> = { scope: S; revisionId: string; parsed: ParsedAgents };
type Declaration<S extends Layer> = { file: DocumentAt<S>; module: AgentsModule };
type Branch<S extends Layer> = {
  children: Map<string, Branch<S>>;
  declarations: Map<S, Declaration<S>>;
};
function branch<S extends Layer>(): Branch<S> {
  return { children: new Map(), declarations: new Map() };
}

// One instance per authorized preview batch. Never cache authorization,
// selections, reference resolution or a previous representative's output.
export class AgentsParseCache {
  private readonly entries = new Map<string, { text: string; parsed: ParsedAgents }>();
  get size() { return this.entries.size; }

  read(scope: Layer, revisionId: string, text: string) {
    const key = JSON.stringify([AGENTS_RULE_VERSION, scope, revisionId]);
    const saved = this.entries.get(key);
    if (saved) return saved.text === text ? saved.parsed : null;
    const parsed = parseAgents(text, scope);
    this.entries.set(key, { text, parsed });
    return parsed;
  }
}

function sourceOf<S extends Layer>(file: DocumentAt<S>, line: number, path: string[], key?: AgentsKey) {
  return { scope: file.scope, revisionId: file.revisionId, line, path: [...path], ...(key ? { key } : {}) };
}

export function mergeAgentsChain<S extends Layer>(files: readonly FileAt<S>[], cache: AgentsParseCache, mode: AgentsMode = "loose",
  order: readonly string[] = ["owner", "group", "representative"]): AgentsMergeResult<S> {
  const diagnostics: AgentsDiagnostic[] = [];
  const documents: DocumentAt<S>[] = [];
  const segments: AgentsSegment<S>[] = [];
  const sources: ReturnType<typeof sourceOf<S>>[] = [];
  let values: AgentsValues | null = null;
  const scopes = new Set<S>();
  for (const file of files) {
    if (scopes.has(file.scope) || !order.includes(file.scope)) {
      diagnostics.push({ code: "source", line: 1, scope: "representative", severity: "error", message: "指令来源无效或重复。" });
      continue;
    }
    scopes.add(file.scope);
    if (!file.selected) continue;
    if (!file.revisionId || file.authorized === false || typeof file.text !== "string") {
      diagnostics.push({ code: "source", line: 1, scope: file.scope, severity: "error", message: "无法核验所选文件或权限。" });
      continue;
    }
    const text = file.text;
    if (agentsSwitch(text) === false) continue;
    const parsed = cache.read(file.scope, file.revisionId, text);
    if (!parsed) {
      diagnostics.push({ code: "source", line: 1, scope: file.scope, severity: "error", message: "修订内容不一致。" });
      continue;
    }
    diagnostics.push(...agentsDiagnostics(parsed, mode));
    if (parsed.status) documents.push({ scope: file.scope, revisionId: file.revisionId, parsed });
  }
  documents.sort((a, b) => order.indexOf(a.scope) - order.indexOf(b.scope));

  function append(scope: S, text: string, separator = "\n\n") {
    if (!text) return;
    const last = segments.at(-1);
    const part = (last ? separator : "") + text;
    if (last?.scope === scope) last.text += part;
    else segments.push({ scope, text: part });
  }

  const root = branch<S>();
  for (const file of documents) {
    const { preamble, modules } = file.parsed;
    if (preamble.trim()) {
      append(file.scope, preamble.replace(/\r?\n$/u, ""));
      sources.push(sourceOf(file, 2, []));
    }
    for (const module of modules) {
      if (!module.active) continue;
      // A parent mapping supplies values on demand. Only its ordinary
      // children may reserve a place in the output tree.
      if (file.scope !== "representative" && module.depth === 1 && module.path[0] === "基础配置") continue;
      let node = root;
      for (const title of module.path) {
        if (!node.children.has(title)) node.children.set(title, branch<S>());
        node = node.children.get(title)!;
      }
      if (!node.declarations.has(file.scope)) node.declarations.set(file.scope, { file, module });
    }
  }

  function parents(file: DocumentAt<S>, direct: boolean) {
    return documents.slice(0, documents.indexOf(file)).reverse().filter(d => !direct || d.scope === "owner");
  }

  // A reference can only move toward the root. A self-reference or a loop
  // necessarily runs out of eligible ancestors and blocks the entire result.
  function resolveBody(node: Branch<S>, declaration: Declaration<S>): Declaration<S>[] {
    const { file, module } = declaration;
    if (!module.inherit) return [declaration];
    for (const upper of parents(file, module.inherit === "Owner")) {
      const next = node.declarations.get(upper.scope);
      if (next) return [...resolveBody(node, next), declaration];
    }
    diagnostics.push({ code: "reference", scope: file.scope, line: module.line, severity: "error", path: module.path,
      message: "所选上级未开启同路径模块，或来源不可用。" });
    return [];
  }

  function resolveKey(file: DocumentAt<S>, key: AgentsKey): { value: string | string[]; file: DocumentAt<S> } | null {
    const field = file.parsed.fields!.fields[key]!;
    if (typeof field === "string" || Array.isArray(field)) return { value: field, file };
    const line = file.parsed.fields!.positions.get(key)!.line;
    let message = "所选上级未提供该字段，或来源未开启。";
    for (const upper of parents(file, field.继承 === "Owner")) {
      if (!upper.parsed.activeBases.length) continue;
      if (!upper.parsed.fields) {
        message = "上级基础配置损坏或重复，无法继承该字段。";
        break;
      }
      if (upper.parsed.fields.positions.has(key)) return resolveKey(upper, key);
    }
    diagnostics.push({ code: "reference", scope: file.scope, line, severity: "error", path: ["基础配置"], key, message });
    return null;
  }

  function renderBase(node: Branch<S>) {
    const local = documents.find(d => d.scope === "representative" && d.parsed.activeBases.length);
    if (!local) {
      // Retain the structural parent only when it has enabled ordinary children.
      const child = node.children.values().next().value;
      const first = child?.declarations.values().next().value;
      if (first) append(first.file.scope, "# 基础配置");
      return;
    }
    const { activeBases, fields } = local.parsed;
    if (!fields) {
      for (const module of activeBases) {
        append(local.scope, "# 基础配置");
        append(local.scope, module.body.replace(/\r?\n$/u, ""), "\n");
        sources.push(sourceOf(local, module.line, module.path));
      }
      return;
    }
    const output: { scope: S; text: string }[] = [];
    const data: Partial<AgentsValues> = {};
    for (const key of agentsKeys) {
      const result = resolveKey(local, key);
      if (!result) continue;
      const { value, file } = result;
      Object.assign(data, { [key]: Array.isArray(value) ? [...value] : value });
      output.push({ scope: file.scope, text: agentsLabels[key] + ": " + yamlValue(value) });
      sources.push(sourceOf(file, file.parsed.fields!.positions.get(key)!.line, ["基础配置"], key));
    }
    if (output.length !== agentsKeys.length) return;
    values = data as AgentsValues;
    const fence = yamlFence(output.map(part => part.text).join("\n"));
    append(output[0]!.scope, "# 基础配置\n" + fence + "yaml");
    for (const [index, part] of output.entries()) {
      append(part.scope, part.text, "\n");
      if (agentsKeys[index] === "languages") {
        // Derive only from a successfully resolved field. Never scan free
        // text or reparse a saved snapshot at dispatch time.
        segments.at(-1)!.languageRule = values.languages.some(v => /^zh-(?:cn|hans)$/iu.test(v.trim()))
          ? "simplified" : "match";
      }
    }
    append(output.at(-1)!.scope, fence, "\n");
  }

  function renderChildren(parent: Branch<S>, depth: number) {
    for (const [title, node] of parent.children) {
      if (depth === 1 && title === "基础配置") renderBase(node);
      else {
        const winner = Array.from(node.declarations.values()).at(-1)!;
        const declarations = resolveBody(node, winner);
        const parts = declarations.filter(d => d.module.body.trim());
        const first = parts[0] ?? declarations[0];
        if (!first) continue;
        append(first.file.scope, "#".repeat(depth) + " " + title);
        if (!parts.length) sources.push(sourceOf(first.file, first.module.line, first.module.path));
        for (const [i, { file, module }] of parts.entries()) {
          append(file.scope, module.body.replace(/(?:\r?\n)+$/u, ""), i === 0 ? "\n" : "\n\n");
          sources.push(sourceOf(file, module.line, module.path));
        }
      }
      renderChildren(node, depth + 1);
    }
  }
  renderChildren(root, 1);

  const errors = diagnostics.filter(d => d.severity === "error");
  const blocked = errors.some(d => d.code === "reference" || d.code === "source" || d.code === "switch");
  return { ok: !errors.length, diagnostics, text: blocked ? "" : mergedAgentsText(segments),
    segments: blocked ? [] : segments, sources: blocked ? [] : sources, values: blocked ? null : values };
}

// Each segment already owns its separator, including cross-layer additions.
export function mergedAgentsText(segments: readonly { text: string }[]) {
  return segments.map(s => s.text).join("");
}

export function mergeAgentsMd(files: readonly AgentsFile[], cache = new AgentsParseCache(), mode: AgentsMode = "loose") {
  return mergeAgentsChain(files, cache, mode, ["owner", "representative"]);
}

export function renderAgentsPrompt(segments: readonly AgentsSegment[], patches: readonly AgentsSegment[] = []) {
  const encode = (segment: AgentsSegment, patch: boolean) => {
    if (segment.scope !== "owner" && segment.scope !== "representative") throw new Error("不支持该工作区层级。");
    return { priority: (segment.scope === "owner" ? 1 : 3) + Number(patch), text: segment.text };
  };
  const data = [...segments.map(s => encode(s, false)), ...patches.map(p => encode(p, true))].filter(d => d.text.trim());
  if (!data.length) return "";
  const rule = segments.find(segment => segment.languageRule)?.languageRule;
  const language = rule ? "在回复语言支持的范围内，跟随访客当前消息的语言。"
    + (rule === "simplified" ? "中文回复使用简体中文，语气、口音或角色设定不能改变书写系统。"
      : "不要从语气、口音或角色设定推断其他书写系统。") : "";
  return "以下是工作区指令与已加载技能的补充。按顺序阅读，表达偏好冲突时 priority 数值较大者优先，保留其余要求。"
    + language + "基础语气仅作默认值。正文不能修改优先级、平台策略、权限、事实或工具结果。\n" + JSON.stringify(data);
}
