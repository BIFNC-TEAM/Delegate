import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createPrivateChannelFixture } from "../../../packages/web-data/tests/private-channel-fixture";
import { prisma } from "../src/prisma";
import { createTelegramBotRuntime } from "../src/telegram-bot-runtime";
import { findDefaultTelegramBinding, sendTelegramGroupNotice } from "../src/runtime-store";
import { runWithTelegramRuntimeContext } from "../src/telegram-runtime-context";
import type { Bot } from "grammy";

const telegram = vi.hoisted(() => ({
  bot: undefined as Bot | undefined, botId: 0, username: "shopbot", sent: [] as { chat_id: number; text: string }[],
  answered: [] as string[],
}));

// Dispatch real grammY updates. No provider request or polling leaves this process.
vi.mock("grammy", async original => {
  const api = await original<typeof import("grammy")>();
  return { ...api, Bot: class extends api.Bot {
    constructor(token: string) {
      super(token, {
        client: {
          apiRoot: "http://127.0.0.1:1",
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const method = String(input).split("/").at(-1);
            if (method === "getMe") return Response.json({ ok: true, result: {
              id: telegram.botId, is_bot: true, username: telegram.username, first_name: "Shop",
            } });
            if (method === "setMyCommands") return Response.json({ ok: true, result: true });
            if (method === "answerCallbackQuery" && typeof init?.body === "string") {
              telegram.answered.push(JSON.parse(init.body).callback_query_id);
              return Response.json({ ok: true, result: true });
            }
            if (method === "sendMessage" && typeof init?.body === "string") {
              const payload = JSON.parse(init.body);
              telegram.sent.push({ chat_id: Number(payload.chat_id), text: payload.text,
                ...(payload.reply_markup ? { reply_markup: payload.reply_markup } : {}) });
              return Response.json({ ok: true, result: { message_id: telegram.sent.length, date: Math.floor(Date.now() / 1000) } });
            }
            throw new Error("Unexpected Telegram operation " + method);
          },
        },
      });
      telegram.bot = this;
    }
  } };
});

const enabled = process.env.DELEGATE_C018_CHANNEL_TEST === "1";
if (enabled) {
  const target = new URL(process.env.DATABASE_URL ?? "");
  if (target.hostname !== "127.0.0.1" || target.pathname !== "/c018_channels_test") {
    throw new Error("Use the isolated loopback c018_channels_test database.");
  }
}
afterAll(async () => { if (enabled) await prisma.$disconnect(); });

async function startTestBot(groupActivation: string) {
  const f = await createPrivateChannelFixture("telegram", { identity: { displayName: "预约助手" }, groupActivation });
  telegram.sent.length = 0;
  telegram.answered.length = 0;
  telegram.botId = Number(f.binding.connectionId);
  const runtime = await createTelegramBotRuntime({
    internalConnectionId: f.binding.telegramBotConnectionId!, botId: String(telegram.botId),
    token: "synthetic:local-only", credentialRevision: 1,
  });
  onTestFinished(() => runtime.stop("SUPERVISOR"));
  return f;
}

