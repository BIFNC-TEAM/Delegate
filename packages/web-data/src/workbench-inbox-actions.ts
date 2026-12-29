import { Prisma } from "@prisma/client";
import { z } from "zod";
import { ownerEventFilter } from "./workbench-inbox-visibility";
import {
  boundaryPresets,
  knowledgeSettingsSchema,
} from "@delegate/domain/representative-knowledge-settings";
import {
  renderPublicConversationMessageText,
  runConversationWriteTransaction,
  writeInboxOutbound,
} from "./conversation-platform";

const id = z.string().min(1).max(160);
export const inboxActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.enum(["correction", "suggestion"]),
    messageId: id,
    requestKey: z.string().uuid(),
    revision: z.number().int().nonnegative(),
    text: z.string().trim().max(2000),
    note: z.string().trim().max(1000),
  }),
  z.object({
    action: z.literal("decide"),
    taskId: id,
    outcome: z.enum(["accept", "decline"]),
    text: z.string().trim().min(1).max(1200),
  }),
  z.object({ action: z.literal("finish_lead"), taskId: id }),
  z.object({ action: z.enum(["promote", "ignore", "restore"]), leadId: id }),
]);

export class InboxActionError extends Error {
  constructor(
    message: string,
    readonly status = 409,
  ) {
    super(message);
  }
}
/** The caller holds the conversation lock. Only operator replies carry a
 * client message id. Approval decisions and external correction notices can
 * also be OPERATOR messages, but are never evidence of a manual reply. */
