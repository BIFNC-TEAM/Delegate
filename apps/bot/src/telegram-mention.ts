type MentionEntity = {
  type: string;
  offset: number;
  length: number;
  user?: { id: number };
};

/** Telegram offsets refer to the original UTF-16 text, before trimming. */
export function readBotMention(
  message: { text: string; entities?: readonly MentionEntity[] },
  bot: { id: number; username?: string },
) {
  const username = bot.username?.toLowerCase();
  const target = message.entities?.filter(entity => {
    if (entity.type === "text_mention") return entity.user?.id === bot.id;
    if (entity.type !== "mention" || !username) return false;
    return message.text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === "@" + username;
  }) ?? [];

  let text = message.text;
  for (const { offset, length } of target.sort((a, b) => b.offset - a.offset)) {
    text = text.slice(0, offset) + text.slice(offset + length);
  }
  return { matched: target.length > 0, text: text.trim() };
}