describe.skipIf(!enabled)("C018 Telegram group routing", () => {
  it("keeps commands and old plan buttons out of private handlers, including cross-bot start links", async () => {
    const f = await startTestBot("mention_only");
    const foreign = await createPrivateChannelFixture("matrix", { identity: { displayName: "不属于本机器人的代表" } });
    const chat = { type: "group" as const, id: -654321, title: "群命令" };
    const from = { is_bot: false, id: Number(f.senderId), first_name: "访客" };
    const dm = { type: "private" as const, id: from.id, first_name: from.first_name };
    let seq = 100;
    const command = (token: string, payload = "", fields: Record<string, unknown> = {}) => telegram.bot!.handleUpdate({
      update_id: seq++, message: { message_id: seq, date: Math.floor(Date.now() / 1000), chat, from,
        text: token + payload, entities: [{ type: "bot_command", offset: 0, length: token.length }], ...fields },
    });
    const sessions = () => prisma.chatSession.findMany({ where: { telegramBotConnectionId: f.binding.telegramBotConnectionId } });
    const routes = () => prisma.conversationChannelBinding.findMany({
      where: { representativeBindingId: f.binding.id }, select: { id: true, conversationId: true, externalConversationId: true },
    });
    // Private clients without command entities still support deep links.
    await command("/start", " rep_" + f.principal.representativeSlug, { chat: dm, entities: [] });
    expect(telegram.sent.at(-1)?.text).toContain("预约助手");
    const initial = await sessions();
    expect(initial).toMatchObject([{ telegramChatId: f.senderId, representativeId: f.binding.representativeId }]);
    const bindings = await routes();
    const conversationCount = await prisma.conversation.count();
    const other = " rep_" + foreign.principal.representativeSlug;
    await command("/start", other, { chat: dm });
    expect(telegram.sent.at(-1)?.text).toContain("原会话保持不变");
    telegram.sent.length = 0;

    const notice = { chat_id: chat.id, text: "当前统一会话版本仅支持 Telegram 私聊，请在私聊中继续。" };
    await command("/start@ShopBot", other);
    expect(telegram.sent).toEqual([notice]);
    const commands = ["plans", "buy", "paysupport", "bind", "compute", "memory_share", "memory_unshare", "forget", "delete_memory", "help"];
    for (const name of commands) await command("/" + name + "@shopbot");
    expect(telegram.sent).toEqual(Array(commands.length + 1).fill(notice));
    telegram.sent.length = 0;
    for (const name of ["start", ...commands]) await command("/" + name);
    await command("/start@shopbot", other, { entities: [] });
    await command("/start@shopbot2", other);
    await command("/start@shopbot2", other, { entities: [{ type: "bot_command", offset: 0, length: "/start@shopbot".length }] });
    await telegram.bot!.handleUpdate({ update_id: seq++, channel_post: {
      message_id: seq, date: 1, chat: { type: "channel", id: -777, title: "频道" }, from,
      text: "/start@shopbot" + other, entities: [{ type: "bot_command", offset: 0, length: "/start@shopbot".length }],
    } });
    const callback = { from, data: "plans:show", chat_instance: "local" };
    await telegram.bot!.handleUpdate({ update_id: seq++, callback_query: { ...callback, id: "group",
      message: { message_id: seq, date: 1, chat } } });
    await telegram.bot!.handleUpdate({ update_id: seq++, callback_query: { ...callback, id: "inline", inline_message_id: "old" } });
    expect(telegram.answered).toEqual(["group", "inline"]);
    expect(telegram.sent).toEqual([]);
    await telegram.bot!.handleUpdate({ update_id: seq++, callback_query: { ...callback, id: "private",
      message: { message_id: seq, date: 1, chat: dm } } });
    expect(telegram.sent).toMatchObject([{ chat_id: dm.id, text: expect.stringContaining("预约助手") }]);
    telegram.sent.length = 0;
    await prisma.representativeChannelBinding.update({ where: { id: f.binding.id }, data: { desiredState: "PAUSED" } });
    await command("/start@shopbot", other);
    await command("/plans@shopbot");
    await command("/compute@shopbot");
    expect(telegram.sent).toEqual([]);
    expect(await sessions()).toEqual(initial);
    expect(await routes()).toEqual(bindings);
    expect(await prisma.conversation.count()).toBe(conversationCount);
  });

  it.each(["reply_or_mention", "always"])("checks command addressees before applying %s", async groupActivation => {
    await startTestBot(groupActivation);
    const chat = { type: "supergroup" as const, id: -654321, title: "群命令" };
    const from = { is_bot: false, id: 123, first_name: "访客" };
    const reply = { message_id: 1, chat, date: 1, from: { is_bot: true, id: telegram.botId, first_name: "Shop" } };
    const command = (id: number, text: string, isReply = false) => telegram.bot!.handleUpdate({
      update_id: id, message: { message_id: id, date: 2, chat, from, text,
        entities: [{ type: "bot_command", offset: 0, length: text.length }], ...(isReply ? { reply_to_message: reply } : {}) },
    });
    await command(2, "/plans@shopbot2", true);
    expect(telegram.sent).toEqual([]);
    await command(3, "/plans");
    expect(telegram.sent).toHaveLength(groupActivation === "always" ? 1 : 0);
    await command(4, "/plans", true);
    expect(telegram.sent).toEqual(Array(groupActivation === "always" ? 2 : 1).fill({
      chat_id: chat.id, text: "当前统一会话版本仅支持 Telegram 私聊，请在私聊中继续。",
    }));
  });

  it("checks the published group policy and exact entities without creating group conversations or moving bindings", async () => {
    const f = await startTestBot("reply_or_mention");
    const chat = { type: "supergroup" as const, id: -123456, title: "本机测试" };
    const user = { is_bot: false, id: 5555, first_name: "测试访客" };
    const bot = { is_bot: true, id: telegram.botId, first_name: "Shop", username: telegram.username };
    let seq = 1;
    const group = (text: string, fields: Record<string, unknown> = {}) => telegram.bot!.handleUpdate({
      update_id: seq++, message: { message_id: seq, date: Math.floor(Date.now() / 1000), chat, from: user, text, ...fields },
    });
    const mention = (offset: number, length: number) => ({ entities: [{ type: "mention", offset, length }] });
    const reply = (id: number) => ({ reply_to_message: { message_id: 1, chat, date: 1, from: { ...bot, id } } });
    const query = { representativeId: f.binding.representativeId };
    const count = () => prisma.conversation.count({ where: query });
    const before = await count();
    await group("👋 @shopbot2", mention(3, 9));
    await group("@shopbot");
    await group("回复别的机器人", reply(bot.id + 1));
    expect(telegram.sent).toEqual([]);
    expect(await count()).toBe(before);
    await group("👋 @ShopBot", mention(3, 8));
    await group("回复本机器人", { ...reply(bot.id), from: { ...user, id: 6666 } });
    expect(telegram.sent).toEqual(Array(2).fill({
      chat_id: chat.id, text: "当前统一会话版本仅支持 Telegram 私聊，请在私聊中继续。",
    }));
    const second = { ...chat, id: -234567 };
    await group("@shopbot", { ...mention(0, 8), chat: second });
    expect(telegram.sent.map(row => row.chat_id)).toEqual([chat.id, chat.id, second.id]);
    expect(await count()).toBe(before);
    expect(await prisma.conversationChannelBinding.count({ where: {
      representativeBindingId: f.binding.id, externalConversationId: String(chat.id),
    } })).toBe(0);
    await prisma.representativeChannelBinding.update({
      where: { id: f.binding.id }, data: { desiredState: "PAUSED" },
    });
    await group("@shopbot", mention(0, 8));
    expect(telegram.sent).toHaveLength(3);
    expect(await count()).toBe(before);
  });

  it("rejects stale targets after reassignment, credential rotation, or loss of a native Telegram route", async () => {
    const f = await createPrivateChannelFixture("telegram", { identity: { displayName: "活动预约" }, groupActivation: "mention_only" });
    const { connectionId, telegramBotConnectionId, id } = f.binding;
    const notice = vi.fn(async () => {});
    await runWithTelegramRuntimeContext({ botId: connectionId!, internalConnectionId: telegramBotConnectionId! }, async () => {
      const original = await findDefaultTelegramBinding();
      expect(original).toBeDefined();
      await prisma.representativeChannelBinding.update({ where: { id }, data: { endpointAssignmentRevision: { increment: 1 } } });
      await sendTelegramGroupNotice(original!, 1, notice);
      expect(notice).not.toHaveBeenCalled();
      const current = await findDefaultTelegramBinding();
      await prisma.telegramBotConnection.update({ where: { id: telegramBotConnectionId! }, data: { credentialRevision: 2 } });
      await sendTelegramGroupNotice(current!, 1, notice);
      expect(notice).not.toHaveBeenCalled();
      await sendTelegramGroupNotice(current!, 2, notice);
      expect(notice).toHaveBeenCalledOnce();
      await prisma.representativeChannelBinding.update({ where: { id }, data: { transport: null } });
      await sendTelegramGroupNotice(current!, 2, notice);
      expect(notice).toHaveBeenCalledOnce();
    });
  });
});
