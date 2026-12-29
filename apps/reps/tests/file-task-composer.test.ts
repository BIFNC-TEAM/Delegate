import { describe, expect, it } from "vitest";
import { trackFileDraft, needsFileSelection, fileRequestKey, resolveVisibleFileTask, routeFileInput, shouldCheckFileInput, isCsv, type FileTask } from "../app/reps/[slug]/file-task-composer";

it("recognizes CSV extensions and MIME parameters without matching similarly named formats", () => {
  expect(isCsv({ name: "notes.txt", type: " TEXT/CSV ; charset=utf-8" })).toBe(true);
  expect(isCsv({ name: "data.CSV", type: "application/octet-stream" })).toBe(true);
  expect(isCsv({ name: "data.csv.txt", type: "text/csv-extra" })).toBe(false);
});

const task: FileTask = {
  id: "file-a", createdAt: "2026-12-22T01:00:00Z", fileName: "measurements.csv",
  status: "waiting_user", operation: "mean", version: 2, revision: 8,
  fields: [{key: "value", label: "数值列", options: ["体重", "年龄"]}],
  confirmed: {}, deadline: "2099-12-22T02:00:00Z", human: false, current: true,
};

describe("routing file answers before service request confirmation", () => {
  it("does not treat missing state as an empty list", () => {
    expect(routeFileInput("确认", null)).toEqual({kind: "unavailable"});
    expect(routeFileInput("确认", [])).toEqual({kind: "chat"});
  });
  it("keeps ordinary chat independent of file read failures but always checks confirmations", () => {
    expect(shouldCheckFileInput("你好", null)).toBe(false);
    expect(shouldCheckFileInput("你好", [task])).toBe(false);
    expect(shouldCheckFileInput("确认", null)).toBe(true);
    expect(shouldCheckFileInput("确认", [])).toBe(true);
    expect(shouldCheckFileInput("体重", [task])).toBe(true);
    expect(shouldCheckFileInput("体重", [{...task,current:false}])).toBe(false);
  });
  it.each(["确认", "确 认。", "Confirm."])("leaves both domains untouched for %s", text => {
    expect(routeFileInput(text, [task])).toEqual({kind: "choose"});
  });
  it("accepts a unique answer, never a stale version or arbitrary last task", () => {
    expect(routeFileInput("体重", [task])).toEqual({kind:"answer", taskId:"file-a", version:2});
    expect(routeFileInput("体重", [task, {...task,id:"file-b"}])).toEqual({kind:"choose"});
    expect(routeFileInput("体重", [task], [{...task,version:3}])).toEqual({kind:"choose"});
    expect(routeFileInput("体重", [task], [])).toEqual({kind:"choose"});
    expect(routeFileInput("确认", [], [task])).toEqual({kind:"choose"});
  });
  it("accepts bundled free text but not an unrelated chat question", () => {
    const weekly = {...task, fields: [...task.fields,
      {key: "date", label:"日期列", options:["记录时间", "填写日期"]},
      {key: "weekStart", label:"起始日", options:["周一","周日"]}]};
    expect(routeFileInput("日期用记录时间，计算体重，每周从周一开始。", [weekly])).toHaveProperty("kind","answer");
    for (const text of ["明天天气如何？","体重是什么？","你能介绍一下你自己吗？"])
      expect(routeFileInput(text, [weekly])).toEqual({kind:"chat"});
  });
  it("does not target explicitly recovered earlier sessions, expired or paused questions", () => {
    for (const change of [{current:false}, {human:true}, {status:"paused" as const}, {status:"expired" as const}]) {
      expect(routeFileInput("体重", [{...task,...change}])).not.toHaveProperty("kind","answer");
    }
  });
});

