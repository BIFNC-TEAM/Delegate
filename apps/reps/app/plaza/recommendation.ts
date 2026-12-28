import type { PublicDirectoryCard } from "@delegate/web-data";
import { judgePublicServices } from "@delegate/model-runtime";
import { searchCards, idQuery } from "./search";

export type Recommendation = {
  card: PublicDirectoryCard;
  reasons: string[];
  missing: string[];
};

function budget(task: string) {
  const text = task.normalize("NFKC").replace(/(?<=\d),(?=\d{3})/g, "");
  if (/(?:只要|只找|必须|仅限|只想要|希望是)免费|不要收费|不花钱|免费(?:的|使用|服务)|^免费/.test(text)) return 0;
  const value = text.match(/(?:预算|不超过|不高于|至多|最多|上限)\s*(?:不超过|不高于|最多|上限|大概|约|为|是|:)?\s*¥?\s*(\d+(?:\.\d{1,2})?)/)
    ?? text.match(/(\d+(?:\.\d{1,2})?)\s*(?:元|块)\s*(?:以内|以下|内)/);
  return value ? Math.round(Number(value[1]) * 100) : null;
}

function quote(value: unknown, sources: string[], max: number): value is string {
  return typeof value === "string" && value.trim().length >= 2 && value.length <= max &&
    sources.some(s => s.includes(value));
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// The model can select an index and source spans. It cannot supply a card, price, URL or prose.
export async function recommendServices(cards: PublicDirectoryCard[], task: string, origin: string,
  judge = judgePublicServices, signal?: AbortSignal): Promise<Recommendation[]> {
  if (idQuery(task.normalize("NFKC").toLowerCase(), origin) !== null) {
    return searchCards(cards, task, origin).map(card => ({card, reasons: ["ID 精确匹配"], missing: []}));
  }
  const ceiling = budget(task);
  const eligible = cards.flatMap(card => {
    const price = card.mode === "FREE" ? 0 : Math.min(...card.offers.map(p => p.amountCents));
    if (ceiling !== null && !(price <= ceiling)) return [];
    const text = [card.name, card.intro, ...card.publicQuestions,
      ...card.offers.flatMap(p => [p.name, p.description ?? ""])].filter(Boolean);
    return [{card, price, text}];
  });
  const accepted: (Recommendation & {score: number})[] = [];
  // Never silently return the first page if the directory exceeds the call budget.
  if (eligible.length > 60) throw Error("plaza_capacity");
  for (let offset = 0; offset < eligible.length; offset += 10) {
    signal?.throwIfAborted();
    const batch = eligible.slice(offset, offset + 10);
    const answer = await judge(task, batch.map(row => row.text));
    if (!object(answer) || !Array.isArray(answer.results) || answer.results.length !== batch.length)
      throw Error("incomplete_matching");
    for (const [id, item] of answer.results.entries()) {
      if (!object(item) || item.id !== id || ![0,1,2].includes(Number(item.score)) || typeof item.score !== "number")
        throw Error("invalid_matching");
      if (item.score === 0) continue;
      const { card, price, text } = batch[id]!;
      const missing = item.missing ?? [];
      const need = item.need;
      const evidence = item.evidence;
      // Some providers join the name and introduction with a comma. Keep only a
      // verbatim span when the complete string is a join of verified fields.
      const source = typeof evidence === "string" && !text.some(s => s.includes(evidence)) &&
        [",", "，", "：", " "].some(sep => text.join(sep).includes(evidence))
        ? text.filter(part => evidence.includes(part)).sort((a,b) => b.length-a.length)[0] : evidence;
      if (!quote(need,[task],60) || !quote(source,text,80) || !Array.isArray(missing) ||
          !missing.every(s => quote(s,[task],60))) throw Error("ungrounded_matching");
      if (missing.some(s => s.includes(need) || need.includes(s))) continue;
      const reasons = [(item.score === 1 ? "可先了解的方向" : "匹配需求") + "「" + item.need + "」",
        "公开资料提到「" + source + "」"];
      if (ceiling !== null) reasons.push(price === 0 ? "可免费使用" : "套餐 ¥" + price/100 + " 起，起价在预算内");
      accepted.push({card, reasons, missing, score: item.score});
    }
  }
  return accepted.sort((a,b) => b.score - a.score).map(({card,reasons,missing}) => ({card,reasons,missing}));
}
