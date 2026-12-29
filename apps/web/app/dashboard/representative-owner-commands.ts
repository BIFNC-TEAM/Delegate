import { expressionStyles } from "@delegate/domain/representative-onboarding";
import {
  boundaryLabels,
  boundaryPresets,
  ownerChangeMatches,
  ownerChangeSchema,
  type OwnerChange,
} from "@delegate/domain/representative-knowledge-settings";
import type { RepresentativeSetupSnapshot as Draft } from "./dashboard-representative-setup";

export const examples = [
  "以后见面和会议都不提供这类服务。",
  "涉及特殊报价和折扣，先让我审批。",
  "回答简洁直接一些，先说重点。",
  "把代理名称改为历史科普教育助手。",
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
type Parsed = { handled?: boolean; message: string; proposal?: Suggestion; clarify?: Boundary };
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
      handled: true,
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
    return { message: "常见问题中已有同名问题。为避免覆盖已有答案，请到「知识与规则」核对后编辑。" };
  if (
    !question.trim() ||
    question.length > 100 ||
    !answer.trim() ||
    answer.length > 2000
  )
    return { message: "请先在常见问题配置中整理问题和答案的长度。" };
  return {
    message:
      "这条常见问题还未保存，请核对问题和答案。加入后不会自动占用输入框上方的 Top 3 位置。",
    proposal: {
      change: { kind: "faq", question, answer, id: crypto.randomUUID() },
      title: question,
      location: "02 知识与规则 / 常见问题",
      before: "新增一条问答",
      after: answer,
    },
  };
}
type FieldChange = Exclude<OwnerChange, { kind: "boundary" | "faq" }>;
type Field = FieldChange["kind"];
const labels: Record<Field, string> = {
  name: "对外代理名称", intro: "对外代理简介", identity: "创建者身份简介",
  tone: "表达风格", languages: "支持语言", handoffPrompt: "人工接管提示语",
  handoffHours: "人工评估时窗",
};
const languageNames: Record<string, string> = { zh: "中文", en: "英文", "zh,en": "中文、英文" };
function describe(kind: Field, value: string | number) {
  if (kind === "languages") return languageNames[value] ?? String(value);
  if (kind === "handoffHours") return value + " 小时";
  return String(value);
}

export function proposeField(change: FieldChange, d: Draft, literal = false): Parsed {
  const title = labels[change.kind];
  const fields = {
    name: d.name, intro: d.tagline, identity: d.knowledgePack.identitySummary,
    tone: d.tone, languages: d.languages?.join(","), handoffPrompt: d.handoffPrompt,
    handoffHours: d.contract?.handoffWindowHours,
  };
  const before = describe(change.kind, fields[change.kind]);
  if (ownerChangeMatches(change, d)) {
    return { message: literal
      ? "当前编辑中的" + title + "为「" + before + "」，与这次输入相同。未写入或发布任何修改。"
      : "这次生成的" + title + "与编辑中的内容相同，未产生修改。请直接指定新的内容。" };
  }
  return {
    message: "请核对" + title + "的修改。确认后才会保存。",
    proposal: {
      title, before, after: describe(change.kind, change.value), change,
      location: (change.kind.startsWith("handoff") ? "02 知识与规则 / 服务边界 / " : "01 基本信息 / ") + title,
    },
  };
}

