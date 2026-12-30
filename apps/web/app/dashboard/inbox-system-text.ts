import type { Locale } from "@delegate/web-ui";

export function inboxSystemText(text: string, locale: Locale, perspective: "owner" | "visitor" = "owner") {
  if (locale !== "zh") return text;
  const joined = /^Human operator (.+) joined the conversation\.$/u.exec(text);
  if (joined) return `真人接待 ${joined[1]} 已加入会话。`;
  switch (text) {
    case "The human operator returned this conversation to the digital representative.":
      return "真人已结束接待，对外代理将继续回复。";
    case "The audience canceled the human handoff request. The digital representative may continue.":
      return perspective === "visitor" ? "你已取消人工接管请求，对外代理将继续回复。" : "访客已取消人工接管请求，对外代理将继续回复。";
    case "The audience ended human service. The digital representative may continue.":
      return perspective === "visitor" ? "你已结束人工接待，对外代理将继续回复。" : "访客已结束人工接待，对外代理将继续回复。";
    default:
      return text;
  }
}

export function inboxPreviewText(row: { lastSenderType: string; lastMessage: string }, locale: Locale) {
  return row.lastSenderType === "system" ? inboxSystemText(row.lastMessage, locale) : row.lastMessage;
}
