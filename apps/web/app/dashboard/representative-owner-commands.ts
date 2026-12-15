import { expressionStyles } from "@delegate/domain/representative-onboarding";
import {
  boundaryLabels,
  boundaryPresets,
  type OwnerChange,
} from "@delegate/domain/representative-knowledge-settings";
import type { RepresentativeSetupSnapshot as Draft } from "./dashboard-representative-setup";

export const examples = [
  "以后见面和会议都不提供这类服务。",
  "涉及特殊报价和折扣，先让我审批。",
  "回答简洁直接一些，先说重点。",
];
type Boundary = Extract<OwnerChange, { kind: "boundary" }>;
export type Suggestion = {
  change: OwnerChange;
  title: string;
  location: string;
  before: string;
  after: string;
  reply?: string;
};
type Parsed = { message: string; proposal?: Suggestion; clarify?: Boundary };
const scopes: Record<Boundary["ruleId"], RegExp> = {
  appointment: /见面|会议|开会|约我|预约|面谈/,
  discount: /报价|折扣|优惠|付款条件|打.{0,3}折/,
  scope: /额外交付|额外.*承诺|保证.*效果/,
  dispute: /投诉|争议/,
  human: /本人交流|本人接待|人工接待|人工服务/,
};
export function proposeBoundary(change: Boundary, d: Draft): Parsed {
  const preset = boundaryPresets.find((r) => r.id === change.ruleId)!;
  const before =
    d.knowledgeSettings?.boundaries.find((r) => r.id === change.ruleId)
      ?.action ?? preset.action;
  if (before === change.action)
    return {
      message:
        "「" +
        preset.name +
        "」在当前草稿中已经是“" +
        boundaryLabels[before] +
        "”，无需重复修改。",
    };
  const replies = {
    approve:
      "这件事需要本人确认。我会先整理你的需求并提交审批，确认结果会再告诉你。",
    decline: "抱歉，目前不提供这类服务。我可以继续帮你了解已提供的服务范围。",
    handoff: d.handoffPrompt || "这件事适合由本人和你继续沟通。",
  };
  return {
    message: "我整理了一项配置调整。请核对范围和处理方式，确认后再应用。",
    proposal: {
      change,
      title: preset.name,
      location: "02 知识与规则 / 服务边界",
      before: boundaryLabels[before],
      after: boundaryLabels[change.action],
      reply: replies[change.action],
    },
  };
}
export function proposeFaq(question: string, answer: string, d: Draft): Parsed {
  if (d.knowledgePack.faq.some((f) => f.title.trim() === question.trim()))
    return { message: "这条问题已在常见问题中，无需重复添加。" };
  if (
    !question.trim() ||
    question.length > 100 ||
    !answer.trim() ||
    answer.length > 2000
  )
    return { message: "请先在常见问题配置中整理问题和答案的长度。" };
  return {
    message:
      "我把刚才的测试问答整理成了一条待确认内容。加入后不会自动占用输入框上方的 Top 3 位置。",
    proposal: {
      change: { kind: "faq", question, answer, id: crypto.randomUUID() },
      title: question,
      location: "02 知识与规则 / 常见问题",
      before: "新增一条问答",
      after: answer,
    },
  };
}
export function parseOwnerCommand(text: string, d: Draft): Parsed {
  const unsupported = {
    message: "请明确要修改的项目和处理方式，例如“特殊报价和折扣都先让我审批”。",
  };
  text = text.trim();
  if (!text || text.length > 1000)
    return { message: "请将指令控制在 1–1,000 字。" };
  const intro = text.match(
    /^(?:请)?(?:把|将)?(?:对外代理)?简介(?:改为|改成|修改为|设为)[：:\s]*(.+)$/s,
  );
  if (intro) {
    const value = intro[1]!.trim();
    if (
      /(?:同时|顺便|另外|再把|并将|以及把).*(?:风格|简介|审批|接手|拒绝)/.test(
        value,
      )
    )
      return { message: "请一次调整一项。" };
    if (!value || value.length > 500)
      return { message: "简介需要填写 1–500 字。" };
    if (value === d.tagline) return { message: "当前草稿已经使用这段简介。" };
    return {
      message: "这是准备替换的简介，请确认内容是否准确。",
      proposal: {
        change: { kind: "intro", value },
        title: "对外代理简介",
        location: "01 基本信息 / 对外代理简介",
        before: d.tagline,
        after: value,
      },
    };
  }
  if (/[?？]|是不是|能否|要不要|还是|二选一/.test(text)) return unsupported;
  if (
    /如果|只有|仅限|除非|超过|低于|高于|以外|除了|仅在|周末|工作日|本周|这一次|仅这次/.test(
      text,
    )
  ) {
    return {
      message:
        "这条指令限定了条件。当前服务边界会用于这类请求的每一次处理，请确认要统一设置的范围。",
    };
  }
  if (
    /(?:不要|别|不能|不再|取消|不需要|不用|无需).{0,8}(?:审批|拒绝|不提供|不接受|确认|接手|转人工|简洁|简短|幽默|专业|亲切|耐心)/.test(
      text,
    )
  )
    return unsupported;
  const rules = boundaryPresets.filter((r) => scopes[r.id].test(text));
  const tones = expressionStyles.filter(
    (t) =>
      text.includes(t.name) ||
      (t.name === "简洁直接" && /简短|简洁|短一点|先说重点/.test(text)),
  );
  const actions: Boundary["action"][] = [];
  if (/不提供|不接受|拒绝|取消.*服务|都不要|不再接|关闭/.test(text))
    actions.push("decline");
  if (/审批|确认|我决定|我同意|先问我/.test(text)) actions.push("approve");
  if (/接手|转人工|转交.*本人/.test(text)) actions.push("handoff");
  if (
    rules.length > 1 ||
    tones.length > 1 ||
    (tones.length && (actions.length || rules.length)) ||
    actions.length > 1
  )
    return { message: "这句话涉及多种范围或处理方式。请一次调整一项。" };
  if (rules[0]) {
    if (!actions[0])
      return {
        message:
          "你希望这类请求怎样处理？可以说“不提供这类服务”“先让我审批”或“转交给我接手”。",
      };
    const change: Boundary = {
      kind: "boundary",
      ruleId: rules[0].id,
      action: actions[0],
    };
    if (
      change.ruleId === "appointment" &&
      !(/见面|面谈/.test(text) && /会议|开会/.test(text))
    )
      return {
        message:
          "目前配置中的「见面与会议安排」是一条合并规则。你希望线下见面和线上会议都采用这项处理方式吗？",
        clarify: change,
      };
    return proposeBoundary(change, d);
  }
  if (tones[0]) {
    const value = tones[0].text;
    if (d.tone === value)
      return { message: "当前草稿已经使用这套表达风格，无需重复修改。" };
    return {
      message: "我会保留原有服务范围，调整表达方式。下面是准备写入配置的内容。",
      proposal: {
        change: { kind: "tone", value },
        title: "表达风格",
        location: "01 基本信息 / 对外代理表达风格",
        before: d.tone,
        after: value,
      },
    };
  }
  if (/常见问题|问答/.test(text))
    return {
      message:
        "先打开「预览与测试」，测试一条服务边界；得到明确答复后，再点击“整理为常见问题”。",
    };
  return {
    message:
      "这里支持调整服务边界、表达风格和简介，也可以把试聊答复整理成常见问题。请具体说说你想改哪一项。",
  };
}