// Exact replacements need no model inference. Keep trials and open-ended rewrites
// on the model path, and never execute a proposal until the owner confirms it.
const fieldPatterns: [Field, RegExp][] = [
  ["name", /^(?:名字|名称|名号)/],
  ["identity", /^(?:我的)?(?:创建者|本人|个人|身份)(?:身份)?(?:简介|介绍|背景)/],
  ["intro", /^(?:简介|介绍|服务简介|服务介绍)/],
  ["tone", /^(?:(?:回复|说话|回答|表达|沟通)(?:的)?)?(?:语气|风格|口吻)/],
  ["languages", /^(?:支持的?|回复|回答|服务)?语言/],
  ["handoffPrompt", /^(?:人工|真人)(?:接待|接手|接管|服务)?(?:的)?(?:提示语|提示|说明|话术)/],
  ["handoffHours", /^(?:人工|真人)?(?:评估|审核|接管|接待)(?:时窗|窗口|时长|时间)/],
];
const destinations: [RegExp, string][] = [
  [/头像/, "请到「基本信息」选择并上传头像文件。"],
  [/套餐|收费方式|打赏|定价|价格|额度|收款|支付/, "金额和权益需要单独确认，请到「价格」调整。"],
  [/记忆|任务执行|联网|执行设置|文件访问|技术操作/, "记忆和执行权限有独立的生效规则，请到「高级设置」核对并应用。"],
  [/群聊|公开访问|公开范围|下架|发布版本|发布草稿/, "公开范围、渠道与发布需核对访客可见内容，请到「发布与渠道」确认。"],
  [/知识库|知识文件|下载权限|关联文件/, "需要先选择具体文件，请到「知识与规则」管理文件及下载权限。"],
  [/账号|密码|账户|昵称|创建者名/, "账号资料需要本人操作，请进入账号设置。"],
];

