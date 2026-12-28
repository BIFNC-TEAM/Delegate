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
