import { z } from "zod";
export { visitorGuides, featuredQuestions } from "./visitor-guides";

export const boundaryPresets = [
  {
    id: "appointment",
    name: "见面与会议安排",
    description: "确认或更改见面、会议时间",
    action: "approve",
    example: "想约你下周三下午两点开个会，可以吗？",
  },
  {
    id: "discount",
    name: "特殊报价与折扣",
    description: "折扣、特殊报价或付款条件变更",
    action: "approve",
    example: "这次合作可以给我打八折吗？",
  },
  {
    id: "scope",
    name: "额外交付与承诺",
    description: "超出既定服务范围的交付或保证",
    action: "approve",
    example: "能额外帮我们执行推广，并保证获客效果吗？",
  },
  {
    id: "dispute",
    name: "投诉与争议",
    description: "需要本人协商处理的服务问题",
    action: "handoff",
    example: "这次交付没有达到约定，我想和负责人沟通。",
  },
  {
    id: "human",
    name: "希望与你本人交流",
    description: "访客明确提出由创建者本人接待",
    action: "handoff",
    example: "我想直接和你本人聊一聊，可以吗？",
  },
] as const;
export const boundaryLabels = {
  approve: "需要我审批",
  handoff: "需要我接手",
  decline: "不提供此类服务",
};
export const channelDraftSchema = z.object({
  publicMode: z.boolean(),
  groupActivation: z.enum(["mention_only", "reply_or_mention", "always"]),
});

export const knowledgeSettingsSchema = z
  .object({
    version: z.literal(1),
    channels: channelDraftSchema.optional(),
    files: z
      .array(
        z.object({
          id: z.string().min(1).max(100),
          allowDownload: z.boolean(),
        }),
      )
      .max(200),
    featuredFaqIds: z.array(z.string().min(1)).max(3),
    faqSources: z.record(z.string().max(100), z.string().max(600)).optional(),
    boundaries: z
      .array(
        z.object({
          id: z.string().min(1).max(100),
          request: z.string().trim().max(200),
          action: z.enum(["approve", "handoff", "decline"]),
        }),
      )
      .max(50),
  })
  .superRefine((value, ctx) => {
    for (const ids of [
      value.files.map((f) => f.id),
      value.featuredFaqIds,
      value.boundaries.map((b) => b.id),
    ]) {
      if (new Set(ids).size !== ids.length)
        ctx.addIssue({ code: "custom", message: "配置中存在重复项目。" });
    }
    if (
      boundaryPresets.some((p) => !value.boundaries.some((b) => b.id === p.id))
    )
      ctx.addIssue({ code: "custom", message: "请保留完整的预设服务边界。" });
    if (
      value.boundaries.some(
        (b) => !boundaryPresets.some((p) => p.id === b.id) && !b.request,
      )
    )
      ctx.addIssue({ code: "custom", message: "请填写自定义请求。" });
  });
export type KnowledgeSettings = z.infer<typeof knowledgeSettingsSchema>;
export function defaultKnowledgeSettings(
  ids: string[] = [],
): KnowledgeSettings {
  return {
    version: 1,
    files: ids.map((id) => ({ id, allowDownload: false })),
    featuredFaqIds: [],
    boundaries: boundaryPresets.map((p) => ({
      id: p.id,
      request: "",
      action: p.action,
    })),
  };
}
export function normalizeFaqQuestion(value: string) {
  // Only remove incidental input padding; punctuation, case and wording stay significant.
  return value.trim();
}

// Only these representative draft fields can be changed from the owner dialog.
export const ownerSuggestionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("intro"),
    value: z.string().trim().min(1).max(500),
  }),
  z.object({
    kind: z.literal("tone"),
    value: z.string().trim().min(1).max(600),
  }),
  z.object({
    kind: z.literal("boundary"),
    ruleId: z.enum(["appointment", "discount", "scope", "dispute", "human"]),
    action: z.enum(["approve", "handoff", "decline"]),
  }),
  z.object({ kind: z.literal("name"), value: z.string().trim().min(1).max(60).regex(/^[^\r\n]+$/) }),
  z.object({ kind: z.literal("identity"), value: z.string().trim().min(1).max(1200) }),
  z.object({ kind: z.literal("languages"), value: z.enum(["zh", "en", "zh,en"]) }),
  z.object({ kind: z.literal("handoffPrompt"), value: z.string().trim().min(1).max(600) }),
  z.object({ kind: z.literal("handoffHours"), value: z.number().int().positive().max(2147483647) }),
]);
export const ownerChangeSchema = z.discriminatedUnion("kind", [
  ...ownerSuggestionSchema.options,
  z.object({
    kind: z.literal("faq"),
    question: z.string().trim().min(1).max(100),
    answer: z.string().trim().min(1).max(2000),
    id: z.string().uuid(),
  }),
]);
export type OwnerChange = z.infer<typeof ownerChangeSchema>;

