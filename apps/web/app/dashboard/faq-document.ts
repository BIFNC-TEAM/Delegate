import { KNOWLEDGE_TEXT_CHARACTERS } from "@delegate/domain/knowledge-limits";

export type DocumentPair = { title: string; summary: string };

// Preserve the author's words. A missing answer remains empty for manual review.
export function readFaqPairs(text: string) {
  if (text.length > KNOWLEDGE_TEXT_CHARACTERS) throw new Error("正文超过200万字符，请拆分后导入。");
  const rows: DocumentPair[] = [];
  let title = "";
  let lines: string[] = [];
  let table: "markdown" | "tsv" | null = null;
  function add(pair: DocumentPair) {
    if (rows.length >= 50) throw new Error("问答超过 50 条，请按每份最多 50 条拆分后导入。");
    rows.push(pair);
  }
  function finish() {
    if (title) add({ title, summary: lines.join("\n").trim() });
    title = "";
    lines = [];
  }
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    if (!line) {
      if (title && lines.length && lines.at(-1)) lines.push("");
      continue;
    }
    // Trimming a TSV line first would drop an empty question or answer and
    // let the next row become the previous question's answer.
    const markdown = line.includes("|");
    const tsv = raw.includes("\t");
    if (markdown || tsv) {
      // A tab can also indent a Markdown row. Use the header's delimiter when both are present.
      const format: "markdown" | "tsv" = markdown && (!tsv || table !== "tsv") ? "markdown" : "tsv";
      const cells = (format === "tsv" ? raw.split("\t") : line.replace(/^\||\|$/g, "").split("|")).map(c => c.trim());
      if (/^(?:问|问题|Q|Question)$/i.test(cells[0]!) && /^(?:答|答案|A|Answer)$/i.test(cells[1] ?? "")) {
        finish();
        table = format;
        continue;
      }
      if (table === format) {
        if (cells[0] && !/^:?-+:?$/.test(cells[0])) {
          add({ title: cells[0], summary: cells.slice(1).join(" | ") });
        }
        continue;
      }
    }
    table = null;
    const clean = line.replace(/^(?:#{1,6}\s*|[-*+]\s+)?(?:\d{1,4}[.、)）]\s*)?/, "")
      .replace(/^\*\*(.+)\*\*$/, "$1");
    const question = /^(?:\*\*)?(?:问题?|提问|Q(?:uestion)?)(?:\s*\d{1,4})?(?:\*\*)?\s*[:：](?:\*\*)?\s*/i;
    const answer = /^(?:\*\*)?(?:答案?|回答|A(?:nswer)?)(?:\s*\d{1,4})?(?:\*\*)?\s*[:：](?:\*\*)?\s*/i;
    if (title && answer.test(clean)) {
      lines.push(clean.replace(answer, ""));
      continue;
    }
    const marked = question.test(clean);
    const content = marked ? clean.replace(question, "") : clean;
    const first = content.search(/[?？]/);
    const end = first >= 0 && !answer.test(content.slice(first + 1).trimStart())
      ? Math.max(content.lastIndexOf("?"), content.lastIndexOf("？")) : first;
    const heading = /^#{1,6}\s/.test(line);
    const natural = end > 0 && end <= 100 && !/^https?:/i.test(content) && !/[。！!]/.test(content.slice(0, end)) &&
      (end === content.length - 1 || /^(?:\s|答|回答|A[:：])/.test(content.slice(end + 1)) || content[end] === "？");
    if (marked || natural) {
      finish();
      const split = natural ? end + 1 : content.search(/(?<=[\s。])(?:答案?|回答|A(?:nswer)?)[:：]/i);
      title = (split > 0 ? content.slice(0, split) : content).trim();
      if (split > 0) {
        const rest = content.slice(split).trim();
        if (rest) lines.push(rest.replace(answer, ""));
      }
    } else if (heading) {
      finish();
    } else if (title) {
      lines.push(line);
    }
  }
  finish();
  if (!rows.length) throw new Error("未识别到原文问答。请检查文档，或在“调整生成来源”中选取已关联资料生成建议。");
  return rows;
}
