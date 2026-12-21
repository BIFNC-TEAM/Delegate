import type { PublicDirectoryCard } from "@delegate/web-data";
const topics = [
  {
    key: "product",
    label: "产品规划与评审",
    words: [
      "产品",
      "需求分析",
      "原型",
      "prd",
      "mvp",
      "第一版",
      "评审",
      "交互",
      "用户研究",
    ],
  },
  {
    key: "design",
    label: "设计与品牌",
    words: ["设计", "视觉", "海报", "logo", "品牌", "ui", "插画", "界面"],
  },
  {
    key: "sales",
    label: "销售与获客",
    words: ["销售", "获客", "渠道", "商机", "转化", "客户拓展"],
  },
  {
    key: "nutrition",
    label: "营养与饮食",
    words: ["营养", "饮食", "膳食", "减脂", "减肥", "三餐"],
  },
  {
    key: "tech",
    label: "开发与自动化",
    words: [
      "编程",
      "代码",
      "开发",
      "程序",
      "接口",
      "api",
      "自动化",
      "技术",
      "网站搭建",
    ],
  },
  {
    key: "content",
    label: "写作与内容",
    words: [
      "文案",
      "写作",
      "自媒体",
      "文章",
      "内容创作",
      "脚本",
      "小红书",
      "公众号",
    ],
  },
  {
    key: "finance",
    label: "财务与金融",
    words: ["财务", "会计", "税务", "财税", "金融"],
  },
  {
    key: "education",
    label: "学习与培训",
    words: ["学习", "课程", "教育", "培训", "辅导"],
  },
  { key: "legal", label: "法律与合同", words: ["法律", "合同", "法务"] },
];
const normalize = (value: string) =>
  value.normalize("NFKC").trim().toLocaleLowerCase();
function idQuery(value: string, origin: string) {
  if (/^\d+$/.test(value)) return value;
  if (value.startsWith("/reps/"))
    return /^\/reps\/([1-9]\d{6})\/?$/.exec(value)?.[1] ?? "";
  if (!/^https?:\/\//.test(value)) return null;
  try {
    const url = new URL(value);
    return url.origin === origin
      ? (/^\/reps\/([1-9]\d{6})\/?$/.exec(url.pathname)?.[1] ?? "")
      : "";
  } catch {
    return "";
  }
}
export function searchCards(
  cards: PublicDirectoryCard[],
  value: string,
  origin: string,
) {
  const text = normalize(value),
    id = idQuery(text, origin);
  if (id !== null) return cards.filter((card) => card.slug === id);
  const terms = text.split(/\s+/).filter(Boolean);
  return cards.filter((c) =>
    terms.every((term) =>
      normalize([c.name, c.intro, c.creator].join(" ")).includes(term),
    ),
  );
}
function hasWord(text: string, word: string) {
  return /^[a-z]+$/.test(word)
    ? new RegExp("(^|[^a-z0-9])" + word + "([^a-z0-9]|$)", "i").test(text)
    : text.includes(word);
}
export function matchTask(
  cards: PublicDirectoryCard[],
  value: string,
  origin: string,
) {
  const text = normalize(value);
  if (idQuery(text, origin) !== null)
    return searchCards(cards, text, origin).map((card) => ({
      card,
      reasons: ["ID 精确匹配"],
      missing: [],
      score: 1,
    }));
  const requested = topics.filter((t) => t.words.some((w) => hasWord(text, w)));
  const budget =
    text.match(
      /预算\s*(?:不超过|最多|约|为|是|[:：])?\s*[¥￥]?\s*(\d+(?:\.\d{1,2})?)/,
    ) ?? text.match(/(\d+(?:\.\d{1,2})?)\s*(?:元|块)\s*(?:以内|以下)/);
  // For services outside the topic dictionary match the visitor's actual phrase.
  // All fragments must occur in public service text, never in private draft data.
  const phrases = requested.length ? [] : (budget ? text.replace(budget[0], "") : text)
    .replace(/^(?:我想找|我需要|我想要|我想|帮我找|想找|需要|希望)\s*/, "")
    .split(/[\s,。!?、;]+/u)
    .filter(part => /[\p{L}]/u.test(part) && Array.from(part).length >= 2);
  return cards
    .flatMap((card) => {
      const service = normalize(
        [
          card.name,
          card.intro,
          ...card.publicQuestions,
          ...card.offers.map((o) => o.name + " " + (o.description ?? "")),
        ].join(" "),
      );
      const matches = requested.filter((topic) =>
        topic.words.some((w) => hasWord(service, w)),
      );
      const price =
        card.mode === "FREE"
          ? 0
          : Math.min(...card.offers.map((o) => o.amountCents));
      if (budget && (!Number.isFinite(price) || price > Math.round(Number(budget[1]) * 100))) return [];
      const literalMatch = phrases.length > 0 && phrases.every(part => service.includes(part));
      if (!matches.length && !literalMatch) return [];
      const reasons = literalMatch
        ? ["公开资料包含「" + phrases.join("、") + "」"]
        : matches.map(t => "公开资料包含「" + t.label + "」相关内容");
      if (budget)
        reasons.push(
          price === 0
            ? "提供免费服务"
            : "套餐 ¥" + price / 100 + " 起，在预算范围内",
        );
      return [
        {
          card,
          reasons,
          missing: requested
            .filter((t) => !matches.includes(t))
            .map((t) => t.label),
          score:
            matches.length * 10 +
            requested
              .flatMap((t) => t.words)
              .filter((w) => hasWord(service, w) && hasWord(text, w)).length,
        },
      ];
    })
    .sort(
      (a, b) => b.score - a.score || a.card.slug.localeCompare(b.card.slug),
    );
}