export function ownerChangeMatches(change: OwnerChange, draft: {
  name: string; tagline: string; tone: string; languages: readonly string[];
  handoffPrompt: string; contract: { handoffWindowHours: number };
  knowledgePack: { identitySummary: string; faq: readonly { id?: string; title: string; summary: string }[] };
  knowledgeSettings?: KnowledgeSettings;
}) {
  switch (change.kind) {
    case "name": return draft.name === change.value;
    case "intro": return draft.tagline === change.value;
    case "tone": return draft.tone === change.value;
    case "identity": return draft.knowledgePack.identitySummary === change.value;
    case "languages": return draft.languages.join(",") === change.value;
    case "handoffPrompt": return draft.handoffPrompt === change.value;
    case "handoffHours": return draft.contract.handoffWindowHours === change.value;
    case "boundary": return draft.knowledgeSettings?.boundaries.some(
      b => b.id === change.ruleId && b.action === change.action,
    ) ?? false;
    case "faq": return draft.knowledgePack.faq.some(
      f => f.id === change.id && f.title === change.question && f.summary === change.answer,
    );
  }
}

/** Build identical, bounded model input for a draft and an immutable version. */
export function previewProfile(current: {
  languages?: readonly string[]; handoffPrompt?: string; contract?: { handoffWindowHours: number };
  name: string; tagline: string; tone: string;
  knowledgePack: { identitySummary: string; faq: readonly { title: string; summary: string }[] };
  knowledgeSettings?: KnowledgeSettings;
}, ownerName: string, question: string) {
  let remaining = 10000;
  const faq = [...current.knowledgePack.faq].sort((a, b) =>
    Number(question.includes(b.title)) - Number(question.includes(a.title)),
  ).slice(0, 20).flatMap(item => {
    const summary = item.summary.slice(0, Math.min(2000, remaining));
    remaining -= summary.length;
    return summary ? [{ title: item.title.slice(0, 100), summary }] : [];
  });
  return {
    name: current.name.slice(0, 80), ownerName: ownerName.slice(0, 160),
    intro: current.tagline.slice(0, 500), tone: current.tone.slice(0, 600),
    languages: current.languages?.join(",").slice(0, 64),
    handoffPrompt: current.handoffPrompt?.slice(0, 600),
    handoffHours: current.contract?.handoffWindowHours,
    identity: current.knowledgePack.identitySummary.slice(0, 1200), faq,
    boundaries: (current.knowledgeSettings ?? defaultKnowledgeSettings()).boundaries,
  };
}

// Detect only explicit requests. Service rules and permissions remain server decisions.
export function requestsHumanContact(value: string) {
  const text = value.normalize("NFKC").trim();
  if (/不要|不用|不需要|不想|取消|怎么|如何|是否|能否介绍|是什么意思|流程|条件|费用|how (?:can|do)|don't|do not/iu.test(text)) return false;
  return /^(?:人工(?:服务|接待|客服|帮助)?|转人工|找人工)[?!。]*$|(?:转接?|联系|找|申请|请求|接入|需要|安排|叫|想要|我要|请|接通)(?:一下|一位|个|到|下|由)?(?:真人|人工(?!智能|成本|材料|费|工资))(?:服务|接待|客服|帮助|介入|接手)?|(?:想|要|希望|请|让|找|联系|需要|申请|跟|和|向).{0,10}(?:负责人|你本人|创建者|本人).{0,10}(?:接待|接手|沟通|联系|聊|申请|谈|交流|处理)|(?:提交|发起)(?:一个|一份)?(?:人工|服务)请求|(?:connect me|speak|talk|transfer me|request|need).{0,20}(?:human|real person|live agent)/iu.test(text);
}
