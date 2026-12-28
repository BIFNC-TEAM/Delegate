import { sanitizePublicSafeText } from "@delegate/openviking";

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
const genericTerms = new Set([
  "about", "according", "can", "could", "does", "from", "how", "into", "please", "quote", "said", "say",
  "source", "says", "that", "the", "their", "this", "what", "when", "where", "which", "with", "would",
  "什么", "使用", "依据", "关于", "刚才", "可以", "原文", "哪些", "如何", "怎么", "怎么说", "旧版", "是否", "来源", "根据", "引用", "能否", "资料", "里面",
]);
const maxPassageLength = 4_000;
const maxUnitLength = 820;
const headingLine = /^\s{0,3}#{1,6}\s+(.+?)\s*#*$/u;

function normalize(text: string) {
  return text.normalize("NFKC").toLowerCase();
}

export function knowledgeQueryWords(query: string) {
  return [...new Set([...segmenter.segment(normalize(query))].flatMap(({ segment, isWordLike }) =>
    isWordLike && segment.length > 1 ? [segment] : []))];
}

export function knowledgePassageTerms(query: string) {
  const focus = query.normalize("NFKC").replace(/#\s*\d+|第\s*\d+\s*条\s*(?:来源|引用)/gu, "");
  return knowledgeQueryWords(focus).filter(term => !/^\d+$/u.test(term) && !genericTerms.has(term)).slice(0, 48);
}

/** A bounded excerpt from the authorized publication, preserving line/list breaks. */
export function selectKnowledgePassage(safeText: string, terms: readonly string[], allowShortDocument = false) {
  if (!sanitizePublicSafeText(safeText, maxPassageLength)) return null;
  if (!terms.length) {
    return allowShortDocument && safeText.trim().length <= maxUnitLength ? { text: safeText.trim() } : null;
  }

  const units: Array<{ start: number; end: number; section: number; heading: string | undefined; headingLine: string | undefined }> = [];
  let section = 0;
  let heading: string | undefined;
  let originalHeading: string | undefined;
  for (const { 0: rawLine, index } of safeText.matchAll(/[^\r\n]+/gu)) {
    const line = rawLine.trim();
    if (!line) continue;
    const headingMatch = rawLine.match(headingLine);
    if (headingMatch) {
      heading = sanitizePublicSafeText(headingMatch[1]!, 160) ?? undefined;
      originalHeading = heading && line.length <= 170 ? line : undefined;
      section++;
      continue;
    }
    // Markdown contents links point to sections. Rank the sections' actual text.
    if (/^(?:(?:[-*+] |\d+[.)] )?\[[^\]]+\]\(#[^)]+\)\s*)+$/u.test(line)) {
      section++;
      continue;
    }
    const lineStart = index + rawLine.length - rawLine.trimStart().length;
    for (const { 0: sentence, index: offset } of line.matchAll(/[^。！？；!?]+(?:[。！？；!?]+|$)/gu)) {
      const text = sentence.trim();
      if (!text) continue;
      const sentenceStart = lineStart + offset + sentence.length - sentence.trimStart().length;
      const characters = Array.from(text);
      const step = maxUnitLength - 120;
      let start = sentenceStart;
      for (let offset = 0; offset < characters.length; offset += step) {
        const chunk = characters.slice(offset, offset + maxUnitLength);
        const end = start + chunk.join("").length;
        units.push({ start, end, section, heading, headingLine: originalHeading });
        if (offset + chunk.length === characters.length) break;
        start += chunk.slice(0, step).join("").length;
      }
    }
  }

  let best: { index: number; score: number } | undefined;
  const termMatchers = terms.map(term => {
    if (/^[\p{Script=Latin}\p{N}]+$/u.test(term)) {
      const word = new RegExp(`(?<![\\p{Script=Latin}\\p{N}])${term}(?![\\p{Script=Latin}\\p{N}])`, "u");
      return (body: string) => word.test(body);
    }
    return (body: string) => body.includes(term);
  });
  for (const [index, unit] of units.entries()) {
    const body = normalize(safeText.slice(unit.start, unit.end));
    const bodyHits = termMatchers.filter(matches => matches(body)).length;
    if (!bodyHits) continue;
    const nearby = units.slice(Math.max(0, index - 1), index + 3).filter(neighbor => neighbor.section === unit.section);
    const context = normalize(`${unit.heading ?? ""}\n${safeText.slice(nearby[0]!.start, nearby.at(-1)!.end)}`);
    const allHits = termMatchers.filter(matches => matches(context)).length;
    if (allHits < Math.min(3, Math.ceil(terms.length / 2))) continue;
    const score = bodyHits * 3 + allHits;
    if (!best || score > best.score) best = { index, score };
  }
  if (!best) return null;
  const match = units[best.index]!;
  const headingPrefix = match.headingLine ? `${match.headingLine}\n` : "";
  const available = maxPassageLength - headingPrefix.length - 4;
  let last = best.index;
  while (units[last + 1]?.section === match.section && units[last + 1]!.end - match.start <= available) last++;
  let first = best.index;
  while (units[first - 1]?.section === match.section && match.start - units[first - 1]!.start <= maxUnitLength
    && units[last]!.end - units[first - 1]!.start <= available) first--;
  const before = units[first - 1]?.section === match.section ? "…\n" : "";
  const after = units[last + 1]?.section === match.section ? "\n…" : "";
  const text = `${headingPrefix}${before}${safeText.slice(units[first]!.start, units[last]!.end)}${after}`;
  const leadingContext = first < best.index ? {
    start: headingPrefix.length,
    end: headingPrefix.length + before.length + match.start - units[first]!.start,
  } : undefined;
  return { text, ...(match.heading ? { heading: match.heading } : {}), ...(leadingContext ? { leadingContext } : {}) };
}
