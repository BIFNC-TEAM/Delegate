import type { PreparationPayload } from "./conversation-service-request-contract";

const weekday = /(?<![上下])(?:下下|下|本|这)(?:个)?(?:周|星期|礼拜)[一二三四五六日天]/gu;
const calendarDate = /(?<!\d)(?:(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?!\d))/gu;

export function mentionsDate(text: string) {
  return /周|星期|礼拜|今天|明天|后天|昨天|改期|改到|\d+[月日号]|\d+[-/.]\d+/u.test(text);
}

/** Resolve a single weekday against the message's local calendar, not worker
 * execution time. Never change a visitor-entered calendar date or edited form. */
export function alignAppointmentDate(
  payload: PreparationPayload, text: string, sentAt: Date, timeZone: string,
): PreparationPayload {
  const item = payload.items[0];
  if (!item || payload.items.length !== 1 || !item.ruleIds.includes("appointment")) return payload;
  const dates = text.match(weekday);
  if (dates?.length !== 1 || text.match(calendarDate)
    || /今天|明天|后天|昨天|上周|上星期|上礼拜|[至到或、]\s*(?:周|星期|礼拜)?[一二三四五六日天]|\d+[/.-]\d+|\d+月\d+|(?:不要|不是|排除|除了?)下/u.test(text)) return payload;

  const day = dates[0]!;
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(sentAt);
  const part = (type: string) => Number(parts.find(p => p.type === type)!.value);
  const local = new Date(Date.UTC(part("year"), part("month") - 1, part("day")));
  const weeks = day.startsWith("下下") ? 2 : day.startsWith("下") ? 1 : 0;
  const index = "一二三四五六日".indexOf(day.slice(-1).replace("天", "日"));
  local.setUTCDate(local.getUTCDate() - (local.getUTCDay() + 6) % 7 + weeks * 7 + index);
  const iso = local.toISOString().slice(0, 10);
  const normalize = (value: string) => {
    const matches = value.match(calendarDate) ?? [];
    if (matches.length > 1) return value;
    if (!matches.length) return value.replace(day, day + "（" + iso + "）");
    return value.replace(calendarDate, iso).replace(/(周|星期|礼拜)[一二三四五六日天]/gu, "$1" + day.slice(-1));
  };
  return { ...payload, items: [{ ...item, content: normalize(item.content), summary: normalize(item.summary) }] };
}
