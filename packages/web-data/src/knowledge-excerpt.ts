import { sanitizePublicSafeText } from "@delegate/openviking";

/**
 * Pick a contiguous passage from the verified version, never the provider's
 * generated summary. Check the whole document before clipping. Match only
 * locally, without disclosing additional query terms or expanding grants.
 */
export function publishedKnowledgeExcerpt(source: string, terms: readonly string[], limit = 4_000) {
  const text = sanitizePublicSafeText(source, source.length);
  if (!text || text.length <= limit) return text;
  const words = [...new Set(terms.map(term => term.normalize("NFKC").toLowerCase())
    .filter(term => term.length >= 2 && term.length <= 64))].slice(0, 16);
  if (!words.length) return sanitizePublicSafeText(text, limit);

  // Overlap so a fact spanning two windows remains eligible. Prefer the
  // passage containing the most distinct terms, then the more specific ones.
  const fullScore = words.reduce((value, word) => value + 1 + word.length / 1024, 0);
  let best = 0;
  let anchor = 0;
  for (let offset = 0; offset < text.length; offset += 240) {
    const window = text.slice(offset, offset + 400).normalize("NFKC").toLowerCase();
    let score = 0;
    for (const word of words) {
      if (window.includes(word)) score += 1 + word.length / 1024;
    }
    if (score <= best) continue;
    best = score;
    anchor = offset;
    if (best === fullScore) break;
  }
  let start = Math.max(0, anchor - 48);
  if (start && /[\uDC00-\uDFFF]/u.test(text[start]!)) start--;
  const prefix = start ? "…" : "";
  let end = Math.min(text.length, start + limit - prefix.length);
  if (end < text.length) {
    end--;
    if (/[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
  }
  return prefix + text.slice(start, end) + (end < text.length ? "…" : "");
}