export async function requireDeliveredInboxReply(
  tx: Prisma.TransactionClient,
  conversationId: string,
  operatorId: string,
  openedAt: Date,
) {
  // Web replies are delivered locally. An external channel also needs a
  // nonblank provider receipt, even if an older sender marked the row SENT.
  const [reply] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT m.id FROM "Message" m JOIN "Conversation" c ON c.id = m."conversationId"
    WHERE m."conversationId" = ${conversationId} AND m."senderType" = 'OPERATOR' AND m."senderId" = ${operatorId}
      AND m."clientMessageId" IS NOT NULL AND m."deliveryStatus" IN ('SENT', 'EDITED')
      AND m."createdAt" > ${openedAt} AND m."redactedAt" IS NULL AND m."failureCode" IS NULL
      AND m.text ~ '[^[:space:]]'
      AND (lower(trim(coalesce(c."sourceChannel", 'web'))) NOT IN ('telegram', 'matrix')
           OR m."externalMessageId" ~ '[^[:space:]]')
    LIMIT 1
  `;
  if (!reply) throw new InboxActionError("请先回复访客，消息送达后再标记此事项已处理。");
}

export const feedbackFields = {
  kind: true,
  sequence: true,
  before: true,
  after: true,
  note: true,
  createdAt: true,
} as const;
export function feedbackRecord(
  record: Prisma.InboxFeedbackGetPayload<{ select: typeof feedbackFields }>,
) {
  const { kind, sequence, before, after, note, createdAt } = record;
  return {
    kind,
    sequence,
    before,
    after,
    note,
    createdAt: createdAt.toISOString(),
  };
}
export const visibilityFields = {
  redactedAt: true,
  retentionExpiresAt: true,
  failureCode: true,
  deliveryStatus: true,
} as const;
export function readableMessage(
  message: Prisma.MessageGetPayload<{ select: typeof visibilityFields }>,
) {
  return (
    !message.redactedAt &&
    !message.failureCode &&
    !["CANCELED", "FAILED", "REDACTED"].includes(message.deliveryStatus) &&
    (!message.retentionExpiresAt || message.retentionExpiresAt > new Date())
  );
}

// Called by the boundary decision producer. The pinned published version is authoritative.
export async function recordWorkbenchApproval(input: {
  conversationId: string;
  messageId: string;
  ruleId: string;
}) {
  return runConversationWriteTransaction(async (tx) => {
    const message = await tx.message.findFirst({
      where: {
        ...ownerEventFilter(),
        id: input.messageId,
        conversationId: input.conversationId,
        senderType: "AUDIENCE",
        conversation: { representative: { id: { startsWith: "onboarding-" } } },
      },
      include: {
        conversation: { select: { representativeId: true } },
        episode: { include: { representativeVersion: true } },
      },
    });
    const version = message?.episode?.representativeVersion;
    if (
      !message ||
      !message.text?.trim() ||
      !readableMessage(message) ||
      !version ||
      version.representativeId !== message.conversation.representativeId ||
      message.episode?.conversationId !== message.conversationId ||
      !version.snapshot ||
      typeof version.snapshot !== "object" ||
      Array.isArray(version.snapshot)
    )
      throw new InboxActionError("无法确认这条消息使用的发布版本。");
    const parsed = knowledgeSettingsSchema.safeParse(
      version.snapshot.knowledgeSettings,
    );
    const rule =
      parsed.success &&
      parsed.data.boundaries.find(
        (r) => r.id === input.ruleId && r.action === "approve",
      );
    if (!rule) throw new InboxActionError("这条服务边界没有要求审批。");
    const boundary =
      boundaryPresets.find((p) => p.id === rule.id)?.name ?? rule.request;
    const sourceKey = "approval:" + message.id + ":" + rule.id;
    const task = await tx.inboxTask.upsert({
      where: {
        conversationId_sourceKey: {
          conversationId: message.conversationId,
          sourceKey,
        },
      },
      create: {
        conversationId: message.conversationId,
        sourceKey,
        messageId: message.id,
        versionId: version.id,
        kind: "approval",
        title: boundary,
        boundary,
        summary: boundary,
      },
      update: {},
    });
    await tx.conversation.update({
      where: { id: message.conversationId },
      data: { updatedAt: new Date() },
    });
    return task.id;
  });
}

export function commercialIntent(text: string) {
  if (
    /(?:不需要|不打算|暂不|无意|不想|取消|不考虑).{0,12}(?:采购|报价|合作|评审|培训|购买)|(?:not interested|no plans to|do not want to)/iu.test(
      text,
    )
  )
    return null;
  if (
    /(?:买房|购房|看房).{0,20}(?:咨询|预算|房源|预约)|(?:我想|我们想|请问).{0,15}(?:买房|看房|购房)/u.test(
      text,
    )
  )
    return "购房咨询";
  if (
    /(?:产品评审|团队培训|定制服务|企业采购|批量采购).{0,22}(?:多少钱|费用|报价|价格|预约|合作|怎么收费)|(?:报价|价格|多少钱).{0,12}(?:产品评审|团队培训|定制服务)|(?:can you|could you|we need|we would like).{0,40}(?:a quote|team training|a product review|bulk order)/iu.test(
      text,
    )
  )
    return "具体服务询价";
  if (
    /(?:我们|公司|团队|我方|企业|我)(?:想|有意|计划|打算|需要|准备|要).{0,18}(?:采购|批量购买|合作|定制服务|培训|评审)|(?:请|能否|麻烦|希望).{0,12}(?:提供|发一份|给.{0,4}一份).{0,12}(?:报价单|报价方案|合作方案)|(?:为|给)我们.{0,16}(?:做一次|安排).{0,12}(?:评审|培训)/u.test(
      text,
    )
  )
    return "服务合作咨询";
  return null;
}
export async function recordCommercialLead(
  tx: Prisma.TransactionClient,
  input: {
    representativeId: string;
    contactId: string;
    conversationId: string;
    episodeId: string | null;
    messageId: string;
    text: string;
  },
) {
  const title = commercialIntent(input.text);
  if (!title) return;
  await tx.lead.upsert({
    where: { evidenceMessageId: input.messageId },
    create: {
      representativeId: input.representativeId,
      contactId: input.contactId,
      conversationId: input.conversationId,
      episodeId: input.episodeId,
      evidenceMessageId: input.messageId,
      kind: title,
      title,
      source: "访客消息",
    },
    update: {},
  });
}

export async function performInboxAction(
  slug: string,
  conversationId: string,
  ownerId: string,
  action: z.infer<typeof inboxActionSchema>,
) {
  return runConversationWriteTransaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${conversationId}))`;
    const conversation = await tx.conversation.findFirst({
      where: {
        id: conversationId,
        representative: { slug, ownerId, id: { startsWith: "onboarding-" } },
      },
      include: {
        episodes: { orderBy: { sequence: "desc" }, take: 1 },
        channelBindings: {
          include: {
            representativeBinding: {
              select: { endpointLifecycleRevision: true },
            },
          },
        },
        assignments: { where: { status: "ACTIVE" }, take: 1 },
      },
    });
    if (!conversation) throw new InboxActionError("找不到这个会话。", 404);
    const now = new Date();
    const touch = async (publicMessage = false) =>
      tx.conversation.update({
        where: { id: conversationId },
        data: publicMessage ? { lastMessageAt: now } : { updatedAt: now },
      });
    if ("messageId" in action) {
      const target = await tx.message.findFirst({
        where: {
          ...ownerEventFilter(),
          id: action.messageId,
          conversationId,
          senderType: "REPRESENTATIVE",
        },
        include: { inboxFeedback: { orderBy: { sequence: "desc" } } },
      });
      if (
        !target ||
        !readableMessage(target) ||
        !["SENT", "EDITED"].includes(target.deliveryStatus)
      )
        throw new InboxActionError("只能处理已发送且仍可查看的对外代理回复。");
      const same = target.inboxFeedback.find(
        (r) => r.requestKey === action.requestKey,
      );
      if (same) {
        if (
          same.kind !== action.action ||
          same.after !== action.text ||
          same.note !== action.note
        )
          throw new InboxActionError("重复提交的内容不一致。");
        return { id: same.id };
      }
      const current = target.inboxFeedback.find((r) => r.kind === "correction");
      if ((current?.sequence ?? 0) !== action.revision)
        throw new InboxActionError("这条回复刚刚更新，请重新打开再编辑。");
      const before =
        current?.after ?? renderPublicConversationMessageText(target);
      const correction = action.action === "correction";
      if (
        correction
          ? !action.text || before.trim() === action.text
          : (!action.text || action.text === before.trim()) && !action.note
      )
        throw new InboxActionError(
          correction
            ? "请填写与当前回复不同的修正内容。"
            : "请填写改写内容或改进说明。",
          400,
        );
      let noticeId: string | null = null;
      if (correction) {
        const episodeId = target.episodeId ?? conversation.episodes[0]?.id;
        if (!episodeId) throw new InboxActionError("会话缺少服务记录。");
        const noticeText =
          conversation.sourceChannel === "web"
            ? "委托人修正了一条回复。"
            : "委托人修正了一条回复。\n" +
              action.text +
              (action.note ? "\n" + action.note : "");
        noticeId = (
          await writeInboxOutbound(
            tx,
            conversation,
            episodeId,
            {
              operatorId: ownerId,
              operatorName: "委托人",
              text: noticeText,
              notice: true,
            },
            now,
          )
        ).id;
      }
      const sequence =
        (target.inboxFeedback.find((r) => r.kind === action.action)?.sequence ??
          0) + 1;
      const feedback = await tx.inboxFeedback.create({
        data: {
          messageId: target.id,
          kind: action.action,
          requestKey: action.requestKey,
          sequence,
          before,
          after: action.text,
          note: action.note,
          author: ownerId,
          noticeId,
        },
      });
      await touch(correction);
      return { id: feedback.id };
    }
    if ("leadId" in action) {
      const lead = await tx.lead.findFirst({
        where: {
          id: action.leadId,
          conversationId,
          OR: [{ evidenceMessageId: null }, { evidenceMessage: { ...ownerEventFilter(), conversationId } }],
          representativeId: conversation.representativeId,
        },
        include: { inboxTask: true, evidenceMessage: true },
      });
      if (!lead) throw new InboxActionError("找不到这条线索。", 404);
      if (action.action === "promote") {
        if (lead.ignoredAt || ["WON", "LOST", "ARCHIVED"].includes(lead.status))
          throw new InboxActionError("仅可跟进有效线索。");
        if (
          (lead.evidenceMessageId || lead.source === "访客消息") &&
          (!lead.evidenceMessage || !readableMessage(lead.evidenceMessage))
        )
          throw new InboxActionError("来源消息已不可用。");
        if (lead.handoffRequestId || lead.inboxTask)
          return { id: lead.handoffRequestId ?? lead.inboxTask!.id };
        const task = await tx.inboxTask.create({
          data: {
            conversationId,
            createdAt: now,
            sourceKey: "lead:" + lead.id,
            leadId: lead.id,
            messageId: lead.evidenceMessageId,
            kind: "lead",
            title: lead.title,
            summary: lead.summary ?? lead.title,
          },
        });
        await touch();
        return { id: task.id };
      }
      await tx.lead.update({
        where: { id: lead.id },
        data: {
          ignoredAt: action.action === "ignore" ? now : null,
          ...(action.action === "restore" && lead.status === "ARCHIVED"
            ? { status: "NEW" as const }
            : {}),
        },
      });
      await touch();
      return { id: lead.id };
    }
    const task = await tx.inboxTask.findFirst({
      where: {
        id: action.taskId,
        conversationId,
        OR: [{ messageId: null }, { message: { ...ownerEventFilter(), conversationId } }],
        kind: action.action === "decide" ? "approval" : "lead",
      },
    });
    if (!task) throw new InboxActionError("找不到这个待处理事项。", 404);
    const outcome = action.action === "decide" ? action.outcome : "completed";
    if (task.outcome) {
      if (
        task.outcome !== outcome ||
        (action.action === "decide" && action.text !== task.reply)
      )
        throw new InboxActionError("此事项已由委托人处理。");
      return { id: task.id };
    }
    if (action.action === "decide") {
      const episodeId = conversation.episodes[0]?.id;
      if (!episodeId) throw new InboxActionError("会话缺少服务记录。");
      await writeInboxOutbound(
        tx,
        conversation,
        episodeId,
        { operatorId: ownerId, operatorName: "委托人", text: action.text },
        now,
      );
    } else {
      if (conversation.assignments[0]?.operatorId !== ownerId)
        throw new InboxActionError("请先接管会话。");
      await requireDeliveredInboxReply(tx, conversationId, ownerId, task.createdAt);
    }
    await tx.inboxTask.update({
      where: { id: task.id },
      data: {
        outcome,
        decidedBy: ownerId,
        reply: action.action === "decide" ? action.text : null,
      },
    });
    await touch(action.action === "decide");
    return { id: task.id };
  });
}
