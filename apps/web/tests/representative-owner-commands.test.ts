import { describe, expect, it } from "vitest";
import {
  defaultKnowledgeSettings,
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
  tagline: "产品咨询",
  tone: "专业、稳重",
  knowledgeSettings: defaultKnowledgeSettings(),
  knowledgePack: { faq: [] },
} as unknown as RepresentativeSetupSnapshot;
const parse = (text: string) => parseOwnerCommand(text, draft);
describe("创建者管理对话指令", () => {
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
