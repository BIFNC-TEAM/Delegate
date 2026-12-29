import { describe, expect, it } from "vitest";
import {
  defaultKnowledgeSettings,
  ownerChangeMatches,
  ownerChangeSchema,
} from "@delegate/domain/representative-knowledge-settings";
import {
  examples,
  parseOwnerCommand,
  proposeBoundary,
  proposeFaq,
} from "../app/dashboard/representative-owner-commands";
import type { RepresentativeSetupSnapshot } from "../app/dashboard/dashboard-representative-setup";

const draft = {
  name: "历史科普小助手",
  languages: ["zh"], handoffPrompt: "稍后联系", contract: { handoffWindowHours: 12 },
  tagline: "产品咨询",
  tone: "专业、稳重",
  knowledgeSettings: defaultKnowledgeSettings(),
  knowledgePack: { faq: [], identitySummary: "产品经理" },
} as unknown as RepresentativeSetupSnapshot;
const parse = (text: string) => parseOwnerCommand(text, draft);
describe("创建者管理对话指令", () => {
  it.each([
    ["把代理名称改为历史科普教育助手", "name", "历史科普教育助手"],
    ["是，帮我把代理名称改为历史科普教育助手！", "name", "历史科普教育助手"],
    ["请将对外代理名字改成「新课堂！」。", "name", "新课堂！"],
    ["以后你就叫知史", "name", "知史"],
    ["把创建者身份简介改成历史老师", "identity", "历史老师"],
    ["把简介改成我提供历史知识问答。", "intro", "我提供历史知识问答。"],
    ["表达风格改为少用术语，多举例子", "tone", "少用术语，多举例子"],
    ["支持语言切换到英语", "languages", "en"],
    ["语言设为中英双语", "languages", "zh,en"],
    ["人工接管提示语改为请留下具体需求。", "handoffPrompt", "请留下具体需求。"],
    ["把人工评估时窗调整为 24 小时", "handoffHours", 24],
  ])("只为指定字段生成提案 %s", (text, kind, value) => {
    const change = parse(String(text)).proposal!.change;
    expect(change).toEqual({ kind, value });
    expect(ownerChangeMatches(change, draft)).toBe(false);
    expect(ownerChangeSchema.parse(change)).toEqual(change);
  });
  it("只对同名给出相同值提示，草稿与公开版本分开", () => {
    const same = parse("把名称改成历史科普小助手");
    expect(same.proposal).toBeUndefined();
    expect(same.message).toContain("历史科普小助手");
    expect(same.message).toContain("未写入或发布");
    expect(ownerChangeMatches({ kind: "name", value: draft.name }, draft)).toBe(true);
    expect(ownerChangeMatches({ kind: "name", value: draft.tone }, draft)).toBe(false);
  });
  it.each([
    ["不要把名称改成小助手", "没有更改"], ["把语言设为俄语", "中英双语"],
    ["名称改为" + "字".repeat(61), "60"], ["人工评估时窗改为0小时", "正整数"],
    ["把名称改为讲堂，同时把简介改为老师", "一次"], ["修改套餐价格", "价格"],
    ["代理名称改成甲或者乙", "确认一个"], ["改名为课堂并直接发布", "分别确认"],
    ["帮我修改代理名称", "提供新的内容"], ["直接发布", "发布检查"],
    ["开启长期记忆", "高级设置"], ["更换头像", "上传"], ["关闭公开访问", "发布与渠道"],
  ])("阻止无效修改并给出原因 %s", (text, reason) => {
    expect(parse(text).proposal).toBeUndefined();
    expect(parse(text).message).toContain(reason);
  });
  it("新增问答只生成一个待确认的条目", () => {
    const proposal = parse("添加常见问题：怎么预约？答案：请发起人工申请。").proposal!;
    expect(proposal.change).toMatchObject({ kind: "faq", question: "怎么预约？", answer: "请发起人工申请。" });
    expect(ownerChangeMatches(proposal.change, draft)).toBe(false);
  });
  it("三条示例分别生成修改、识别相同值、生成表达风格", () => {
    expect(parse(examples[0]!).proposal?.change).toEqual({
      kind: "boundary",
      ruleId: "appointment",
      action: "decline",
    });
    expect(parse(examples[1]!).message).toContain("无需重复");
    const tone = parse(examples[2]!).proposal!;
    expect(ownerChangeSchema.parse(tone.change)).toMatchObject({
      kind: "tone",
    });
    expect(tone.before).toBe(draft.tone);
  });
  it("见面和会议用同一条规则，先确认范围", () => {
    const parsed = parse("见面不提供服务");
    expect(parsed.proposal).toBeUndefined();
    expect(
      proposeBoundary(parsed.clarify!, draft).proposal?.change,
    ).toMatchObject({ ruleId: "appointment", action: "decline" });
  });
  it.each([
    "折扣改成拒绝，投诉也拒绝",
    "只有超过五千元的报价才让我审批",
    "周末见面和会议都不提供服务",
    "不要把折扣设为不提供",
    "审批还是转人工？",
    "不要把折扣改成拒绝",
    "别转人工处理投诉",
    "不要换成简洁直接",
    "折扣让我审批，表达简洁直接",
    "请把简介改为产品顾问，同时把折扣改为拒绝",
    "帮我查询订单",
    "a".repeat(1001),
  ])("不能确定单一意图时只回复", (text) => {
    expect(parse(text).proposal).toBeUndefined();
  });
  it("替换明确的简介，保留正文；校验长度", () => {
    expect(parse("请把简介改为：协助审核方案").proposal?.after).toBe(
      "协助审核方案",
    );
    expect(parse("简介改为" + "字".repeat(501)).proposal).toBeUndefined();
  });
  it("FAQ 严格去重，保留标点不同的问题，校验答案长度", () => {
    const withFaq = {
      ...draft,
      knowledgePack: {
        ...draft.knowledgePack,
        faq: [
          {
            id: "q",
            kind: "faq" as const,
            title: "能见面吗？",
            summary: "先审批",
          },
        ],
      },
    };
    expect(
      proposeFaq(" 能见面吗？ ", "可以", withFaq).proposal,
    ).toBeUndefined();
    expect(
      proposeFaq("能见面吗", "先审批", withFaq).proposal?.change,
    ).toMatchObject({ kind: "faq", answer: "先审批" });
    expect(
      proposeFaq("问题", "a".repeat(2001), draft).proposal,
    ).toBeUndefined();
  });
});
