import { expect, it } from "vitest";
import { readFaqPairs } from "../app/dashboard/faq-document";

it("keeps multiline answers and separates numbered, inline and heading questions", () => {
  expect(readFaqPairs("## 问题 1：办理期限\r\n答：三天。\r\n节假日顺延。\r\n" +
    "2、可以退款吗？可以，原路退回。\n### How long?\nTwo days.\nQ: Fee A: Free")).toEqual([
      { title: "办理期限", summary: "三天。\n节假日顺延。" },
      { title: "可以退款吗？", summary: "可以，原路退回。" },
      { title: "How long?", summary: "Two days." },
      { title: "Fee", summary: "Free" },
    ]);
});
it("keeps duplicate questions for review and does not fill missing answers", () => {
  expect(readFaqPairs("**问：** 期限？\n**答：** 五天\n期限？\n问题：运费")).toEqual([
    { title: "期限？", summary: "五天" },
    { title: "期限？", summary: "" },
    { title: "运费", summary: "" },
  ]);
});
it("recognizes two-column tables and does not invent questions for plain prose", () => {
  expect(readFaqPairs("|问题|答案|\n|:---|---:|\n|保修期|两年|\n|收费吗？|不收费|"))
    .toEqual([{ title: "保修期", summary: "两年" }, { title: "收费吗？", summary: "不收费" }]);
  expect(readFaqPairs("Question\tAnswer\nCost\tUSD 4")).toEqual([{ title: "Cost", summary: "USD 4" }]);
  expect(() => readFaqPairs("本公司从事照明设备销售。")).toThrow("未识别到原文问答");
});
it("keeps an empty table answer separate from the next question and skips rows with no title", () => {
  expect(readFaqPairs("问题\t答案\n运费？\t\n付款方式\t现金")).toEqual([
    { title: "运费？", summary: "" }, { title: "付款方式", summary: "现金" },
  ]);
  expect(readFaqPairs("问题\t答案\n运费\t五元\n价格\t\n\t孤立答案\n付款方式\t现金")).toEqual([
    { title: "运费", summary: "五元" }, { title: "价格", summary: "" }, { title: "付款方式", summary: "现金" },
  ]);
});

it.each(["", "\t"])("recognizes tab-indented Markdown rows under a %j indented header", indent => {
  expect(readFaqPairs(indent + "|问题|答案|\n\t|--|--|\n\t|运费|五元|\n|付款|现金|")).toEqual([
    { title: "运费", summary: "五元" }, { title: "付款", summary: "现金" },
  ]);
});

it("requires splitting over the limit instead of silently cutting off the last entry", () => {
  expect(readFaqPairs("Q: A?\nA: B\n".repeat(50))).toHaveLength(50);
  expect(() => readFaqPairs("Q: A?\nA: B\n".repeat(51))).toThrow("50");
  expect(() => readFaqPairs("文".repeat(2_000_001))).toThrow("200万");
});

it("does not use a follow-up question as the answer", () => {
  expect(readFaqPairs("支持开票吗？能寄送吗？")).toEqual([{ title: "支持开票吗？能寄送吗？", summary: "" }]);
  expect(readFaqPairs("能寄送吗？答：可以。请问地址是哪里？")[0]?.summary).toBe("可以。请问地址是哪里？");
});
