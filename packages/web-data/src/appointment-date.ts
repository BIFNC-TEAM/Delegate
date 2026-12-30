import type { PreparationPayload } from "./conversation-service-request-contract";

const weekday = /(?<![上下])(?:(?:下下|下|本|这)个?)?(?:周|星期|礼拜)[一二三四五六日天]/gu;
const unavailable = /不(?:行|成|能|可|方便|合适|要|是|约|想|去|见|参加|确定|太|在|了)|没(?:有?(?:空|时间)|办?法)|无法/u;
const excluded = /排除|除外|除了|除(?=[下本这])|避开|别约/u;
const relativeShift = /(?:提前|推迟|延后|往[前后]挪)\s*[零一二两三四五六七八九十几半\d]+\s*[天日周]/u;
const otherDate = /今天|明天|后天|昨天|周末|上周|上星期|上礼拜|\d+[/.-]\d+|\d+月\d+|\d+\s*[日号]/u;
const abbreviatedWeekday = /(?:[至到或、和]|或者|还是)\s*[一二三四五六日天](?![位名个])/u;
const calendarDate = /(?<!\d)(?:(?:\d{4}年)?\d{1,2}月\d{1,2}[日号]|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?!\d))/gu;

function isAmbiguous(text: string, day: string) {
  const index = text.indexOf(day);
  const before = text.slice(0, index);
  const after = text.slice(index + day.length);
  // A change *to* the only weekday is explicit. A change *from* it needs
  // confirmation. An earlier rejected time can precede a new proposal.
  const proposal = /[，,。；;]\s*改(?:期)?(?:到|成|为)\s*$/u.test(before) ? after : text;
  // “讨论取消订单” is a meeting topic. An unqualified cancellation
  // can refer to the appointment itself, even when it follows the date.
  return unavailable.test(proposal) || excluded.test(proposal) || relativeShift.test(text)
    || /取消(?:掉|一下)?\s*(?:原定)?$/u.test(before)
    || /(?<!讨论|商谈|商量|聊聊)取消|改期|[改换](?:到|成|为)/u.test(after);
}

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
  // Count bare alternatives such as 周六 as well, but only infer a calendar
  // date for a single affirmative weekday with an explicit week.
  const [day, alternative] = text.match(weekday) ?? [];
  if (!day || alternative || !/^[下本这]/u.test(day) || isAmbiguous(text, day)
    || otherDate.test(text) || abbreviatedWeekday.test(text)
    || text.match(calendarDate)) return payload;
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