it("keeps an opaque retry key until acknowledged and separates bytes, operation and login", async () => {
  const cache = new Map<string,string>();
  const storage = { getItem:(k:string)=>cache.get(k) ?? null,
    setItem:(k:string,v:string)=>{ cache.set(k,v); }, removeItem:(k:string)=>{ cache.delete(k); } };
  const key = (session="session",text="均值",bytes="体重,60") =>
    fileRequestKey(storage, session, ["upload",text,"measurements.csv"], new Blob([bytes]));
  const first = await key();
  expect((await key()).id).toBe(first.id);
  expect((await key("other")).id).not.toBe(first.id);
  expect((await key("session","周报")).id).not.toBe(first.id);
  expect((await key("session","均值","体重,61")).id).not.toBe(first.id);
  expect(JSON.stringify([...cache])).not.toMatch(/session|周报|体重|measurements/);
  first.acknowledge();
  expect((await key()).id).not.toBe(first.id);
});

it("keeps a previously seen answer away from chat during a failed read", () => {
  expect(shouldCheckFileInput("体重", null, [task])).toBe(true);
  expect(shouldCheckFileInput("今天的天气呢？", null, [task])).toBe(false);
});

it("keeps greetings and questions usable before the first snapshot, but checks possible answers", () => {
  expect(shouldCheckFileInput("你好", null)).toBe(false);
  expect(shouldCheckFileInput("今天的天气怎么样？", null)).toBe(false);
  expect(shouldCheckFileInput("体重", null)).toBe(true);
});

describe("drafts across successful refreshes", () => {
  it("identifies the expired original even with a new matching question", () => {
    const expired = { ...task, status: "expired" as const };
    const other = { ...task, id: "other" };
    expect(routeFileInput("体重", [task], [other, expired])).toEqual({kind:"expired", taskId:task.id});
    expect(routeFileInput("体重", [task], [other])).toEqual({kind:"choose"});
  });
  it("does not turn a paused, completed or previous-stage answer into chat", () => {
    for (const update of [{status:"paused" as const}, {status:"queued" as const}, {current:false}]) {
      expect(routeFileInput("体重", [task], [{...task, ...update}])).toEqual({kind:"choose"});
    }
  });
  it.each([
    "CSV 里的平均值和中位数有什么区别？", "CSV 的平均值怎么算？", "What is an average in a CSV?",
    "CSV 的平均值为什么会受极端值影响？", "Why is the average in a CSV sensitive to outliers?",
    "CSV 平均值与中位数有何不同？", "CSV 里的均值是什么意思？",
    "如何计算 CSV 的平均值", "Explain how to calculate an average in CSV files",
  ])(
    "keeps conceptual questions in chat: %s", text => expect(needsFileSelection(text)).toBe(false),
  );
  it.each([
    "用附件求体重均值", "请用附件算平均值", "请用附件做周报", "请读取附件的记录数",
    "用刚才那份文件求均值", "帮我计算 CSV 平均值", "What is the average in this CSV?",
    "能帮我计算 CSV 的平均值吗？", "Can you calculate the average in a CSV?", "CSV 求均值", "How many rows in the CSV?",
  ])(
    "requires selection for an operation on an attachment: %s", text => expect(needsFileSelection(text)).toBe(true),
  );
});

describe("attachment requests and conceptual questions", () => {
  it.each([
    "请用附件计算体重均值并解释结果", "请计算附件里的平均值并解释计算过程",
    "请计算附件中体重的平均值和记录数", "请用附件做周报并解释结果", "CSV 求均值并解释原因",
    "Calculate the average in the file and explain the result",
    "Please count rows and calculate the average in the CSV",
    "请用附件算平均值，告诉我为什么偏高", "附件的平均值是多少？", "能帮我算一下附件的平均值吗？", "请用文件算平均值并解释结果",
  ])("requires a file before processing %s", text => expect(needsFileSelection(text)).toBe(true));

  it.each([
    "CSV 的平均值能代表所有数据吗？", "CSV 中平均值和中位数哪个更合适？",
    "CSV 中平均值和中位数哪个更合适", "CSV 里平均值能代表所有数据吗",
    "Can an average represent all values in a CSV?", "Which is better in a CSV, mean or median?",
    "CSV 的平均值计算公式是什么？", "CSV 的平均值计算方法有哪些？", "解释一下如何计算 CSV 的平均值", "不要计算附件平均值", "CSV 的平均值和记录数有什么区别？",
  ])("keeps general questions in chat: %s", text => expect(needsFileSelection(text)).toBe(false));
});

