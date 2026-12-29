import { describe, expect, it } from "vitest";
import { knowledgePassageTerms, selectKnowledgePassage } from "../src/knowledge-passages";

const filler = "Warehouse navigation and archive instructions. 本段为索引。 ".repeat(105);

describe("published knowledge passages", () => {
  it("uses the later section rather than its contents link and retains the next condition", () => {
    const clause = "定制商品尚未发货时，可以退款。";
    const body = `[定制商品未发货退款](#refund)\n${filler}\n## 定制商品退款\n${clause}\n- 适用条件：生产尚未开始。`;
    expect(body.indexOf(clause)).toBeGreaterThan(4_000);
    expect(selectKnowledgePassage(body, knowledgePassageTerms("定制商品未发货可以退款吗？"))).toMatchObject({
      heading: "定制商品退款", text: expect.stringContaining(`${clause}\n- 适用条件：生产尚未开始。`),
    });
  });

  it("checks the body in headingless documents and permits a second phrasing", () => {
    const clause = "Unopened custom accessories are eligible for reimbursement.";
    const body = `${filler}\n${clause}\nKeep the original packaging.`;
    expect(selectKnowledgePassage(body, knowledgePassageTerms("insurance exclusions"))).toBeNull();
    const match = selectKnowledgePassage(body, knowledgePassageTerms("unopened custom accessories reimbursement"));
    expect(match?.text).toContain(`${clause}\nKeep the original packaging.`);
    expect(match?.heading).toBeUndefined();
  });

  it("rejects unsafe full text and returns no opening preview for an unfocused long reference", () => {
    expect(selectKnowledgePassage(`${filler}\nKeep the password.`, ["warehouse"])).toBeNull();
    expect(selectKnowledgePassage(filler, knowledgePassageTerms("#2"), true)).toBeNull();
  });

  it("does not treat a shared subject alone as evidence about a different clause", () => {
    const body = "## 退款规则\n定制商品尚未发货时，可以退款。";
    expect(selectKnowledgePassage(body, knowledgePassageTerms("定制商品国际保险赔偿范围"))).toBeNull();
  });

  it("matches Latin words without treating parts of other words as evidence", () => {
    const terms = knowledgePassageTerms("fee rest");
    expect(selectKnowledgePassage("Coffee interests regular visitors.", terms)).toBeNull();
    expect(selectKnowledgePassage("A fee applies to the rest of the term.", terms)?.text).toContain("A fee applies");
  });

  it("keeps a distant condition and its intervening original lines within the section", () => {
    const clause = "定制商品尚未发货时，可以退款。";
    const condition = "- 例外：只有生产尚未开始才可以退款。";
    const intervening = ["- 通过客服提交。", "- 附上确认邮件。", "- 等待人工审核。", "- 提交后会收到回执。"].join("\n");
    const body = `## 售后条款\n${clause}\n${intervening}\n${condition}\n## 其他说明\n${filler}`;
    const match = selectKnowledgePassage(body, knowledgePassageTerms("定制商品尚未发货时怎么退款"));
    expect(match?.text).toContain(`${clause}\n${intervening}\n${condition}`);
    expect(match?.text).not.toContain("其他说明");
  });

  it("matches a concise policy despite a longer visitor question", () => {
    const body = "## 售后规则\n定制商品尚未发货时，可以退款。";
    const query = "定制商品退款要考虑物流进度、商品限购、原付款方式以及售后渠道吗？";
    expect(selectKnowledgePassage(body, knowledgePassageTerms(query))?.text).toContain("尚未发货时，可以退款");
  });

  it("retains nearby limits and marks omitted text when the section exceeds the budget", () => {
    const clause = "定制商品尚未发货时，可以退款。";
    const body = `## 售后规则\n${filler}\n${clause}\n- 生产尚未开始才适用。\n${filler}`;
    const match = selectKnowledgePassage(body, knowledgePassageTerms("定制商品尚未发货退款"));
    expect(match?.text).toContain(`${clause}\n- 生产尚未开始才适用。`);
    expect(match?.text).toMatch(/…$/u);
    expect(match?.text.length).toBeLessThanOrEqual(4_000);
  });
});

describe("Chinese titles in authorized passages", () => {
  it("keeps both sections of a short schedule on exact heading, title or body matches", () => {
    const guide = "# 编排指南\n分两场放映。\n## 海边散步\n先放甲。\n## 山间散步\n先放乙。";
    for (const query of ["编排指南", "海边散步的顺序", "海边散步和山间散步", "放映", "《本月场次》"]) {
      expect(selectKnowledgePassage(guide, query, false, "本月场次")?.text).toBe(guide);
    }
    expect(selectKnowledgePassage(guide, "国际保险理赔范围", false, "本月场次")).toBeNull();
  });
  const question = "哪一个日常动作让你感到他们是一家人？";
  const body = [
    "## 短片",
    "《寻子遇仙记续集》电影讨论题写的是另一个问题。",
    "## 长片",
    "《寻子遇仙记》The Kid（1921），1972 年重映版，53 分钟。流浪汉和孩子的生活既有默契的笑料，也有分离的伤感。",
    "映后聊聊：" + question,
  ].join("\n");

  it.each([
    "可以放宽到 55 分钟，就选《寻子遇仙记》。你们片单里给这部电影写的映后讨论题原话是什么？",
    "寻子遇仙记", "寻子遇仙记的映后讨论题", "请找寻子遇仙记映后讨论题原话",
  ])("preserves a contiguous title in %s", query => {
    const result = selectKnowledgePassage(body, query);
    expect(result?.text).toContain(question);
    expect(result?.text).not.toContain("续集");
  });

  it("rejects an unquoted partial title in both directions even with matching subject words", () => {
    const original = "## 《寻子遇仙记》\n映后讨论题：原版问题？";
    const sequel = "## 《寻子遇仙记续集》\n映后讨论题：续集问题？";
    expect(selectKnowledgePassage(original, "寻子遇仙记续集的映后讨论题原话")).toBeNull();
    for (const variant of ["寻子遇仙传", "新寻子遇仙记", "寻子遇仙记新编"]) {
      expect(selectKnowledgePassage(original, variant + "映后讨论题原话")).toBeNull();
    }
    expect(selectKnowledgePassage(sequel, "寻子遇仙记映后讨论题原话")).toBeNull();
    expect(selectKnowledgePassage(original + "\n" + sequel, "寻子遇仙记续集的映后讨论题原话")?.text).toContain("续集问题");
    expect(selectKnowledgePassage(sequel + "\n" + original, "寻子遇仙记映后讨论题原话")?.text).toContain("原版问题");
  });

  it("matches a title in a heading and does not infer a title from disconnected characters", () => {
    expect(selectKnowledgePassage("## 《寻子遇仙记》\n映后聊聊：" + question, "寻子遇仙记")?.text).toContain(question);
    expect(selectKnowledgePassage("《寻子遇仙记续集》", "寻子遇仙记")).toBeNull();
    expect(selectKnowledgePassage("寻子遇\n仙记", "《寻子遇仙记》")).toBeNull();
    expect(selectKnowledgePassage("《寻子遇仙记》电影讨论题原话是什么", "《寻子遇仙传》映后讨论题原话")).toBeNull();
    expect(selectKnowledgePassage(body, "《寻子遇仙记续集》")?.text).not.toContain(question);
    expect(selectKnowledgePassage("未加书名号的寻子遇仙记原文。", "寻子遇仙记")?.text).toContain("原文");
  });
});
