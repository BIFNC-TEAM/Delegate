import { sanitizePublicSafeText } from "@delegate/openviking";
import { unquotedTitleRelation } from "@delegate/model-runtime/knowledge-title";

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

const quotedTitle = /(^[ \t]{0,3}#{1,6}[ \t]+)?《([^《》\r\n]{2,64})》/gmu;

// Keep quoted and unquoted names in the same request independent. In particular,
// do not allow an unquoted substring to match inside a quoted sequel's title.
function titleRequest(query: string) {
  const focus = normalize(query);
  const requested = new Set(Array.from(focus.matchAll(quotedTitle), m => m[2]!).slice(0, 12));
  const unquoted = focus.replace(quotedTitle, " ");
  const relation = (title: string) => requested.has(title) ? "exact" : unquotedTitleRelation(unquoted, title);
  return { focus, requested, relation };
}

// ICU may split a Chinese title entirely into individual characters. Match
// intact published labels locally, without forwarding user text to the provider.
export function knowledgeTitleMatcher(query: string, requestText = "") {
  const { relation } = titleRequest(query);
  const phrases = fragmentedPhrases(query);
  const supplemental = fragmentedPhrases(requestText);
  return (text: string, documentTitle: string) => {
    const label = normalize(documentTitle.trim());
    if (label.length >= 3 && relation(label) === "exact") return 3;
    let mention = false;
    for (const [, heading, title] of text.matchAll(quotedTitle)) {
      if (relation(normalize(title!)) !== "exact") continue;
      if (heading) return 2;
      mention = true;
    }
    if (mention || matchesShortPhrase(text, phrases)) return 1;
    // Only the visitor mentioned this constraint. Fill spare slots, without
    // displacing evidence for the specific fact this tool call requested.
    return matchesShortPhrase(text, supplemental) ? 0.5 : 0;
  };
}

// ICU may split an entire constraint into isolated Han characters. Keep
// adjacent four-character windows, never across punctuation or a work title.
function fragmentedPhrases(...queries: string[]) {
  const phrases = new Set<string>();
  for (const value of queries) {
    if (!value || /[《》]/u.test(value)) continue;
    let run: string[] = [];
    for (const { segment } of segmenter.segment(normalize(value.slice(0, 2000)))) {
      if (!/^\p{Script=Han}$/u.test(segment)) { run = []; continue; }
      run.push(segment);
      if (run.length === 4) {
        phrases.add(run.join(""));
        run.shift();
        if (phrases.size >= 48) return phrases;
      }
    }
  }
  return phrases;
}

function matchesShortPhrase(text: string, phrases: Set<string>) {
  if (!phrases.size || text.length > maxUnitLength) return false;
  const body = normalize(text).replace(quotedTitle, " ");
  for (const phrase of phrases) if (body.includes(phrase)) return true;
  return false;
}

// Never join across punctuation, lines or otherwise unrelated passages.
function titleAnchors(query: string, text: string) {
  const { focus, requested, relation } = titleRequest(query);
  const anchors = new Set<string>();
  let differentEdition = false;
  for (const [, , name] of text.matchAll(quotedTitle)) {
    const title = normalize(name!);
    const matchKind = relation(title);
    if (matchKind === "different") differentEdition = true;
    if (matchKind === "exact") {
      anchors.add(`《${title}》`);
      if (anchors.size === 12) break;
    }
  }
  if (anchors.size) return [...anchors];
  if (differentEdition) return null;
  // A longer title containing a shorter one is not the same work.
  if (requested.size) return [...requested];
  if (/^\p{Script=Han}{3,32}$/u.test(focus) && !knowledgeQueryWords(focus).length) return [focus];
  return [];
}

/** A bounded excerpt from the authorized publication, preserving line/list breaks. */
export function selectKnowledgePassage(safeText: string, query: string | readonly string[], allowShortDocument = false, documentTitle?: string, requestText = "") {
  if (!sanitizePublicSafeText(safeText, maxPassageLength)) return null;
  const titles = typeof query === "string" ? titleAnchors(query, safeText) : [];
  if (!titles) return null;
  const terms = typeof query === "string" ? knowledgePassageTerms(query) : query;
  // A short reference can distribute a single answer across several headings.
  // A literal heading or document request is evidence of relevance on its own.
  const focus = typeof query === "string" ? normalize(query) : "";
  const short = safeText.trim().length <= maxUnitLength;
  // Multiple verified title anchors can be in separate sections. Keep the
  // original short reference intact instead of returning only the first tie.
  if (short && titles.length > 1 && titles.every(title => title.startsWith("《"))) {
    return { text: safeText.trim() };
  }
  const exactLabel = (label: string) => {
    const key = normalize(label.trim());
    return key.length >= 3 && focus.includes(key);
  };
  if (short && documentTitle && exactLabel(documentTitle) && (!titles.length || titles.includes(normalize(documentTitle)))) {
    return { text: safeText.trim() };
  }
  if (short && !titles.length && typeof query === "string" && matchesShortPhrase(safeText, fragmentedPhrases(query, requestText))) {
    return { text: safeText.trim() };
  }
  if (!terms.length && !titles.length) {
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
      if (short && !titles.length && heading && exactLabel(heading)) return { text: safeText.trim(), heading };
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
    if (titles.length) {
      const section = normalize(unit.heading ?? "");
      const matchesTitle = (value: string) => titles.some(title => title.startsWith("《")
        ? value.includes(title)
        : value.replace(/《[^《》\r\n]{1,128}》/gu, "").includes(title));
      const inBody = matchesTitle(body);
      if (!inBody && !matchesTitle(section)) continue;
      const score = (inBody ? 50 : 0) + termMatchers.filter(matches => matches(body)).length;
      if (!best || score > best.score) best = { index, score };
      continue;
    }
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
  if (short && !titles.length) return { text: safeText.trim(), ...(match.heading ? { heading: match.heading } : {}) };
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