describe("questions arriving mid-draft", () => {
  const next = {...task, id:"file-b"};
  it("binds a reply completed after a question arrived, even with other unrelated questions", () => {
    const unrelated = {...next, fields:[{key:"tail", label:"尾周", options:["保留","舍弃"]}]};
    const start = trackFileDraft(null, "体", [unrelated]);
    const visible = trackFileDraft(start, "体", [unrelated, task]);
    const typed = trackFileDraft(visible, "体重", [unrelated, task]);
    expect(typed?.needsChoice).toBe(false);
    expect(routeFileInput("体重", typed!.questions, [task])).toMatchObject({kind:"answer", taskId:task.id});
    const replaced = trackFileDraft(typed, "体重", [next]);
    expect(routeFileInput("体重", replaced!.questions, [next])).toEqual({kind:"choose"});
    const expired = {...task, status:"expired" as const};
    const last = trackFileDraft(replaced, "体重", [next, expired]);
    expect(routeFileInput("体重", last!.questions, [next, expired])).toEqual({kind:"expired", taskId:task.id});
    expect(routeFileInput("什么是体重？", last!.questions, [next])).toEqual({kind:"chat"});
  });

  it("never lets a refresh silently authorize text already typed", () => {
    const start = trackFileDraft(null, "体重", []);
    const late = trackFileDraft(start, "体重", [task]);
    expect(late?.needsChoice).toBe(true);
    expect(trackFileDraft(late, "体重", [task])?.needsChoice).toBe(true);
    const cleared = trackFileDraft(late, "  ", [task]);
    expect(cleared).toBeNull();
    expect(trackFileDraft(cleared, "体重", [next])?.needsChoice).toBe(false);
  });
});

it.each(["请计算附件中不同年龄组的平均值", "用附件求体重均值并给出解释", "请用附件计算平均值，再说明为什么有差异"])(
  "retains a concrete command even if the result needs explanation: %s", text => expect(needsFileSelection(text)).toBe(true),
);

describe("method questions versus operations with a follow-up", () => {
  it.each([
    "求 CSV 平均值的公式是什么？", "计算 CSV 里的平均值和中位数有什么区别？",
    "计算 CSV 里的平均值需要注意什么？", "统计 CSV 行数的原理是什么？",
    "How do I compute the mean of a CSV?", "What does CSV mean?",
  ])("keeps a method question in chat: %s", text => expect(needsFileSelection(text)).toBe(false));
  it.each([
    "请统计附件的记录数，并解释结果", "请用附件统计行数和平均值，可以吗？",
    "Please compute the mean of the attached CSV and explain the result.",
    "请计算附件中两组平均值的差异，并解释结果", "用附件算一下平均值和中位数，再解释区别",
  ])("asks for the source of an explicit operation: %s", text => expect(needsFileSelection(text)).toBe(true));
});

it("surfaces a new question after an interrupted action while respecting an explicit historical selection", () => {
  const history = [
    {id:"other", current:false, status:"waiting_user"},
    {id:"new", current:true, status:"waiting_user"},
    {id:"old", current:true, status:"unavailable"},
  ] as FileTask[];
  expect(resolveVisibleFileTask(history, "")?.id).toBe("new");
  expect(resolveVisibleFileTask(history, "old")?.id).toBe("old");
  expect(resolveVisibleFileTask(history, "other")?.id).toBe("other");
  expect(resolveVisibleFileTask([], "")).toBeUndefined();
});
