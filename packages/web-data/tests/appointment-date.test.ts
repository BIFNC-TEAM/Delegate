import { expect, it } from "vitest";
import { alignAppointmentDate } from "../src/appointment-date";

const item = { itemId: "1", ruleIds: ["appointment"], options: [],
  content: "2026-12-24（周四）14:00 讨论 QL827 采购", summary: "12月24日线上会议" };
const sent = new Date("2026-12-17T01:00:00Z");
it("aligns the draft and summary to the requested weekday without changing time or topic", () => {
  const result = alignAppointmentDate({ items: [item] }, "想约下周三下午两点", sent, "Asia/Shanghai");
  expect(result.items[0]).toMatchObject({ content: "2026-12-23（周三）14:00 讨论 QL827 采购", summary: "2026-12-23线上会议" });
});
it.each([
  ["Asia/Shanghai", "下周一", "2027-01-04"],
  ["America/New_York", "下周一", "2026-12-28"],
  ["Asia/Shanghai", "下下周天", "2027-01-17"],
  ["Asia/Shanghai", "本星期三", "2026-12-30"],
])("uses the message date in %s for %s", (zone, day, iso) => {
  const at = new Date("2026-12-27T16:01:00Z");
  const payload = { items: [{ ...item, content: day + "下午" }] };
  expect(alignAppointmentDate(payload, day, at, zone).items[0]?.content).toBe(day + "（" + iso + "）下午");
});
it.each(["12月24日", "下周三或下周四", "下周三至周五", "下周三（12月23日）", "下周三或明天"])("does not infer a replacement for %s", text => {
  const payload = { items: [item] };
  expect(alignAppointmentDate(payload, text, sent, "Asia/Shanghai")).toBe(payload);
});
it("C018 preserves the proposed Saturday when the visitor rules out Sunday", () => {
  const proposed = {
    ...item,
    content: "2026-12-26（周六）14:00 讨论 QL827 采购",
    summary: "2026-12-26线上会议",
  };
  const monday = new Date("2026-12-14T00:00:00Z");
  const align = (message: string) => alignAppointmentDate(
    { items: [{ ...proposed }] }, message, monday, "Asia/Shanghai",
  ).items[0];
  expect(align("下周六见面可以吗？")).toEqual(proposed);
  expect(align("下周日不行，改成周六见面可以吗？")).toEqual(proposed);
});

it("leaves other categories and multi-item drafts alone", () => {
  for (const items of [[item, item], [{ ...item, ruleIds: ["discount"] }]]) {
    expect(alignAppointmentDate({ items }, "下周三", sent, "Asia/Shanghai").items).toBe(items);
  }
});
