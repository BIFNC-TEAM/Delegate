import { describe, expect, it } from "vitest";
import { resolveTelegramGroupHandling } from "@delegate/runtime";
import { readBotMention } from "../src/telegram-mention";

const bot = { id: 7, username: "shopbot" };
describe("Telegram group triggers", () => {
  it("only strips this bot's exact mentions at original UTF-16 offsets", () => {
    const message = { text: "  👋 @ShopBot @shopbot2 @shopbot", entities: [
      { type: "mention", offset: 5, length: 8 },
      { type: "mention", offset: 14, length: 9 },
      { type: "mention", offset: 24, length: 8 },
    ] };
    expect(readBotMention(message, bot)).toEqual({ matched: true, text: "👋  @shopbot2" });
  });
  it("does not respond to another bot or remove part of an email", () => {
    const text = "@shopbot2 test@shopbot.cn";
    expect(readBotMention({ text, entities: [
      { type: "mention", offset: 0, length: 9 },
      { type: "email", offset: 10, length: 15 },
    ] }, bot)).toEqual({ matched: false, text });
  });
  it("checks linked mentions by Telegram user ID", () => {
    const linked = (id: number) => readBotMention({ text: "客服 你好", entities: [
      { type: "text_mention", user: { id }, offset: 0, length: 2 },
    ] }, bot);
    expect(linked(7)).toEqual({ matched: true, text: "你好" });
    expect(linked(8)).toEqual({ matched: false, text: "客服 你好" });
  });
  it.each([
    ["mention_only", false, false],
    ["reply_or_mention", false, true],
    ["always", true, true],
  ] as const)("applies %s to ordinary messages, replies and mentions", (activation, ordinary, reply) => {
    const handles = (wasMentioned: boolean, isReplyToRepresentative: boolean) =>
      resolveTelegramGroupHandling({ chatType: "group", activation, wasMentioned, isReplyToRepresentative }).shouldHandle;
    expect(handles(false, false)).toBe(ordinary);
    expect(handles(false, true)).toBe(reply);
    expect(handles(true, false)).toBe(true);
  });
});
