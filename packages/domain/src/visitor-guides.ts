const key = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, "");

export function visitorGuides(intro: string, faq: string[], zh: boolean) {
  const seen = new Set(faq.map(key));
  const context = [intro, ...faq].join(" ");
  const questions: string[] = [];
  if (zh) {
    if (/ai\s*产品|人工智能产品/i.test(context))
      questions.push("我有个 AI 产品想法，第一版先做什么？");
    if (/ai.*回答/i.test(context))
      questions.push("AI 的回答不理想，能帮我看看问题在哪吗？");
    if (/产品评审/.test(context))
      questions.push("我想请你看看产品，该准备什么？");
    if (/维修|售后|保修/.test(context))
      questions.push("产品需要维修，我该怎么申请？");
    if (/报价|采购|选购|产品咨询/.test(context))
      questions.push("能帮我选个合适的产品吗？");
    if (/合作|商务/.test(context))
      questions.push("想聊聊合作，需要先介绍哪些情况？");
    if (/预约|见面/.test(context))
      questions.push("我想预约一次沟通，怎么安排？");
    if (/减重|减肥|健身/.test(context))
      questions.push("刚开始调整饮食和运动，先做什么好？");
    questions.push(
      "你能帮我做什么？",
      "我该从哪里开始？",
      "需要准备哪些信息？",
      "可以先帮我理理思路吗？",
    );
  } else {
    if (/warranty|repair/i.test(context))
      questions.push("How do I request a repair?");
    if (/pricing|quote/i.test(context))
      questions.push("What do you need for a quote?");
    questions.push(
      "What can you help me with?",
      "Where should I start?",
      "What should I prepare?",
      "Can we talk through my options?",
    );
  }
  return questions
    .filter((q) => {
      if (seen.has(key(q))) return false;
      seen.add(key(q));
      return true;
    })
    .slice(0, 3);
}

export function featuredQuestions<T extends { id: string; title: string }>(
  faq: readonly T[], ids: readonly string[] = [],
): T[] {
  const byId = new Map(faq.map(item => [item.id, item]));
  const seen = new Set<string>();
  return ids.flatMap(id => {
    const item = byId.get(id);
    const title = item?.title.trim();
    if (!item || !title || seen.has(title)) return [];
    seen.add(title);
    return [item];
  }).slice(0, 3);
}
