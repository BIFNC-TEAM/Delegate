import { describe, expect, it } from "vitest";
import {
  fileAnswerMatches,
  fileOperation,
  inspectCsv,
  resolveFileFields,
  type FileAnswers,
  type FileOperation,
} from "../src/file-task-fields";

const columns = { dates: ["记录时间", "填写日期"], numbers: ["体重", "身高", "年龄"] };
const answer = (
  text: string,
  choices: FileAnswers = {},
  confirmed: FileAnswers = {},
  operation: FileOperation = "weekly",
) => resolveFileFields({ columns, text, choices, confirmed, operation });

describe("file source inspection", () => {
  it("reads the full table without treating quoted delimiters, escaped quotes or embedded newlines as record boundaries", () => {
    const file =
      '\uFEFF记录时间,填写日期,"体重,kg",身高,年龄,备注\r\n2026-06-01,2026-06-02,60,170,20,"x, ""y""\nz"\r\n2026-06-02,2026-06-03,61.5,170,21,\r\n';
    expect(inspectCsv(Buffer.from(file))).toEqual({
      dates: columns.dates,
      lastWeekday: [2, 3],
      numbers: ["体重,kg", "身高", "年龄"],
    });
  });

  it("does not promote empty, impossible, mixed, formula, or non-finite columns to candidates", () => {
    expect(
      inspectCsv(
        Buffer.from(
          "a,b,c,d,e,f,g\n,2026-02-29,1,=2+3,1e999,-2.5,2024-02-29\n,2026-01-01,x,2,4,+3e-5,2024-03-01",
        ),
      ),
    ).toEqual({
      dates: ["g"],
      lastWeekday: [5],
      numbers: ["f"],
    });
  });

  it.each([
    "",
    "a,a\n1,2",
    "a,A \n1,2",
    "a,\n1,2",
    "a,b\n1",
    "a\n1,2",
    'a\n"open',
    'a\n"x"y',
    "a\n2\u0000",
    '"a\nb"\n1',
  ])("rejects malformed or ambiguous input %j", (file) =>
    expect(() => inspectCsv(Buffer.from(file))).toThrow("invalid_csv"),
  );

  it("rejects non UTF-8 bytes and oversized input", () => {
    for (const bytes of [Buffer.from([0xff]), Buffer.alloc(1024 * 1024 + 1)]) {
      expect(() => inspectCsv(bytes)).toThrow("invalid_csv");
    }
  });
});

describe("structured visitor clarification", () => {
  it.each([
    ["请计算这份 CSV 的均值。", "mean"],
    ["按周计算体重平均值", "weekly"],
    ["每周均值报告", "weekly"],
    ["一共有多少条记录？", "count"],
    ["首尾体重", "edges"],
    ["average weight", "mean"],
    ["weekly averages", "weekly"],
    ["how many rows?", "count"],
    ["first and last values", "edges"],
    ["你好", null],
    ["What do you mean?", null],
    ["周一几点开门？", null],
  ])("recognizes the requested operation in %s", (text, operation) =>
    expect(fileOperation(text!)).toBe(operation),
  );

  it("asks all current questions and only follows up on missing fields", () => {
    const initial = answer("请生成每周均值报告");
    expect(initial.fields.map((f) => f.key)).toEqual(["date", "value", "weekStart", "tail"]);
    const text = "日期用记录时间，计算体重，每周从周一开始。";
    expect(fileAnswerMatches(initial.fields, text)).toBe(true);
    const partial = answer(text);
    expect(partial.confirmed).toEqual({ date: "记录时间", value: "体重", weekStart: "周一" });
    expect(partial.fields.map((f) => f.key)).toEqual(["tail"]);
    expect(answer("保留不足一周的尾组", {}, partial.confirmed)).toEqual({
      confirmed: { ...partial.confirmed, tail: "保留" },
      fields: [],
      conflict: false,
    });
    expect(answer(text, { tail: "舍弃" }).fields).toEqual([]);
  });

  it("uses a single numeric candidate, and supports the short chat reply to an explicit ambiguity", () => {
    expect(answer("体重", {}, {}, "mean")).toEqual({
      confirmed: { value: "体重" },
      fields: [],
      conflict: false,
    });
    expect(answer("请计算体重的平均值", {}, {}, "mean").confirmed).toEqual({ value: "体重" });
    const result = resolveFileFields({
      operation: "mean",
      columns: { dates: [], numbers: ["体重"] },
      confirmed: {},
      choices: {},
      text: "",
    });
    expect(result.fields).toEqual([]);
    expect(result.confirmed.value).toBe("体重");
  });

  it("requires order for edges and no fields for record counts", () => {
    expect(answer("按记录时间取首尾体重", {}, {}, "edges").confirmed).toEqual({
      order: "记录时间",
      value: "体重",
    });
    expect(answer("", {}, {}, "count").fields).toEqual([]);
  });

  it("supports English replies, non-ASCII labels and matching the whole column name", () => {
    const result = resolveFileFields({
      operation: "weekly",
      columns: { dates: ["Date"], numbers: ["Weight", "Weight kg"] },
      text: "Use Weight kg, start on Monday, keep the last week",
      choices: {},
      confirmed: {},
    });
    expect(result.confirmed).toEqual({ date: "Date", value: "Weight kg", weekStart: "周一", tail: "保留" });
    expect(result.conflict).toBe(false);
  });

  it("does not select an option from unrelated questions, negations or partial substrings", () => {
    const { fields } = answer("");
    for (const text of [
      "体重多少才算正常？",
      "周一去哪里吃饭",
      "不要体重",
      "确认",
      "体",
      "计算体重指数",
      "周一的天气如何",
    ]) {
      expect(fileAnswerMatches(fields, text)).toBe(false);
      expect(answer(text).confirmed).toEqual({});
    }
  });

  it("does not silently override previous answers or accept conflicting, invalid or unknown options", () => {
    const prior = { date: "记录时间" };
    for (const [text, choices] of [
      ["体重", { value: "身高" }],
      ["填写日期", {}],
      ["体重或身高", {}],
      ["周一，周日", {}],
      ["体重", { weekStart: "周八" }],
      ["体重", { extra: "other" }],
      ["保留，舍弃", {}],
    ] as const) {
      const result = answer(text, choices, prior);
      expect(result.conflict).toBe(true);
      expect(result.confirmed).toEqual(prior);
    }
    expect(answer("体重", { value: "体重" }, prior).conflict).toBe(false);
  });

  it("does not allow a missing required column to become an empty continuation", () => {
    expect(() =>
      resolveFileFields({
        operation: "weekly",
        columns: { dates: [], numbers: ["体重"] },
        text: "",
        choices: {},
        confirmed: {},
      }),
    ).toThrow("unsupported_csv_operation");
  });
});

