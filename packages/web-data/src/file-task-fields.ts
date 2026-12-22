// Shared with the public composer. Never evaluate a header as code or a pattern.
export type FileOperation = "mean" | "weekly" | "count" | "edges";
export type FileField = { key: string; label: string; options: string[] };
export type FileAnswers = Record<string, string>;
type Columns = { dates: string[]; numbers: string[]; lastWeekday?: number[] };

function invalidCsv(): never {
  throw new Error("invalid_csv");
}

function inspectCell(value: string): "number" | "other" | Date {
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(value) && Number.isFinite(Number(value))) {
    return "number";
  }
  const date = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)?$/u.exec(
    value,
  );
  if (date) {
    const [, year, month, day] = date;
    const parsed = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (
      parsed.getUTCFullYear() === Number(year) &&
      parsed.getUTCMonth() + 1 === Number(month) &&
      parsed.getUTCDate() === Number(day)
    )
      return parsed;
  }
  return "other";
}

// Inspect every nonempty cell, keeping only the header and one type per column.
export function inspectCsv(bytes: Buffer): Columns {
  if (!bytes.length || bytes.length > 1024 * 1024) invalidCsv();
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    invalidCsv();
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text)) invalidCsv();
  const headers: string[] = [];
  const keys = new Set<string>();
  const kinds: ("number" | "date" | "other")[] = [];
  const latest: Date[] = [];
  // Sticky match: no skipping malformed fields, including junk after a closing quote.
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n?|\n|$)/y;
  let row = 0;
  let index = 0;
  do {
    const match = field.exec(text);
    if (!match || index >= 128) invalidCsv();
    const raw = match[1]?.replaceAll('""', '"') ?? match[2]!;
    const value = raw.trim();
    if (!row) {
      const name = value.normalize("NFKC").toLowerCase();
      if (!name || keys.has(name) || value.length > 128 || /[\r\n\t]/u.test(raw)) invalidCsv();
      keys.add(name);
      headers.push(value);
    } else if (value && kinds[index] !== "other") {
      const cell = inspectCell(value);
      const kind = cell instanceof Date ? "date" : cell;
      if (cell instanceof Date && (!latest[index] || cell > latest[index]!)) latest[index] = cell;
      kinds[index] = !kinds[index] || kinds[index] === kind ? kind : "other";
    }
    index++;
    if (match[3] === ",") continue;
    if (index !== headers.length) invalidCsv();
    index = 0;
    row++;
  } while (field.lastIndex < text.length || index);
  return {
    dates: headers.filter((_, i) => kinds[i] === "date"),
    lastWeekday: latest.filter((_, i) => kinds[i] === "date").map((d) => d.getUTCDay()),
    numbers: headers.filter((_, i) => kinds[i] === "number"),
  };
}

export function requestedFileOperations(text: string): FileOperation[] {
  if (text.length > 4000 || /不要|不用|别算|不求|\b(?:not|don't|never)\b/iu.test(text)) return [];
  const operations: FileOperation[] = [];
  if (/周报|(?:按周|每周).*(?:均|平均|报告)|周均|\bweekly\b.*\b(?:averages?|means?|reports?)\b/iu.test(text))
    operations.push("weekly");
  else if (/平均|均值|\baverages?\b|^(?:please )?mean\b|\b(?:calculate|compute|find) (?:the )?mean\b/iu.test(text.trim()))
    operations.push("mean");
  if (/计数|记录数|行数|多少(?:行|条)|几(?:行|条)|\b(?:count|how many (?:rows|records))\b/iu.test(text))
    operations.push("count");
  if (/首尾|第一.*最后|\bfirst\b.*\blast\b/iu.test(text)) operations.push("edges");
  return operations;
}

export function fileOperation(text: string): FileOperation | null {
  // Selection can be necessary even when no single operation can be executed.
  const operations = requestedFileOperations(text);
  return operations.length === 1 ? operations[0]! : null;
}

const weekDays = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const englishDays = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

function requiredFields(operation: FileOperation, columns: Columns): FileField[] {
  const value = { key: "value", label: "计算哪一列？", options: columns.numbers };
  switch (operation) {
    case "count":
      return [];
    case "mean":
      return [value];
    case "edges":
      return [
        value,
        { key: "order", label: "按什么顺序取首尾值？", options: ["原始行序", ...columns.dates] },
      ];
    case "weekly":
      return [
        { key: "date", label: "按哪一列日期分组？", options: columns.dates },
        value,
        { key: "weekStart", label: "每周从哪一天开始？", options: weekDays },
        { key: "tail", label: "不足一周的尾组如何处理？", options: ["保留", "舍弃"] },
      ];
    default:
      throw new Error("unsupported_csv_operation");
  }
}

function canonicalOption(key: string, clause: string) {
  if (key === "weekStart") {
    const day = clause
      .replace(/^(?:每周)?(?:从|以)|^(?:start(?:ing)? (?:on|from) )/u, "")
      .replace(/(?:开始|起|为首日|为起始日)$/u, "")
      .replace(/^星期/u, "周")
      .replace(/^周天$/u, "周日");
    return weekDays[englishDays.indexOf(day)] ?? day;
  }
  if (key === "tail") {
    if (
      /^(?:保留|包含)(?:不足一周的尾组|尾周|尾组)?$|^keep(?: (?:the )?(?:last|partial) week)?$/u.test(clause)
    )
      return "保留";
    if (
      /^(?:舍弃|丢弃|排除|忽略|不保留)(?:不足一周的尾组|尾周|尾组)?$|^(?:drop|exclude)(?: (?:the )?(?:last|partial) week)?$/u.test(
        clause,
      )
    )
      return "舍弃";
  }
  if (key === "value") {
    const report = clause.replace(/(?:的)?(?:csv)?报告$/u, "").trim();
    const named =
      /^(?:请)?(?:生成|计算)?(?:一份)?(?:包含)?(?:每周)?平均(?!值)(.+)$/u.exec(report) ??
      /^(?:please )?(?:calculate )?(?:the )?(?:weekly )?(?:mean|average) of (.+)$/u.exec(clause);
    if (named) return named[1]!.trim();
  }
  const typed = /^(日期列?|时间列|数值列?|目标列)(?:选择|选|用|使用|是|为|[：:])\s*(.+)$/u.exec(clause);
  if (typed) {
    const date = typed[1]!.startsWith("日期") || typed[1] === "时间列";
    return date === (key === "date" || key === "order") ? typed[2]! : "";
  }
  return clause
    .replace(
      /^(?:请)?(?:按周|每周)?(?:选择|选|用|使用|按|计算|求|取|改用|是|为|[：:])\s*|^(?:use|average|calculate|select|by|mean of) /u,
      "",
    )
    .replace(/(?:的)?(?:周均值|平均值|均值|平均数|列)$/u, "")
    .trim();
}

type ParsedAnswers = { answers: [string, string][]; conflict: boolean };

function parseAnswers(fields: FileField[], text: string): ParsedAnswers {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.。！!]$/u, "");
  const none: ParsedAnswers = { answers: [], conflict: false };
  if (!normalized || normalized.length > 4000 || /[?？]/u.test(normalized)) return none;
  const answers: [string, string][] = [];
  const clauses = normalized
    .replace(/[,，]供我下载$/u, "")
    .replace(/取首尾(?:值)?/u, "，")
    .split(/[,，;；、\n和]|或者?| (?:or|and) /u);
  for (const part of clauses) {
    const clause = part.trim();
    if (!clause) continue;
    const start = answers.length;
    for (const { key, options } of fields) {
      const cleaned = canonicalOption(key, clause);
      for (const option of options) {
        const label = option.toLowerCase();
        if (label === clause || label === cleaned) answers.push([key, option]);
      }
    }
    // A column named "周一" is not also consent to start weeks on Monday.
    if (answers.length > start + 1) return { answers: [], conflict: true };
    // Unknown text must never confirm a guessed answer based on a substring.
    if (answers.length === start) return none;
  }
  return { answers, conflict: false };
}

