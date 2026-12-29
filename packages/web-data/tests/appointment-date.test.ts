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

it.each([
  "下周日不行", "这周六下午没空", "下个星期五我不方便", "下礼拜三不能去", "不要约本周六",
  "避开下周六", "除了这周五都行", "下周日见面取消了", "周六或下周日", "下周三和周六都可以",
  "下周六还是星期天？", "下周四、五都行", "下周六不行，改期吧", "下周六或大后天",
  "下周日没有空", "下周六我不参加", "下周六还是周末再说", "下周三至周五", "周六见面",
  "原定这周五改到月底", "下周日我来不了，提前一天见面吧", "下周日安排不了",
  "下周日推迟两天", "下周日提前一天", "下周日没办法到场", "改期吧，下周日去不了",
  "下周日讨论会取消了", "下周日的讨论会改期", "下周日讨论合同，见面取消了",
  "下周日的预约取消掉吧", "取消掉下周日的会面", "下周日的行程取消一下",
  "下周日换成26号吧", "下周日还是26日？", "下周日不成", "下周日换到月底",
])("C018 leaves negated dates and alternatives for the visitor to confirm: %s", text => {
  const payload = { items: [item] };
  expect(alignAppointmentDate(payload, text, sent, "Asia/Shanghai")).toBe(payload);
});

it("C018 corrects a single affirmative Saturday using the local day of the original message", () => {
  const at = new Date("2026-12-27T16:01:00Z");
  const draft = { items: [item] };
  expect(alignAppointmentDate(draft, "下周六见面可以吗？", at, "Asia/Shanghai").items[0])
    .toMatchObject({ content: "2027-01-09（周六）14:00 讨论 QL827 采购", summary: "2027-01-09线上会议" });
  expect(alignAppointmentDate(draft, "下周六见面可以吗？", at, "America/New_York").items[0])
    .toMatchObject({ content: "2027-01-02（周六）14:00 讨论 QL827 采购", summary: "2027-01-02线上会议" });
});

it.each([
  ["改期到下个星期五", "2026-12-25"], ["下周日见面讨论取消订单", "2026-12-27"],
  ["改成下周六吧", "2026-12-26"], ["这次不行，改到下周六", "2026-12-26"],
])("C018 corrects a single affirmative date in %s", (message, iso) => {
  expect(alignAppointmentDate({ items: [item] }, message, sent, "Asia/Shanghai").items[0])
    .toMatchObject({ summary: iso + "线上会议" });
});

it("C018 keeps an unambiguous weekday next to a headcount or meeting topic", () => {
  expect(alignAppointmentDate({ items: [item] }, "下周六和一位同事见面，讨论解除协议", sent, "Asia/Shanghai").items[0])
    .toMatchObject({ summary: "2026-12-26线上会议" });
});

it("leaves other categories and multi-item drafts alone", () => {
  for (const items of [[item, item], [{ ...item, ruleIds: ["discount"] }]]) {
    expect(alignAppointmentDate({ items }, "下周三", sent, "Asia/Shanghai").items).toBe(items);
  }
});