describe("file answer routing and invalid ambiguity", () => {
  it("keeps a new calculation request separate from an existing waiting task", () => {
    const fields = answer("").fields;
    expect(fileAnswerMatches(fields, "请计算体重的平均值")).toBe(false);
    expect(fileAnswerMatches(fields, "计算体重")).toBe(true);
  });

  it("refuses a conflicting or negated choice even with a selected option", () => {
    expect(answer("不要体重", { value: "体重" }).conflict).toBe(true);
    expect(answer("体重和身高", { value: "体重" }).conflict).toBe(true);
    expect(answer("日期用体重").confirmed).toEqual({});
    expect(answer("数值列用记录时间").confirmed).toEqual({});
  });

  it("rejects competing intent and recognizes an explicitly named column within a full operation", () => {
    expect(fileOperation("不要计算均值")).toBeNull();
    expect(fileOperation("求均值和记录数")).toBeNull();
    expect(fileOperation("按周求平均值并查看首尾值")).toBeNull();
    expect(answer("按周计算体重平均值，周一起，保留尾周").confirmed).toEqual({
      value: "体重",
      weekStart: "周一",
      tail: "保留",
    });
  });

  it("does not infer two parameters from a single ambiguous column label", () => {
    const result = resolveFileFields({
      operation: "weekly",
      columns: { dates: ["日期"], numbers: ["周一", "体重"] },
      text: "周一",
      choices: {},
      confirmed: {},
    });
    expect(result.conflict).toBe(true);
  });
});

it("only asks about trailing partial weeks when they can change the result, keyed by the selected date column", () => {
  const data = inspectCsv(
    Buffer.from("日期,报告日,体重\n2026-06-07,2026-06-08,72\n2026-06-01,2026-06-02,67"),
  );
  expect(data.lastWeekday).toEqual([0, 1]);
  const resolve = (date: string, weekStart: string) =>
    resolveFileFields({
      columns: data,
      operation: "weekly",
      confirmed: {},
      choices: { date, weekStart },
      text: "",
    });
  expect(resolve("日期", "周一").fields).toEqual([]);
  expect(resolve("报告日", "周一").fields.map((f) => f.key)).toEqual(["tail"]);
  expect(resolve("报告日", "周二").fields).toEqual([]);
  expect(resolve("日期", "周日").fields.map((f) => f.key)).toEqual(["tail"]);
});

it("keeps parameters already specified in the initial report request", () => {
  expect(answer("请生成一份包含每周平均体重的CSV报告，供我下载").confirmed).toEqual({ value: "体重" });
  expect(answer("每周平均体重，日期用记录时间，从星期一开始，保留尾周").fields).toEqual([]);
  expect(answer("请生成一份每周均值的CSV报告，供我下载").confirmed).toEqual({});
  expect(
    resolveFileFields({
      operation: "mean",
      columns: { dates: [], numbers: ["Weight", "Height"] },
      text: "Please calculate the mean of weight.",
      choices: {},
      confirmed: {},
    }).confirmed,
  ).toEqual({ value: "Weight" });
});

it.each(["姓名,年龄\n小王,23", "体重,年龄\n暂无,23"])(
  "does not substitute a sole numeric column for an unavailable target %s",
  (csv) => {
    const columns = inspectCsv(Buffer.from(csv));
    const result = resolveFileFields({
      operation: "mean",
      columns,
      confirmed: {},
      choices: {},
      text: "请计算体重的平均值",
    });
    expect(result.confirmed).toEqual({});
    expect(result.fields.map((field) => field.key)).toEqual(["value"]);
    expect(
      resolveFileFields({ operation: "mean", columns, confirmed: {}, choices: {}, text: "计算均值" })
        .confirmed.value,
    ).toBe("年龄");
  },
);