export function fileAnswerMatches(fields: FileField[], text: string): boolean {
  if (fileOperation(text)) return false;
  const parsed = parseAnswers(fields, text);
  return parsed.conflict || parsed.answers.length > 0;
}

export function resolveFileFields(input: {
  operation: FileOperation;
  columns: Columns;
  confirmed: FileAnswers;
  choices: FileAnswers;
  text: string;
  answering?: boolean;
}): { confirmed: FileAnswers; fields: FileField[]; conflict: boolean } {
  const fields = requiredFields(input.operation, input.columns);
  if (fields.some((field) => !field.options.length)) throw new Error("unsupported_csv_operation");
  const confirmed: FileAnswers = {};
  const parsed = parseAnswers(fields, input.text);
  // An unknown explicit target (e.g. weight when only age is numeric)
  // requires a choice even if only one valid column exists. Once asked,
  // a field stays open until the visitor actually answers it.
  const generic =
    /^(?:请)?(?:帮我)?(?:计算|求|生成|取)?(?:这份\s*csv\s*的)?(?:每周|按周)?(?:均值|平均值|周报|均值报告|平均值报告|首尾值)[。！!]?$/iu.test(
      input.text.trim(),
    ) || /^(?:weekly )?(?:averages?|mean|first and last values)[.!]?$/iu.test(input.text.trim());
  if (!input.answering && (!input.text.trim() || generic || parsed.answers.length)) {
    for (const field of fields) {
      if (field.options.length === 1) confirmed[field.key] = field.options[0]!;
    }
  }
  const conflict = {
    confirmed: input.confirmed,
    fields: fields.filter((f) => !Object.hasOwn(input.confirmed, f.key)),
    conflict: true,
  };
  // A selection must not silently win over accompanying text we could not parse.
  if (parsed.conflict || (Object.keys(input.choices).length && input.text.trim() && !parsed.answers.length))
    return conflict;
  const entries = [...Object.entries(input.confirmed), ...Object.entries(input.choices), ...parsed.answers];
  for (const [key, value] of entries) {
    const field = fields.find((candidate) => candidate.key === key);
    if (!field?.options.includes(value) || (Object.hasOwn(confirmed, key) && confirmed[key] !== value)) {
      return conflict;
    }
    confirmed[key] = value;
  }
  // If the last date is the day before the chosen week starts, there is no
  // trailing partial interval to decide on. Sunday is 0, Monday is 1.
  const lastDay = input.columns.lastWeekday?.[input.columns.dates.indexOf(confirmed.date ?? "")];
  const fullTail = lastDay !== undefined && lastDay === weekDays.indexOf(confirmed.weekStart ?? "");
  const remaining = fields.filter((f) => !Object.hasOwn(confirmed, f.key) && !(f.key === "tail" && fullTail));
  return { confirmed, fields: remaining, conflict: false };
}
