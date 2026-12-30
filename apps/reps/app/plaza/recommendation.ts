import type { PublicDirectoryCard } from "@delegate/web-data";
import { judgePublicServices } from "@delegate/model-runtime";
import { searchCards, idQuery } from "./search";

export type Recommendation = {
  card: PublicDirectoryCard;
  reasons: string[];
  missing: string[];
};

function budget(task: string) {
  // A comma can introduce a different quantity ("预算 5，100 字以内").
  // Collapse thousands groups only at the end of a monetary expression.
  const text = task.normalize("NFKC").replace(
    /(?<![\d.])\d{1,3}(?:,\d{3})+(?:\.\d+)?(?=\s*(?:元|块|以内|以下|内|[,。!?、;]|$))/g,
    amount => amount.replaceAll(",", ""),
  );
  const requirements = text.replace(/(?:不要求|不需要|不用|无需|不必|不一定要|不是必须)\s*是?\s*免费|免费\s*试用/g, "");
  if (/(?:只要|只找|必须|仅限|只想要|希望是)\s*是?\s*免费|不要收费|不花钱|免费(?:的|使用|服务)|^免费/.test(requirements)) return 0;

  // Apply every explicit ceiling before disclosing candidates. A bare count
  // such as “最多 2 个问题” describes the task, not a package price.
  let limit: number | null = null;
  for (const match of text.matchAll(/(人民币|¥)?\s*(\d+(?:\.\d+)?)\s*(元|块)?/g)) {
    const [amount, currency, value, unit] = match;
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + amount.length).trimStart();
    const monetary = currency || unit;
    const ceiling = /(?:预算|(?:预算\s*)?(?:不超过|不高于|至多|最多|上限))\s*(?:大概|约|为|是)?\s*:?\s*$/.exec(before);
    if (!ceiling && !(monetary && /^(?:以内|以下|内)/.test(after))) continue;
    if (!monetary && !ceiling?.[0].startsWith("预算") && after && !/^[,。!?、;]/.test(after)) continue;
    const cents = Math.round(Number(value) * 100);
    limit = limit === null ? cents : Math.min(limit, cents);
  }
  return limit;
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
  const trialRequest = task.normalize("NFKC").replace(/(?:不要求|不需要|不用|无需|不必|不一定要|不是必须)\s*(?:有|能|提供)?\s*免费\s*试用/g, "");
  const trialRequired = /(?:只要|只找|必须|仅限|只想要|希望是)\s*(?:能|可|可以|有|提供)?\s*免费\s*试用/.test(trialRequest);
  const eligible = cards.flatMap(card => {
    if (trialRequired && card.mode !== "FREE" && !(card.mode === "TRIAL_THEN_CREDITS" && card.freeReplies > 0)) return [];
    const price = card.mode === "FREE" ? 0 : Math.min(...card.offers.map(p => p.amountCents));
    if (ceiling !== null && (!Number.isFinite(price) || price > ceiling)) return [];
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
