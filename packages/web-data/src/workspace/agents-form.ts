import { isAlias, isMap, isNode, isScalar, LineCounter, parseDocument, visit } from "yaml";
import { z } from "zod";

export const agentsLabels = {
  name: "名称", roleSummary: "职责", tone: "语气", languages: "回复语言", handoffMessage: "转人工用语",
} as const;
export type AgentsKey = keyof typeof agentsLabels;
export const agentsKeys = Object.keys(agentsLabels) as AgentsKey[];
const literal = z.string().refine(value => !!value.trim());
const languages = z.array(literal).min(1);
const inheritance = z.strictObject({ 继承: z.enum(["Owner", "最近上级"]) });
const field = z.union([literal, inheritance]);
export const agentsFormSchema = z.strictObject({
  name: field, roleSummary: field, tone: field, languages: z.union([languages, inheritance]), handoffMessage: field,
});
export type AgentsForm = z.infer<typeof agentsFormSchema>;
export type AgentsValues = { [K in AgentsKey]: K extends "languages" ? string[] : string };
export type AgentsInheritance = z.infer<typeof inheritance>["继承"];

export function yamlValue(value: AgentsForm[AgentsKey]) {
  if (typeof value === "object" && !Array.isArray(value)) return "{继承: " + value.继承 + "}";
  return JSON.stringify(value);
}

export function yamlFence(text: string, minimum = 3) {
  let length = minimum;
  for (const run of text.matchAll(/`+/gu)) length = Math.max(length, run[0].length + 1);
  return "`".repeat(length);
}

export function readAgentsFields(body: string, firstLine: number, requireAll: boolean) {
  const error = (line = firstLine) => ({ valid: false as const, line });
  const opening = /^(?:[ \t]*\r?\n)* {0,3}(`{3,})[ \t]*yaml[ \t]*\r?\n/u.exec(body);
  if (!opening) return error();
  const fence = opening[1]!;
  const start = opening[0].length;
  const tail = body.slice(start);
  const closing = Array.from(tail.matchAll(/^ {0,3}(`{3,})[ \t]*\r?$/gmu)).find(match => match[1]!.length >= fence.length);
  if (!closing || tail.slice(closing.index + closing[0].length).trim()) return error();
  const raw = tail.slice(0, closing.index);
  const counter = new LineCounter();
  const offset = firstLine - 1 + opening[0].split("\n").length - 1;
  const lineAt = (position: number) => offset + counter.linePos(position).line;
  const doc = parseDocument(raw, { lineCounter: counter, prettyErrors: false, schema: "core", resolveKnownTags: false });
  const failure = doc.errors[0] ?? doc.warnings[0];
  if (failure) return error(lineAt(failure.pos[0]));
  if (!isMap(doc.contents) || doc.directives?.yaml.explicit) return error();
  let forbidden: number | undefined;
  visit(doc, (_, node) => {
    if (isAlias(node) || (isNode(node) && (node.tag || node.anchor))) {
      forbidden = node.range?.[0] ?? 0;
      return visit.BREAK;
    }
  });
  if (forbidden !== undefined) return error(lineAt(forbidden));

  const fields: Partial<AgentsForm> = {};
  const positions = new Map<AgentsKey, { start: number; end: number; line: number }>();
  for (const { key, value } of doc.contents.items) {
    if (!isScalar(key) || !key.range || !isNode(value) || !value.range) return error();
    const keyLine = lineAt(key.range[0]);
    const name = agentsKeys.find(k => agentsLabels[k] === key.value);
    if (!name || positions.has(name)) return error(keyLine);
    const parsed = agentsFormSchema.shape[name].safeParse(value.toJS(doc, { maxAliasCount: 0 }));
    if (!parsed.success) return error(keyLine);
    Object.assign(fields, { [name]: parsed.data });
    positions.set(name, { start: start + value.range[0], end: start + value.range[1], line: keyLine });
  }
  if (requireAll && positions.size !== agentsKeys.length) return error();
  return { valid: true as const, fields, positions, fence, openIndex: opening[0].indexOf(fence),
    closeIndex: start + closing.index + closing[0].indexOf(closing[1]!), closeLength: closing[1]!.length };
}

export type AgentsFields = Extract<ReturnType<typeof readAgentsFields>, { valid: true }>;

// Patch value spans in reverse source order. Re-serializing the document would
// also change untouched comments, quoting, indentation and line endings.
export function patchAgentsFields(body: string, parsed: AgentsFields, changes: Partial<AgentsForm>) {
  let output = body;
  const positions = Array.from(parsed.positions.entries()).reverse();
  for (const [name, { start, end }] of positions) {
    const change = changes[name];
    if (change === undefined || JSON.stringify(change) === JSON.stringify(parsed.fields[name])) continue;
    const old = body.slice(start, end);
    const lineBreak = old.match(/\r?\n$/u)?.[0] ?? "";
    const comment = old.match(/^[|>][0-9+-]*([ \t]+#.*)/u)?.[1] ?? "";
    output = output.slice(0, start) + yamlValue(change) + comment + lineBreak + output.slice(end);
  }
  const closing = parsed.closeIndex + output.length - body.length;
  const fence = yamlFence(output.slice(parsed.openIndex + parsed.fence.length, closing), parsed.fence.length);
  if (fence.length > parsed.fence.length) {
    if (fence.length > parsed.closeLength) output = output.slice(0, closing) + fence + output.slice(closing + parsed.closeLength);
    output = output.slice(0, parsed.openIndex) + fence + output.slice(parsed.openIndex + parsed.fence.length);
  }
  return output;
}