export function parseDirectOwnerCommand(input: string, d: Draft): Parsed | undefined {
  const text = input.trim();
  if (!text || text.length > 1000) return { message: "请将指令控制在 1–1,000 字。" };
  if (/^(假设|假如|模拟|试聊|如果我是|作为访客|以访客身份)/.test(text)) return;
  const action = /修改|改成|改为|改名|设置|设为|换成|改一下|调整|开启|打开|关闭|启用|禁用|删除|添加|上传|更换|发布|下架|清空|切换|放开|禁止/;
  if (/^(?:请|帮我|直接|立即|马上|给我)*(?:发布|上线)(?:新版本|当前草稿|草稿|版本)?[！!。]?$/.test(text))
    return { message: "发布会改变访客看到的内容，请先到「发布与渠道」核对发布检查。" };
  if (/(?:不要|不用|不想|别|取消|无需).{0,8}(?:改|设|换|调整|开启|关闭)/.test(text))
    return { message: "没有更改配置。如需调整，请单独说明要修改的项目和新内容。" };
  const body = text.replace(/^(?:是的?|好的?|对的?|可以)[，,！!\s]+/, "")
    .replace(/^(?:麻烦|请|帮我|给我|我想|我要|你|把|将|\s)+/, "")
    .replace(/^(?:我的|你的|当前的?|这个|该)?(?:对外代理|代理|代表|助手|你)?的?\s*/, "");
  const faq = body.match(/^(?:新增|添加)(?:一条)?(?:常见问题|FAQ)[：:\s]*(.+?)[，,；;\s]*(?:答案|回答)[：:\s]+(.+)$/is);
  if (faq) return proposeFaq(faq[1]!.trim(), faq[2]!.trim(), d);
  if (/(?:同时|顺便|另外|再把|并将|以及把).{0,12}(?:改成|改为|修改为|换成|设为|开启|关闭|拒绝|审批)/.test(body) ||
      /(?:改成|改为|修改为|换成|设为|改名).+[，,；;].{0,10}(?:改成|改为|换成|设为|开启|关闭|拒绝|审批)/.test(body))
    return { message: "请一次调整一项，逐项核对后再保存。" };
  if (/(?:改为|改成|设为|换成|改名).+(?:并|然后|顺便|同时|再|并且|，)(?:直接|立即|保存并)?(?:发布|上线)/.test(body))
    return { message: "修改和发布需要分别确认。请先告诉我要改的内容，核对修改卡片后再决定是否发布。" };
  const field = fieldPatterns.find(([, re]) => re.test(body));
  const replacement = field && body.replace(field[1], "").match(/^\s*(?:修改|更改|调整|设置|改|设|换|切换)(?:一下)?(?:为|成|叫|到|是)[：:\s]*(.*)$/s);
  const rename = body.match(/^(?:改名(?:字)?(?:叫|为|成)?|更名为|以后(?:你)?(?:就)?叫|就叫)[：:\s]*(.*)$/s);
  if (rename || replacement) {
    const kind = rename ? "name" : field![0];
    let value = (rename ?? replacement)![1]!.trim();
    if (kind === "name" && /^(?:一下|一个|什么|帮我|好听|更简短|更专业|更通俗)|[?？]$/.test(value)) return;
    if (kind === "name" && !/^[“「"‘']/.test(value) && /(?:或者|还是|二选一|或是)/.test(value))
      return { message: "请确认一个完整的新名称。可以用引号标出要保留的内容。" };
    const quoted = value.match(/^(?:“(.+)”|「(.+)」|"(.+)"|‘(.+)’|'(.+)')[。！!]?$/s);
    if (quoted) value = quoted.slice(1).find(Boolean)!;
    else if (kind === "name" || kind === "languages" || kind === "handoffHours")
      value = value.replace(/[。！!]+$/, "").trim();
    if (kind === "languages") {
      const lang = value.replace(/[、,，和与及\s+]/g, "").replace(/英语/g, "英文").replace(/汉语/g, "中文");
      if (/^(中文英文|英文中文|中英(?:文)?(?:双语)?)$/.test(lang)) value = "zh,en";
      else if (lang === "中文") value = "zh";
      else if (lang === "英文") value = "en";
      else return { message: "目前可设置中文、英文或中英双语，请选择其中一种。" };
    }
    const parsed = ownerChangeSchema.safeParse({ kind, value: kind === "handoffHours"
      ? (/^\d+\s*(?:小时|h)?$/i.test(value) ? parseInt(value, 10) : NaN) : value });
    if (!parsed.success || parsed.data.kind === "boundary" || parsed.data.kind === "faq") {
      const limits = { name: 60, intro: 500, identity: 1200, tone: 600, handoffPrompt: 600, languages: 5 };
      return { message: kind === "handoffHours" ? "人工评估时窗需要填写正整数小时，例如 24 小时。"
        : "请提供有效的" + labels[kind] + "（1–" + limits[kind] + " 字）。" };
    }
    return proposeField(parsed.data, d, true);
  }
  if (/^(?:修改|更改|换个|换|改一下|改|调整|设置)(?:代理|对外代理|你的)?(?:名字|名称|简介|语言|提示语|表达风格)[!！。]?$/.test(body))
    return { message: "请提供新的内容，例如“把代理名称改为青简课堂”。" };
  if (action.test(text)) {
    const target = destinations.find(([key]) => key.test(text));
    if (target) return { message: "没有修改草稿。" + target[1] };
  }
  if (/^(?:名称|名字|简介|语言|风格|表达风格|提示语)(?:改为|改成|修改|怎么改)?[？?！!。]?$/.test(body))
    return { message: "请说明新内容，例如“把代理名称改为历史科普教育助手”。" };
}

export function parseOwnerCommand(text: string, d: Draft): Parsed {
  const direct = parseDirectOwnerCommand(text, d);
  if (direct) return direct;
  return parseRuleOrStyle(text, d);
}

export function parseRuleOrStyle(text: string, d: Draft): Parsed {
  const unsupported = {
    message: "请明确要修改的项目和处理方式，例如“特殊报价和折扣都先让我审批”。",
  };
  text = text.trim();
  if (!text || text.length > 1000)
    return { message: "请将指令控制在 1–1,000 字。" };
  if (/[?？]|是不是|能否|要不要|还是|二选一/.test(text)) return unsupported;
  if (
    /如果|只有|仅限|除非|超过|低于|高于|以外|除了|仅在|周末|工作日|本周|这一次|仅这次/.test(
      text,
    )
  ) {
    return {
      handled: true,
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
    return { handled: true, message: "这句话涉及多种范围或处理方式。请一次调整一项。" };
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
      return { handled: true, message: "当前草稿已经使用这套表达风格，无需重复修改。" };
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
      "可以调整名称、简介、身份、语言、表达风格、服务边界与人工接待说明，也可以整理常见问题。请具体说说你想改哪一项。",
  };
}
