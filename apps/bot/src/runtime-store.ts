import type { PlanTier } from "@delegate/domain";
import type { ModelContextSegmentTrace } from "@delegate/lifecycle-hooks";
import {
  assertConversationChannelDeliveryAvailable,
  completeConversationIntake,
  ConversationAiDeliveryControlError,
  createOrReuseHandoffRequestInTransaction,
  fulfillServicePaymentOrder,
  resolveChannelAudienceIdentity,
  resolveChannelAvailability,
} from "@delegate/web-data";
import {
  handoffFollowUpDedupeKey,
  getWorkflowEngineConfig,
  resolveWorkflowDispatchTarget,
  scheduleHandoffFollowUp,
  shouldDispatchWorkflowViaTemporalOutbox,
} from "@delegate/workflows";
import type {
  ConversationPlan,
  ConversationUsage,
  StructuredCollectorState,
} from "@delegate/runtime";
import {
  buildStructuredCollectorHandoffSummary,
  buildStructuredCollectorOwnerAction,
  calculateStructuredCollectorPriority,
  formatStructuredCollectorSummary,
  readStructuredCollectorState,
} from "@delegate/runtime";
import {
  AudienceRole,
  Channel,
  ChannelDesiredState,
  ChannelHealthStatus,
  ChannelSourceProvider,
  ChannelTransport,
  ComputeFilesystemMode,
  ComputeNetworkMode,
  ContactStage,
  EventType,
  HandoffStatus,
  InvoiceStatus,
  MessageSenderType,
  PaymentProvider,
  Prisma,
  PricingPlanType,
  RepresentativeChannelKind,
  TelegramBotConnectionStatus,
} from "@prisma/client";

import { prisma } from "./prisma";
import { assertTelegramStarsLivePaymentEnabled } from "./conversation-platform-mode";
import {
  buildTelegramAssignmentEpochScope,
  planTelegramBotChannelBindingSynchronization,
} from "./telegram-runtime";
import {
  getTelegramRuntimeContext,
  requireTelegramRuntimeContext,
} from "./telegram-runtime-context";

export type TelegramActor = {
  telegramUserId: number;
  username?: string;
  displayName?: string;
  chatId: number | string;
  channel: Channel;
};

export type ConversationContextRecord = {
  representativeId: string;
  representativeSlug: string;
  audienceIdentityId: string;
  contactId: string;
  conversationId: string;
  contactIsPaid: boolean;
  usage: ConversationUsage;
  collectorState: StructuredCollectorState | null;
  openviking: {
    autoRecall: boolean;
  };
  compute: {
    enabled: boolean;
    defaultPolicyMode: "allow" | "ask" | "deny";
    baseImage: string;
    maxSessionMinutes: number;
    autoApproveTokenLimit: number;
    artifactRetentionDays: number;
    networkMode: "no_network" | "allowlist" | "full";
    networkAllowlist: string[];
    filesystemMode: "workspace_only" | "read_only_workspace" | "ephemeral_full";
    conversationBudgetRemainingCredits?: number;
  };
};

type ConversationAuditScope = Pick<
  ConversationContextRecord,
  "representativeId" | "representativeSlug" | "contactId" | "conversationId"
>;

type TransactionClient = Prisma.TransactionClient;

const workflowEngineConfig = getWorkflowEngineConfig(process.env);

type SuccessfulPaymentInput = {
  invoicePayload: string;
  totalAmount: number;
  currency: string;
  telegramUserId: number;
  telegramPaymentChargeId: string;
  providerPaymentChargeId?: string;
};

export type TelegramPaymentConfirmation = {
  planName: string;
  starsAmount: number;
  representativeSlug: string;
  representativeId: string;
  contactId: string;
  conversationId?: string;
  planType: PlanTier;
};

export type TelegramPaymentProcessingResult =
  | {
      status: "confirmed";
      confirmation: TelegramPaymentConfirmation;
    }
  | {
      status: "retrying";
    };

const telegramPaymentProcessingLeaseMs = 30_000;
const telegramPaymentMaximumBackoffMs = 15 * 60_000;

export async function synchronizeTelegramBotChannelBindings(input: {
  internalConnectionId: string;
  botId: string;
  username?: string;
  legacy?: boolean;
}): Promise<number> {
  const internalConnectionId = input.internalConnectionId.trim();
  const botId = input.botId.trim();
  if (!internalConnectionId) {
    throw new Error("Telegram internal connection id is required.");
  }
  if (!/^[1-9]\d*$/.test(botId)) {
    throw new Error("Telegram bot connection id must be numeric.");
  }
  if (!process.env.DATABASE_URL?.trim()) {
    return 0;
  }

  const username = input.username?.trim().replace(/^@/, "");
  const bindings = await prisma.representativeChannelBinding.findMany({
    where: { kind: RepresentativeChannelKind.TELEGRAM },
    select: {
      id: true,
      transport: true,
      sourceProvider: true,
      connectionId: true,
      telegramBotConnectionId: true,
    },
  });
  const synchronization = planTelegramBotChannelBindingSynchronization(
    bindings,
    {
      internalConnectionId,
      botId,
      ...(input.legacy !== undefined ? { legacy: input.legacy } : {}),
    },
  );
  if (synchronization.conflictingBindingIds.length > 0) {
    throw new Error(
      "Telegram Bot connection conflicts with an existing direct channel binding.",
    );
  }
  if (synchronization.updateBindingIds.length === 0) {
    return 0;
  }

  const result = await prisma.representativeChannelBinding.updateMany({
    where: {
      id: { in: synchronization.updateBindingIds },
      kind: RepresentativeChannelKind.TELEGRAM,
      AND: [
        {
          OR: [
            { transport: null },
            { transport: ChannelTransport.TELEGRAM },
          ],
        },
        {
          OR: [
            { sourceProvider: null },
            { sourceProvider: ChannelSourceProvider.TELEGRAM },
          ],
        },
        {
          OR: [
            { connectionId: botId },
          ],
        },
        input.legacy
          ? {
              OR: [
                { telegramBotConnectionId: null },
                { telegramBotConnectionId: internalConnectionId },
              ],
            }
          : { telegramBotConnectionId: internalConnectionId },
      ],
    },
    data: {
      transport: ChannelTransport.TELEGRAM,
      sourceProvider: ChannelSourceProvider.TELEGRAM,
      connectionId: botId,
      ...(username ? { externalUserId: `@${username}` } : {}),
      healthStatus: ChannelHealthStatus.HEALTHY,
      status: "CONNECTED",
      lastHealthCheckAt: new Date(),
      lastError: null,
    },
  });
  if (result.count !== synchronization.updateBindingIds.length) {
    throw new Error(
      "Telegram channel bindings changed while the Bot connection was being synchronized.",
    );
  }
  return result.count;
}

export async function getConversationContext(
  representativeSlug: string,
  actor: TelegramActor,
): Promise<ConversationContextRecord> {
  const telegramRuntime = requireTelegramRuntimeContext();
  const now = new Date();
  const telegramUserId = String(actor.telegramUserId);
  const channelUserId = `telegram:${telegramUserId}`;
  const connectionId = telegramRuntime.botId;
  const context = await prisma.$transaction(async (tx) => {
    const representative = await tx.representative.findUnique({
      where: { slug: representativeSlug },
    });
    if (!representative) {
      throw new Error(
        `Representative "${representativeSlug}" not found. Run db:seed first.`,
      );
    }
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(
        hashtext(${`telegram-bot-channel:${representative.id}`})
      )
    `;
    const representativeBinding =
      await tx.representativeChannelBinding.findFirst({
      where: {
        representativeId: representative.id,
        kind: RepresentativeChannelKind.TELEGRAM,
        transport: ChannelTransport.TELEGRAM,
        sourceProvider: ChannelSourceProvider.TELEGRAM,
        connectionId,
        endpointAssignmentRevision: { gt: 0 },
        desiredState: ChannelDesiredState.ACTIVE,
        ...(telegramRuntime.internalConnectionId.startsWith("legacy:")
          ? {
              OR: [
                { telegramBotConnectionId: null },
                {
                  telegramBotConnectionId:
                    telegramRuntime.internalConnectionId,
                },
              ],
            }
          : {
              telegramBotConnectionId:
                telegramRuntime.internalConnectionId,
              telegramBotConnection: {
                status: TelegramBotConnectionStatus.ACTIVE,
              },
            }),
      },
      select: {
        id: true,
        connectionId: true,
        endpointAssignmentRevision: true,
      },
    });
    if (!representativeBinding) {
      throw new Error(
        "This Telegram Bot is not assigned to the selected representative.",
      );
    }
    const assignmentRevision =
      representativeBinding.endpointAssignmentRevision;
    const assignmentScope = buildTelegramAssignmentEpochScope({
      representativeId: representative.id,
      botId: connectionId,
      chatId: actor.chatId,
      assignmentRevision,
    });
    const audienceIdentity = await resolveChannelAudienceIdentity(
      {
        provider: "TELEGRAM",
        providerSubject: telegramUserId,
        issuer: "delegate-managed-bot",
        connectionId,
        now,
      },
      tx as never,
    );
    const contact = await tx.contact.upsert({
      where: {
        representativeId_telegramUserId: {
          representativeId: representative.id,
          telegramUserId,
        },
      },
      create: {
        representativeId: representative.id,
        audienceIdentityId: audienceIdentity.id,
        telegramUserId,
        channelUserId,
        externalUserId: channelUserId,
        username: actor.username ?? null,
        displayName:
          actor.displayName
          ?? actor.username
          ?? String(actor.telegramUserId),
        role: AudienceRole.OTHER,
        stage: ContactStage.NEW,
        isPaid: false,
        source: actor.channel.toLowerCase(),
        sourceChannel: "telegram",
        lastSeenAt: now,
      },
      update: {
        audienceIdentityId: audienceIdentity.id,
        channelUserId,
        externalUserId: channelUserId,
        username: actor.username ?? null,
        displayName:
          actor.displayName
          ?? actor.username
          ?? String(actor.telegramUserId),
        source: actor.channel.toLowerCase(),
        sourceChannel: "telegram",
        lastSeenAt: now,
      },
    });
    const conversation = await tx.conversation.upsert({
      where: {
        representativeId_telegramChatId_contactId: {
          representativeId: representative.id,
          telegramChatId: assignmentScope.scopedTelegramChatId,
          contactId: contact.id,
        },
      },
      create: {
        representativeId: representative.id,
        contactId: contact.id,
        audienceIdentityId: audienceIdentity.id,
        telegramChatId: assignmentScope.scopedTelegramChatId,
        channel: actor.channel,
        sourceChannel: "telegram",
        externalConversationId: String(actor.chatId),
        state: "ACTIVE",
        freeRepliesUsed: 0,
        lastMessageAt: now,
      },
      update: {
        audienceIdentityId: audienceIdentity.id,
        channel: actor.channel,
        sourceChannel: "telegram",
        externalConversationId: String(actor.chatId),
        lastMessageAt: now,
      },
    });
    const bindingKey = assignmentScope.bindingKey;
    await tx.conversationChannelBinding.upsert({
      where: { bindingKey },
      create: {
        conversationId: conversation.id,
        representativeBindingId: representativeBinding.id,
        representativeAssignmentRevision: assignmentRevision,
        kind: "TELEGRAM",
        transport: ChannelTransport.TELEGRAM,
        sourceProvider: ChannelSourceProvider.TELEGRAM,
        connectionId,
        bindingKey,
        externalConversationId: String(actor.chatId),
        metadata: {
          source: "telegram_bot",
          telegramUserId,
          telegramBotConnectionId:
            telegramRuntime.internalConnectionId,
          botId: connectionId,
          representativeAssignmentRevision: assignmentRevision,
        },
      },
      update: {
        conversationId: conversation.id,
        representativeBindingId: representativeBinding.id,
        representativeAssignmentRevision: assignmentRevision,
        transport: ChannelTransport.TELEGRAM,
        sourceProvider: ChannelSourceProvider.TELEGRAM,
        connectionId,
      },
    });
    return {
      representative,
      audienceIdentity,
      contact,
      conversation,
    };
  });
  const {
    representative,
    audienceIdentity,
    contact,
    conversation,
  } = context;

  return {
    representativeId: representative.id,
    representativeSlug: representative.slug,
    audienceIdentityId: audienceIdentity.id,
    contactId: contact.id,
    conversationId: conversation.id,
    contactIsPaid: contact.isPaid,
    usage: {
      freeRepliesUsed: conversation.freeRepliesUsed,
      passUnlocked: Boolean(conversation.passUnlockedAt),
      deepHelpUnlocked: Boolean(conversation.deepHelpUnlockedAt),
    },
    collectorState: readStructuredCollectorState(conversation.collectorState),
    openviking: {
      autoRecall: representative.openvikingAutoRecall,
    },
    compute: {
      enabled: representative.computeEnabled,
      defaultPolicyMode: representative.computeDefaultPolicyMode.toLowerCase() as
        | "allow"
        | "ask"
        | "deny",
      baseImage: representative.computeBaseImage,
      maxSessionMinutes: representative.computeMaxSessionMinutes,
      autoApproveTokenLimit: representative.computeAutoApproveTokenLimit,
      artifactRetentionDays: representative.computeArtifactRetentionDays,
      networkMode: mapComputeNetworkModeFromDb(representative.computeNetworkMode),
      networkAllowlist: representative.computeNetworkAllowlist,
      filesystemMode: mapComputeFilesystemModeFromDb(representative.computeFilesystemMode),
    },
  };
}

export async function findTelegramInboundMessageEditTarget(input: {
  chatId: string;
  externalMessageId: string;
  senderId: string;
}): Promise<{
  messageId: string;
  conversationId: string;
  representativeSlug: string;
} | null> {
  const chatId = input.chatId.trim();
  const externalMessageId = input.externalMessageId.trim();
  const senderId = input.senderId.trim();
  if (!chatId || !externalMessageId || !senderId) return null;
  const connectionId = requireTelegramRuntimeContext().botId;

  const message = await prisma.message.findFirst({
    where: {
      externalMessageId,
      senderId,
      senderType: MessageSenderType.AUDIENCE,
      channelBinding: {
        kind: RepresentativeChannelKind.TELEGRAM,
        connectionId,
        externalConversationId: chatId,
      },
    },
    select: {
      id: true,
      conversationId: true,
      conversation: {
        select: {
          representative: { select: { slug: true } },
        },
      },
    },
  });
  return message
    ? {
        messageId: message.id,
        conversationId: message.conversationId,
        representativeSlug: message.conversation.representative.slug,
      }
    : null;
}

export async function getActiveRepresentativeSlugForChat(
  telegramChatId: number | string,
): Promise<string | null> {
  const telegramRuntime = requireTelegramRuntimeContext();
  const session = await prisma.chatSession.findFirst({
    where: {
      telegramChatId: String(telegramChatId),
      telegramBotConnectionId:
        telegramRuntime.internalConnectionId.startsWith("legacy:")
          ? null
          : telegramRuntime.internalConnectionId,
    },
    include: {
      representative: {
        select: {
          slug: true,
        },
      },
    },
  });

  return session?.representative.slug ?? null;
}

function defaultTelegramBindingFilter(): Prisma.RepresentativeChannelBindingWhereInput {
  const telegramRuntime = requireTelegramRuntimeContext();
  return {
    kind: RepresentativeChannelKind.TELEGRAM,
    connectionId: telegramRuntime.botId,
    desiredState: ChannelDesiredState.ACTIVE,
    ...(telegramRuntime.internalConnectionId.startsWith("legacy:")
      ? {
          OR: [
            { telegramBotConnectionId: null },
            {
              telegramBotConnectionId:
                telegramRuntime.internalConnectionId,
            },
          ],
        }
      : {
          telegramBotConnectionId:
            telegramRuntime.internalConnectionId,
        }),
  };
}

export async function findDefaultTelegramBinding() {
  const bindings = await prisma.representativeChannelBinding.findMany({
    where: defaultTelegramBindingFilter(),
    take: 2,
    select: {
      id: true, representativeId: true, endpointAssignmentRevision: true, endpointLifecycleRevision: true,
      representative: { select: { slug: true, activeVersionId: true } },
    },
  });
  return bindings.length === 1 ? bindings[0] : undefined;
}

export async function getDefaultRepresentativeSlugForTelegramBot(): Promise<string | null> {
  return (await findDefaultTelegramBinding())?.representative.slug ?? null;
}

// An unsupported group chat has no private conversation. Never create one just
// to send the DM redirect, or a second group member can move the first binding.
export async function sendTelegramGroupNotice(
  target: NonNullable<Awaited<ReturnType<typeof findDefaultTelegramBinding>>>,
  credentialRevision: number,
  send: () => Promise<unknown>,
) {
  const runtime = requireTelegramRuntimeContext();
  await prisma.$transaction(async tx => {
    // Use the same lock order as withActiveTelegramRepresentativeChannelFence.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`telegram-bot-channel:${target.representativeId}`}))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`telegram-bot-connection:${runtime.botId}`}))`;
    const candidates = await tx.representativeChannelBinding.findMany({
      where: defaultTelegramBindingFilter(),
      take: 2,
      select: {
        id: true, representativeId: true, status: true, desiredState: true, healthStatus: true,
        transport: true, sourceProvider: true,
        endpointAssignmentRevision: true, endpointLifecycleRevision: true, connectionId: true,
        telegramBotConnectionId: true,
        telegramBotConnection: { select: { id: true, botId: true, status: true, credentialRevision: true } },
        representative: { select: {
          activeVersionId: true, lifecycleState: true, publicMode: true,
          runtimePolicyOverlays: {
            where: { enabled: true },
            select: { enabled: true, priority: true, startsAt: true, expiresAt: true, payload: true },
          },
        } },
      },
    });
    const current = candidates[0];
    if (candidates.length !== 1 || !current || current.id !== target.id
      || current.representativeId !== target.representativeId
      || current.transport !== ChannelTransport.TELEGRAM || current.sourceProvider !== ChannelSourceProvider.TELEGRAM
      || current.endpointLifecycleRevision !== target.endpointLifecycleRevision
      || current.representative.activeVersionId !== target.representative.activeVersionId
      || (current.telegramBotConnection && current.telegramBotConnection.credentialRevision !== credentialRevision)) return;
    const { representative } = current;
    const availability = resolveChannelAvailability({
      channel: "telegram",
      lifecycleState: representative.lifecycleState,
      activeVersionId: representative.activeVersionId,
      publicMode: representative.publicMode,
      binding: { legacyStatus: current.status, desiredState: current.desiredState, healthStatus: current.healthStatus },
      telegramEndpoint: {
        conversationConnectionId: runtime.botId,
        conversationRepresentativeAssignmentRevision: target.endpointAssignmentRevision,
        representativeConnectionId: current.connectionId,
        representativeAssignmentRevision: current.endpointAssignmentRevision,
        representativeTelegramBotConnectionId: current.telegramBotConnectionId,
        representativeTelegramBot: current.telegramBotConnection,
      },
      overlays: representative.runtimePolicyOverlays.map(overlay => ({
        ...overlay,
        payload: overlay.payload && typeof overlay.payload === "object" && !Array.isArray(overlay.payload)
          ? overlay.payload : {},
      })),
    });
    if (availability.available) await send();
  }, { timeout: 30_000 });
}

export async function setActiveRepresentativeForChat(params: {
  telegramChatId: number | string;
  telegramUserId: number;
  representativeSlug: string;
}): Promise<string> {
  const telegramRuntime = requireTelegramRuntimeContext();
  const representative = await prisma.representative.findUnique({
    where: { slug: params.representativeSlug },
    select: {
      id: true,
      slug: true,
      channelBindings: {
        where: {
          kind: RepresentativeChannelKind.TELEGRAM,
          connectionId: telegramRuntime.botId,
          desiredState: ChannelDesiredState.ACTIVE,
          ...(telegramRuntime.internalConnectionId.startsWith("legacy:")
            ? {
                OR: [
                  { telegramBotConnectionId: null },
                  {
                    telegramBotConnectionId:
                      telegramRuntime.internalConnectionId,
                  },
                ],
              }
            : {
                telegramBotConnectionId:
                  telegramRuntime.internalConnectionId,
              }),
        },
        select: { id: true },
        take: 1,
      },
    },
  });

  if (!representative || representative.channelBindings.length === 0) {
    throw new Error(`Representative "${params.representativeSlug}" not found.`);
  }

  const telegramBotConnectionId =
    telegramRuntime.internalConnectionId.startsWith("legacy:")
      ? null
      : telegramRuntime.internalConnectionId;
  await prisma.$transaction(async (tx) => {
    const existing = await tx.chatSession.findFirst({
      where: {
        telegramChatId: String(params.telegramChatId),
        telegramBotConnectionId,
      },
      select: { id: true },
    });
    if (existing) {
      await tx.chatSession.update({
        where: { id: existing.id },
        data: {
          telegramUserId: String(params.telegramUserId),
          representativeId: representative.id,
        },
      });
      return;
    }
    await tx.chatSession.create({
      data: {
        telegramChatId: String(params.telegramChatId),
        telegramUserId: String(params.telegramUserId),
        representativeId: representative.id,
        ...(telegramBotConnectionId ? { telegramBotConnectionId } : {}),
      },
    });
  });

  return representative.slug;
}

export async function setStructuredCollectorState(params: {
  context: ConversationContextRecord;
  collectorState: StructuredCollectorState;
}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${params.context.conversationId}))`;
    const conversation = await tx.conversation.findUnique({
      where: { id: params.context.conversationId },
      select: { state: true },
    });
    if (!conversation) throw new Error("Conversation not found.");
    if (conversation.state === "HUMAN_ACTIVE" || conversation.state === "NEEDS_HUMAN") {
      throw new ConversationAiDeliveryControlError();
    }
    await tx.conversation.update({
      where: { id: params.context.conversationId },
      data: {
        collectorState: params.collectorState,
        state: "COLLECTING",
      },
    });

    await tx.eventAudit.create({
      data: {
        representativeId: params.context.representativeId,
        contactId: params.context.contactId,
        conversationId: params.context.conversationId,
        type: EventType.INTAKE_STARTED,
        payload: {
          collectorKind: params.collectorState.kind,
          intent: params.collectorState.intent,
          stepIndex: params.collectorState.stepIndex,
        },
      },
    });
  });
}

export async function updateStructuredCollectorState(params: {
  context: ConversationContextRecord;
  collectorState: StructuredCollectorState;
}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${params.context.conversationId}))`;
    const conversation = await tx.conversation.findUnique({
      where: { id: params.context.conversationId },
      select: { state: true },
    });
    if (!conversation) throw new Error("Conversation not found.");
    if (conversation.state === "HUMAN_ACTIVE" || conversation.state === "NEEDS_HUMAN") {
      throw new ConversationAiDeliveryControlError();
    }
    await tx.conversation.update({
      where: { id: params.context.conversationId },
      data: {
        collectorState: params.collectorState,
        state: "COLLECTING",
      },
    });
  });
}

export async function recordInboundTurn(params: {
  context: ConversationContextRecord;
  plan: ConversationPlan;
  text: string;
  subagentId?: string;
}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.conversationTurn.create({
      data: {
        conversationId: params.context.conversationId,
        direction: "inbound",
        messageText: params.text,
        intent: params.plan.intent,
        summary: params.plan.reasons.join(" "),
      },
    });

    await tx.eventAudit.create({
      data: {
        representativeId: params.context.representativeId,
        contactId: params.context.contactId,
        conversationId: params.context.conversationId,
        type: EventType.MESSAGE_RECEIVED,
        payload: {
          intent: params.plan.intent,
          goal: params.plan.goal,
          disposition: params.plan.disposition,
          actions: params.plan.actions.map((action) => action.kind),
          subagentId: params.subagentId ?? null,
        },
      },
    });
  });
}

export async function recordComputeInboundTurn(params: {
  context: ConversationContextRecord;
  text: string;
  capability: string;
  subagentId?: string;
}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.conversationTurn.create({
      data: {
        conversationId: params.context.conversationId,
        direction: "inbound",
        messageText: params.text,
        intent: "compute",
        summary: `Compute request (${params.capability}).`,
      },
    });

    await tx.eventAudit.create({
      data: {
        representativeId: params.context.representativeId,
        contactId: params.context.contactId,
        conversationId: params.context.conversationId,
        type: EventType.MESSAGE_RECEIVED,
        payload: {
          intent: "compute",
          capability: params.capability,
          subagentId: params.subagentId ?? null,
        },
      },
    });
  });
}

export async function recordOutboundReply(params: {
  context: ConversationContextRecord;
  plan: ConversationPlan;
  messageText: string;
  subagentId?: string;
}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.conversationTurn.create({
      data: {
        conversationId: params.context.conversationId,
        direction: "outbound",
        messageText: params.messageText,
        intent: params.plan.intent,
        summary: params.plan.responseOutline.join(" "),
      },
    });

    await tx.eventAudit.create({
      data: {
        representativeId: params.context.representativeId,
        contactId: params.context.contactId,
        conversationId: params.context.conversationId,
        type: EventType.MESSAGE_ANSWERED,
        payload: {
          intent: params.plan.intent,
          goal: params.plan.goal,
          disposition: params.plan.disposition,
          actions: params.plan.actions.map((action) => action.kind),
          suggestedPlan: params.plan.suggestedPlan ?? null,
          subagentId: params.subagentId ?? null,
        },
      },
    });

    if (
      !params.context.usage.passUnlocked &&
      !params.context.usage.deepHelpUnlocked &&
      params.plan.disposition !== "payment_required"
    ) {
      await tx.conversation.update({
        where: { id: params.context.conversationId },
        data: {
          freeRepliesUsed: {
            increment: 1,
          },
        },
      });
    }
  });
}

export async function getRecentConversationTurns(params: {
  conversationId: string;
  limit?: number;
}): Promise<
  Array<{
    direction: "inbound" | "outbound";
    messageText: string;
    intent?: string | null;
    summary?: string | null;
  }>
> {
  const turns = await prisma.conversationTurn.findMany({
    where: {
      conversationId: params.conversationId,
    },
    orderBy: {
      createdAt: "desc",
    },
    take: params.limit ?? 6,
    select: {
      direction: true,
      messageText: true,
      intent: true,
      summary: true,
    },
  });

  return turns
    .reverse()
    .map((turn) => ({
      direction: turn.direction === "inbound" ? "inbound" : "outbound",
      messageText: turn.messageText,
      ...(turn.intent ? { intent: turn.intent } : {}),
      ...(turn.summary ? { summary: turn.summary } : {}),
    }));
}

export async function recordModelUsage(params: {
  context: ConversationContextRecord;
  provider: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  responseId?: string;
  costCents?: number;
  estimatedCostUsd?: number;
}): Promise<void> {
  const quantity =
    typeof params.totalTokens === "number"
      ? params.totalTokens
      : (params.inputTokens ?? 0) + (params.outputTokens ?? 0);
  const costCents = typeof params.costCents === "number" ? params.costCents : 0;

  await prisma.$transaction(async (tx) => {
    await tx.ledgerEntry.create({
      data: {
        representativeId: params.context.representativeId,
        contactId: params.context.contactId,
        conversationId: params.context.conversationId,
        kind: "MODEL_USAGE",
        quantity,
        unit: "token",
        costCents,
        notes: JSON.stringify({
          provider: params.provider,
          model: params.model,
          inputTokens: params.inputTokens ?? 0,
          outputTokens: params.outputTokens ?? 0,
          totalTokens: quantity,
          responseId: params.responseId ?? null,
          costCents,
          estimatedCostUsd: params.estimatedCostUsd ?? null,
        }),
      },
    });

    await tx.eventAudit.create({
      data: {
        representativeId: params.context.representativeId,
        contactId: params.context.contactId,
        conversationId: params.context.conversationId,
        type: EventType.BILLING_LEDGER_RECORDED,
        payload: {
          kind: "MODEL_USAGE",
          provider: params.provider,
          model: params.model,
          inputTokens: params.inputTokens ?? null,
          outputTokens: params.outputTokens ?? null,
          totalTokens: quantity,
          responseId: params.responseId ?? null,
          costCents,
          estimatedCostUsd: params.estimatedCostUsd ?? null,
        },
      },
    });
  });
}

export async function recordModelContextAssembly(params: {
  context: ConversationAuditScope;
  subagentId?: string;
  provider: string;
  model: string;
  estimatedInputTokens: number;
  segments: ModelContextSegmentTrace[];
  selectedKnowledgeTitles: string[];
}): Promise<void> {
  await prisma.eventAudit.create({
    data: {
      representativeId: params.context.representativeId,
      contactId: params.context.contactId,
      conversationId: params.context.conversationId,
      type: EventType.MODEL_CONTEXT_ASSEMBLED,
      payload: {
        provider: params.provider,
        model: params.model,
        subagentId: params.subagentId ?? null,
        estimatedInputTokens: params.estimatedInputTokens,
        segments: params.segments,
        selectedKnowledgeTitles: params.selectedKnowledgeTitles,
      },
    },
  });
}

export async function recordModelReplyCompleted(params: {
  context: ConversationAuditScope;
  subagentId?: string;
  provider: string;
  model: string;
  success: boolean;
  reason?: string;
  responseId?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  estimatedInputTokens?: number;
}): Promise<void> {
  await prisma.eventAudit.create({
    data: {
      representativeId: params.context.representativeId,
      contactId: params.context.contactId,
      conversationId: params.context.conversationId,
      type: EventType.MODEL_REPLY_COMPLETED,
      payload: {
        provider: params.provider,
        model: params.model,
        subagentId: params.subagentId ?? null,
        success: params.success,
        reason: params.reason ?? null,
        responseId: params.responseId ?? null,
        inputTokens: params.inputTokens ?? null,
        outputTokens: params.outputTokens ?? null,
        totalTokens: params.totalTokens ?? null,
        estimatedInputTokens: params.estimatedInputTokens ?? null,
      },
    },
  });
}

export async function recordComputeReply(params: {
  context: ConversationContextRecord;
  messageText: string;
  capability: string;
  outcome: string;
  subagentId?: string;
}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.conversationTurn.create({
      data: {
        conversationId: params.context.conversationId,
        direction: "outbound",
        messageText: params.messageText,
        intent: "compute",
        summary: `Compute ${params.outcome} (${params.capability}).`,
      },
    });

    await tx.eventAudit.create({
      data: {
        representativeId: params.context.representativeId,
        contactId: params.context.contactId,
        conversationId: params.context.conversationId,
        type: EventType.MESSAGE_ANSWERED,
        payload: {
          intent: "compute",
          capability: params.capability,
          outcome: params.outcome,
          subagentId: params.subagentId ?? null,
        },
      },
    });
  });
}

export async function maybeCreateHandoffRequest(params: {
  context: ConversationContextRecord;
  plan: ConversationPlan;
  text: string;
  prepared?: {
    priority: number;
    summary: string;
    ownerAction: string;
  };
}): Promise<{
  id: string;
  status: HandoffStatus;
} | null> {
  if (params.plan.disposition !== "handoff") {
    return null;
  }

  return prisma.$transaction(async (tx) => {
    const result = await createOrReuseHandoffRequestInTransaction({
      representativeId: params.context.representativeId,
      contactId: params.context.contactId,
      conversationId: params.context.conversationId,
      reason: params.plan.intent,
      summary: params.prepared?.summary ?? summarizeText(params.text),
      recommendedPriority:
        params.prepared?.priority ?? calculatePriority(params.plan),
      recommendedOwnerAction:
        params.prepared?.ownerAction ?? buildOwnerAction(params.plan),
    }, tx);
    if (!result.request) return null;
    if (result.outcome === "reused") {
      return {
        id: result.request.id,
        status: result.request.status,
      };
    }

    const intake = await tx.intakeSubmission.create({
      data: {
        representativeId: params.context.representativeId,
        contactId: params.context.contactId,
        conversationId: params.context.conversationId,
        requestType: params.plan.intent,
        payload: {
          text: params.text,
          audienceRole: params.plan.audienceRole,
          suggestedPlan: params.plan.suggestedPlan ?? null,
          reasons: params.plan.reasons,
        },
        priorityScore: params.prepared?.priority ?? calculatePriority(params.plan),
        recommendedNextStep: "owner_review",
      },
    });
    const handoff = await tx.handoffRequest.update({
      where: { id: result.request.id },
      data: { intakeSubmissionId: intake.id },
    });

    await tx.contact.update({
      where: { id: params.context.contactId },
      data: {
        stage: ContactStage.WAITING_ON_OWNER,
      },
    });

    await tx.eventAudit.create({
      data: {
        representativeId: params.context.representativeId,
        contactId: params.context.contactId,
        conversationId: params.context.conversationId,
        type: EventType.HANDOFF_REQUESTED,
        payload: {
          handoffId: handoff.id,
          priority: handoff.recommendedPriority,
          intent: params.plan.intent,
        },
      },
    });

    await enqueueHandoffFollowUpWorkflowTx(tx, {
      representativeId: params.context.representativeId,
      representativeSlug: params.context.representativeSlug,
      contactId: params.context.contactId,
      conversationId: params.context.conversationId,
      handoffId: handoff.id,
    });

    return {
      id: handoff.id,
      status: handoff.status,
    };
  });
}

export function buildHandoffPreparation(params: {
  plan: ConversationPlan;
  text: string;
}): {
  priority: number;
  summary: string;
  ownerAction: string;
} {
  return {
    priority: calculatePriority(params.plan),
    summary: summarizeText(params.text),
    ownerAction: buildOwnerAction(params.plan),
  };
}

export async function recordHandoffPrepared(params: {
  context: ConversationAuditScope;
  subagentId?: string;
  intent: string;
  disposition: string;
  summary: string;
  ownerAction: string;
  priority: number;
}): Promise<void> {
  await prisma.eventAudit.create({
    data: {
      representativeId: params.context.representativeId,
      contactId: params.context.contactId,
      conversationId: params.context.conversationId,
      type: EventType.HANDOFF_PREPARED,
      payload: {
        subagentId: params.subagentId ?? null,
        intent: params.intent,
        disposition: params.disposition,
        summary: params.summary,
        ownerAction: params.ownerAction,
        priority: params.priority,
      },
    },
  });
}

export async function clearStructuredCollectorState(context: ConversationContextRecord): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${context.conversationId}))`;
    const conversation = await tx.conversation.findUnique({
      where: { id: context.conversationId },
      select: { state: true },
    });
    if (!conversation) throw new Error("Conversation not found.");
    await tx.conversation.update({
      where: { id: context.conversationId },
      data: {
        collectorState: Prisma.JsonNull,
        ...(
          conversation.state === "HUMAN_ACTIVE" || conversation.state === "NEEDS_HUMAN"
            ? {}
            : { state: "ACTIVE" }
        ),
      },
    });
  });
}

export async function setActiveComputeSession(params: {
  conversationId: string;
  sessionId: string;
}): Promise<void> {
  await prisma.conversation.update({
    where: { id: params.conversationId },
    data: {
      activeComputeSessionId: params.sessionId,
      lastComputeAt: new Date(),
    },
  });
}

export async function submitStructuredCollector(params: {
  context: ConversationContextRecord;
  collectorState: StructuredCollectorState;
}): Promise<{
  serviceRequestId: string | null;
  summary: string;
  recommendedOwnerAction: string;
  priority: number;
}> {
  const summary = buildStructuredCollectorHandoffSummary(params.collectorState);
  const recommendedOwnerAction = buildStructuredCollectorOwnerAction(params.collectorState);
  const priority = calculateStructuredCollectorPriority(
    params.collectorState,
    params.context.contactIsPaid,
  );

  const completed = await completeConversationIntake({
    representativeId: params.context.representativeId,
    contactId: params.context.contactId,
    conversationId: params.context.conversationId,
    inputMessageId: `telegram-intake:${params.context.conversationId}:${params.collectorState.startedAt}`,
    intent: params.collectorState.intent,
    collectorKind: params.collectorState.kind,
    sourceChannel: params.collectorState.sourceChannel,
    summary: summary || "Structured intake completed.",
    objective: summary || "Structured intake completed.",
    desiredOutcome: recommendedOwnerAction,
    priority,
    recommendedNextStep: "owner_service_request_review",
    payload: {
      collectorKind: params.collectorState.kind,
      sourceChannel: params.collectorState.sourceChannel,
      suggestedPlan: params.collectorState.suggestedPlan ?? null,
      startedAt: params.collectorState.startedAt,
      completedAt: new Date().toISOString(),
      answers: params.collectorState.answers,
      summary: formatStructuredCollectorSummary(params.collectorState),
    },
  });

  return {
    serviceRequestId: completed.serviceRequestId,
    summary: summary || "Structured intake completed.",
    recommendedOwnerAction,
    priority,
  };
}

async function enqueueHandoffFollowUpWorkflowTx(
  tx: TransactionClient,
  params: {
    representativeId: string;
    representativeSlug: string;
    contactId: string;
    conversationId: string;
    handoffId: string;
  },
) {
  const dedupeKey = handoffFollowUpDedupeKey(params.handoffId);
  const existing = await tx.workflowRun.findUnique({
    where: {
      dedupeKey,
    },
    select: {
      id: true,
    },
  });

  if (existing) {
    return existing.id;
  }

  const representative = await tx.representative.findUnique({
    where: {
      id: params.representativeId,
    },
    select: {
      handoffWindowHours: true,
    },
  });

  const handoffWindowHours = representative?.handoffWindowHours ?? 24;
  const scheduledAt = scheduleHandoffFollowUp(new Date(), handoffWindowHours);
  const dispatchTarget = resolveWorkflowDispatchTarget({
    config: workflowEngineConfig,
    kind: "handoff_follow_up",
    representativeKey: params.representativeSlug,
    subjectId: params.handoffId,
  });
  const isTemporal = shouldDispatchWorkflowViaTemporalOutbox(dispatchTarget);
  const workflow = await tx.workflowRun.create({
    data: {
      representativeId: params.representativeId,
      contactId: params.contactId,
      conversationId: params.conversationId,
      handoffRequestId: params.handoffId,
      kind: "HANDOFF_FOLLOW_UP",
      engine: isTemporal ? "TEMPORAL" : "LOCAL_RUNNER",
      status: "QUEUED",
      ...(isTemporal
        ? {
            enginePhase: "DISPATCH_PENDING",
            nextWakeAt: scheduledAt,
          }
        : {}),
      dedupeKey,
      queueName: dispatchTarget.queueName,
      externalWorkflowId: dispatchTarget.externalWorkflowId,
      scheduledAt,
      input: {
        handoffId: params.handoffId,
        handoffWindowHours,
      },
      ...(isTemporal
        ? {
            commandOutbox: {
              create: {
                commandType: "START",
                payload: {
                  source: "handoff_follow_up_enqueue",
                  scheduledAt: scheduledAt.toISOString(),
                },
              },
            },
          }
        : {}),
    },
  });

  await tx.eventAudit.create({
    data: {
      representativeId: params.representativeId,
      contactId: params.contactId,
      conversationId: params.conversationId,
      type: EventType.WORKFLOW_ENQUEUED,
      payload: {
        workflowRunId: workflow.id,
        workflowKind: "handoff_follow_up",
        representativeSlug: params.representativeSlug,
        handoffId: params.handoffId,
        configuredEngine: dispatchTarget.configuredEngine,
        effectiveEngine: dispatchTarget.effectiveEngine,
        queueName: dispatchTarget.queueName,
        externalWorkflowId: dispatchTarget.externalWorkflowId,
        temporalReady: dispatchTarget.temporalReady,
        fallbackReason: dispatchTarget.fallbackReason,
        scheduledAt: scheduledAt.toISOString(),
      },
    },
  });

  return workflow.id;
}

export async function validatePendingInvoice(
  payload: string,
  telegramUserId: number,
  payment: { currency: string; totalAmount: number },
): Promise<void> {
  assertTelegramStarsLivePaymentEnabled();
  const invoice = await prisma.invoice.findUnique({
    where: { payload },
    include: {
      contact: true,
    },
  });

  if (!invoice) {
    throw new Error("Unknown payment payload.");
  }

  if (invoice.status !== InvoiceStatus.PENDING) {
    throw new Error("This invoice is no longer payable.");
  }

  if (invoice.contact.telegramUserId !== String(telegramUserId)) {
    throw new Error("Invoice owner mismatch.");
  }
  if (payment.currency !== "XTR") {
    throw new Error("Telegram digital-service payments must use XTR.");
  }
  if (payment.totalAmount !== invoice.starsAmount || payment.totalAmount <= 0) {
    throw new Error("Telegram payment amount does not match the invoice.");
  }
  if (!invoice.conversationId) {
    throw new Error("Telegram invoice is not attached to a conversation.");
  }
  if (invoice.planType !== PricingPlanType.SPONSOR) {
    const servicePaymentOrder = await prisma.servicePaymentOrder.findUnique({
      where: { id: `service-payment:${invoice.id}` },
      select: { providerAccountId: true },
    });
    if (
      !servicePaymentOrder
      || servicePaymentOrder.providerAccountId !== telegramBotConnectionId()
    ) {
      throw new Error(
        "Telegram invoice belongs to a different Bot connection.",
      );
    }
  }
  await assertConversationChannelDeliveryAvailable({
    conversationId: invoice.conversationId,
    channel: "telegram",
  });
}

export async function persistAndProcessTelegramSuccessfulPayment(
  params: SuccessfulPaymentInput,
): Promise<TelegramPaymentProcessingResult> {
  const normalized = normalizeSuccessfulPaymentInput(params);
  const connectionId = telegramBotConnectionId();
  const externalEventId = `${connectionId}:${normalized.telegramPaymentChargeId}`;
  const inbox = await prisma.channelEventInbox.upsert({
    where: {
      kind_connectionId_externalEventId: {
        kind: RepresentativeChannelKind.TELEGRAM,
        connectionId,
        externalEventId,
      },
    },
    create: {
      kind: RepresentativeChannelKind.TELEGRAM,
      transport: ChannelTransport.TELEGRAM,
      sourceProvider: ChannelSourceProvider.TELEGRAM,
      connectionId,
      originKey:
        `telegram:${connectionId}:successful-payment:${normalized.telegramPaymentChargeId}`,
      transactionId: normalized.invoicePayload,
      externalEventId,
      eventType: "telegram.successful_payment",
      payload: successfulPaymentInputToJson(normalized),
      status: "PENDING",
      attemptCount: 0,
    },
    update: {},
    select: {
      id: true,
      status: true,
      payload: true,
    },
  });
  const persisted = parseSuccessfulPaymentPayload(inbox.payload);
  assertMatchingSuccessfulPayment(normalized, persisted);
  await associateTelegramPaymentInboxConversation(
    inbox.id,
    persisted.invoicePayload,
  );
  return processTelegramSuccessfulPaymentInbox(inbox.id, persisted);
}

export async function retryPendingTelegramSuccessfulPayments(
  limit = 20,
): Promise<{ examined: number; confirmed: number; retrying: number }> {
  const connectionId = telegramBotConnectionId();
  const rows = await prisma.channelEventInbox.findMany({
    where: {
      kind: RepresentativeChannelKind.TELEGRAM,
      connectionId,
      eventType: "telegram.successful_payment",
      status: { in: ["PENDING", "FAILED", "PROCESSING", "DEAD_LETTER"] },
      availableAt: { lte: new Date() },
    },
    orderBy: { createdAt: "asc" },
    take: Math.max(1, Math.min(100, Math.trunc(limit))),
    select: {
      id: true,
      payload: true,
    },
  });
  let confirmed = 0;
  let retrying = 0;
  for (const row of rows) {
    let payment: SuccessfulPaymentInput;
    try {
      payment = parseSuccessfulPaymentPayload(row.payload);
    } catch (error) {
      retrying += 1;
      await markTelegramPaymentInboxRetryable(
        row.id,
        error,
        telegramPaymentMaximumBackoffMs,
        true,
      );
      continue;
    }
    await associateTelegramPaymentInboxConversation(
      row.id,
      payment.invoicePayload,
    );
    const result = await processTelegramSuccessfulPaymentInbox(
      row.id,
      payment,
    );
    if (result.status === "confirmed") confirmed += 1;
    else retrying += 1;
  }
  return { examined: rows.length, confirmed, retrying };
}

async function processTelegramSuccessfulPaymentInbox(
  inboxId: string,
  payment: SuccessfulPaymentInput,
): Promise<TelegramPaymentProcessingResult> {
  const now = new Date();
  const claim = await prisma.channelEventInbox.updateMany({
    where: {
      id: inboxId,
      OR: [
        {
          status: { in: ["PENDING", "FAILED", "DEAD_LETTER"] },
          availableAt: { lte: now },
        },
        {
          status: "PROCESSING",
          availableAt: { lte: now },
        },
      ],
    },
    data: {
      status: "PROCESSING",
      attemptCount: { increment: 1 },
      availableAt: new Date(now.getTime() + telegramPaymentProcessingLeaseMs),
      processedAt: null,
      lastError: null,
    },
  });
  if (claim.count === 0) {
    const current = await prisma.channelEventInbox.findUnique({
      where: { id: inboxId },
      select: { status: true },
    });
    if (current?.status === "PROCESSED") {
      return {
        status: "confirmed",
        confirmation: await confirmInvoicePayment(payment),
      };
    }
    return { status: "retrying" };
  }

  try {
    const confirmation = await confirmInvoicePayment(payment);
    await prisma.channelEventInbox.update({
      where: { id: inboxId },
      data: {
        status: "PROCESSED",
        processedAt: new Date(),
        availableAt: new Date(),
        lastError: null,
      },
    });
    return { status: "confirmed", confirmation };
  } catch (error) {
    const claimed = await prisma.channelEventInbox.findUnique({
      where: { id: inboxId },
      select: { attemptCount: true },
    });
    const attemptCount = claimed?.attemptCount ?? 1;
    await markTelegramPaymentInboxRetryable(
      inboxId,
      error,
      Math.min(
        telegramPaymentMaximumBackoffMs,
        2 ** Math.min(attemptCount, 10) * 1_000,
      ),
    );
    return { status: "retrying" };
  }
}

async function associateTelegramPaymentInboxConversation(
  inboxId: string,
  invoicePayload: string,
): Promise<void> {
  try {
    const invoice = await prisma.invoice.findUnique({
      where: { payload: invoicePayload },
      select: { conversationId: true },
    });
    if (!invoice?.conversationId) return;
    await prisma.channelEventInbox.updateMany({
      where: {
        id: inboxId,
        conversationId: null,
      },
      data: {
        conversationId: invoice.conversationId,
      },
    });
  } catch (error) {
    // The payment event is already durable. Association is observability
    // enrichment and must never turn a safely persisted charge back into an
    // unacknowledged long-polling update.
    console.error(
      "Unable to associate Telegram payment inbox with its conversation:",
      error,
    );
  }
}

async function markTelegramPaymentInboxRetryable(
  inboxId: string,
  error: unknown,
  retryAfterMs: number,
  incrementAttempt = false,
): Promise<void> {
  await prisma.channelEventInbox.update({
    where: { id: inboxId },
    data: {
      status: "FAILED",
      ...(incrementAttempt ? { attemptCount: { increment: 1 } } : {}),
      processedAt: null,
      availableAt: new Date(
        Date.now()
        + Math.max(1_000, Math.min(telegramPaymentMaximumBackoffMs, retryAfterMs)),
      ),
      lastError:
        error instanceof Error
          ? error.message.slice(0, 1_000)
          : "telegram_payment_fulfillment_failed",
    },
  });
}

export async function confirmInvoicePayment(
  params: SuccessfulPaymentInput,
): Promise<TelegramPaymentConfirmation> {
  return prisma.$transaction(async (tx) => {
    const invoice = await tx.invoice.findUnique({
      where: { payload: params.invoicePayload },
      include: {
        representative: {
          include: {
            owner: {
              include: {
                wallet: true,
              },
            },
          },
        },
        contact: true,
        conversation: true,
      },
    });

    if (!invoice) {
      throw new Error("Unknown payment payload.");
    }

    if (params.currency !== "XTR") {
      throw new Error("Telegram digital-service payments must use XTR.");
    }
    if (params.totalAmount !== invoice.starsAmount || params.totalAmount <= 0) {
      throw new Error("Telegram payment amount does not match the invoice.");
    }
    if (
      !invoice.contact.telegramUserId
      || invoice.contact.telegramUserId !== String(params.telegramUserId)
    ) {
      throw new Error("Invoice owner mismatch.");
    }
    if (!params.telegramPaymentChargeId.trim()) {
      throw new Error("Telegram payment charge id is required.");
    }

    const servicePaymentOrder =
      invoice.planType === PricingPlanType.SPONSOR
        ? null
        : await tx.servicePaymentOrder.findUnique({
            where: { id: `service-payment:${invoice.id}` },
            select: { providerAccountId: true },
          });
    if (
      invoice.planType !== PricingPlanType.SPONSOR
      && !servicePaymentOrder
    ) {
      throw new Error("Telegram service payment order is missing.");
    }
    if (
      servicePaymentOrder
      && servicePaymentOrder.providerAccountId
        !== telegramBotConnectionId()
    ) {
      throw new Error(
        "Telegram payment belongs to a different Bot connection.",
      );
    }

    if (invoice.status === InvoiceStatus.PAID || invoice.status === InvoiceStatus.FULFILLED) {
      if (invoice.telegramPaymentChargeId !== params.telegramPaymentChargeId) {
        throw new Error("Invoice was already paid by a different Telegram charge.");
      }
      return {
        planName: invoice.title,
        starsAmount: invoice.starsAmount,
        representativeSlug: invoice.representative.slug,
        representativeId: invoice.representativeId,
        contactId: invoice.contactId,
        ...(invoice.conversationId ? { conversationId: invoice.conversationId } : {}),
        planType: mapPricingPlanTypeFromDb(invoice.planType),
      };
    }
    if (invoice.status !== InvoiceStatus.PENDING) {
      throw new Error(`Invoice cannot be paid from status ${invoice.status}.`);
    }

    const duplicateCharge = await tx.invoice.findUnique({
      where: { telegramPaymentChargeId: params.telegramPaymentChargeId },
      select: { id: true },
    });
    if (duplicateCharge && duplicateCharge.id !== invoice.id) {
      throw new Error("Telegram payment charge was already used for another invoice.");
    }

    const paidAt = new Date();

    const claimed = await tx.invoice.updateMany({
      where: {
        id: invoice.id,
        status: InvoiceStatus.PENDING,
        telegramPaymentChargeId: null,
      },
      data: {
        status: invoice.planType === PricingPlanType.SPONSOR ? InvoiceStatus.FULFILLED : InvoiceStatus.PAID,
        paidAt,
        telegramPaymentChargeId: params.telegramPaymentChargeId,
        providerPaymentChargeId: params.providerPaymentChargeId ?? null,
      },
    });
    if (claimed.count !== 1) {
      throw new Error("Invoice payment was confirmed concurrently.");
    }

    if (invoice.representative.owner.wallet) {
      await tx.wallet.update({
        where: { ownerId: invoice.representative.owner.id },
        data: {
          starsBalance: {
            increment: params.totalAmount,
          },
        },
      });
    } else {
      await tx.wallet.create({
        data: {
          ownerId: invoice.representative.owner.id,
          starsBalance: params.totalAmount,
        },
      });
    }

    await tx.contact.update({
      where: { id: invoice.contactId },
      data: {
        isPaid: true,
        stage:
          invoice.planType === PricingPlanType.DEEP_HELP
            ? ContactStage.WAITING_ON_OWNER
            : ContactStage.QUALIFIED,
      },
    });

    if (invoice.conversationId) {
      await tx.$executeRaw`
        SELECT "id"
        FROM "Conversation"
        WHERE "id" = ${invoice.conversationId}
        FOR UPDATE
      `;
      const lockedConversation = await tx.conversation.findUnique({
        where: { id: invoice.conversationId },
        select: { id: true },
      });
      if (!lockedConversation) {
        throw new Error("Invoice conversation is no longer available.");
      }
      await tx.conversation.update({
        where: { id: invoice.conversationId },
        data: {
          ...(invoice.planType === PricingPlanType.PASS
            ? {
                passUnlockedAt: paidAt,
              }
            : {}),
          ...(invoice.planType === PricingPlanType.DEEP_HELP
            ? {
                deepHelpUnlockedAt: paidAt,
              }
            : {}),
        },
      });
    }

    if (invoice.planType !== PricingPlanType.SPONSOR) {
      if (!invoice.contact.audienceIdentityId) {
        throw new Error("Telegram payer does not have a canonical audience identity.");
      }
      await fulfillServicePaymentOrder(
        {
          paymentOrderId: `service-payment:${invoice.id}`,
          provider: PaymentProvider.TELEGRAM_STARS,
          providerAccountId: servicePaymentOrder!.providerAccountId,
          providerOrderId: invoice.payload,
          providerEventId: params.telegramPaymentChargeId,
          payerAudienceIdentityId: invoice.contact.audienceIdentityId,
          amountMinor: params.totalAmount,
          currency: params.currency,
          verifiedAt: paidAt,
          rawPayload: {
            invoicePayload: params.invoicePayload,
            telegramPaymentChargeId: params.telegramPaymentChargeId,
            providerPaymentChargeId: params.providerPaymentChargeId ?? null,
            telegramUserId: params.telegramUserId,
          },
        },
        tx as never,
      );
    }

    await tx.eventAudit.create({
      data: {
        representativeId: invoice.representativeId,
        contactId: invoice.contactId,
        conversationId: invoice.conversationId,
        type: EventType.PAYMENT_CONFIRMED,
        payload: {
          invoiceId: invoice.id,
          amount: params.totalAmount,
          status:
            invoice.planType === PricingPlanType.SPONSOR ? InvoiceStatus.FULFILLED : InvoiceStatus.PAID,
        },
      },
    });

    return {
      planName: invoice.title,
      starsAmount: invoice.starsAmount,
      representativeSlug: invoice.representative.slug,
      representativeId: invoice.representativeId,
      contactId: invoice.contactId,
      ...(invoice.conversationId ? { conversationId: invoice.conversationId } : {}),
      planType: mapPricingPlanTypeFromDb(invoice.planType),
    };
  });
}

function normalizeSuccessfulPaymentInput(
  input: SuccessfulPaymentInput,
): SuccessfulPaymentInput {
  const invoicePayload = input.invoicePayload.trim();
  const currency = input.currency.trim().toUpperCase();
  const telegramPaymentChargeId = input.telegramPaymentChargeId.trim();
  const providerPaymentChargeId = input.providerPaymentChargeId?.trim();
  if (!invoicePayload) throw new Error("Telegram payment invoice payload is required.");
  if (!telegramPaymentChargeId) {
    throw new Error("Telegram payment charge id is required.");
  }
  if (!Number.isSafeInteger(input.totalAmount) || input.totalAmount <= 0) {
    throw new Error("Telegram payment amount must be a positive integer.");
  }
  if (!Number.isSafeInteger(input.telegramUserId) || input.telegramUserId <= 0) {
    throw new Error("Telegram payer id must be a positive integer.");
  }
  return {
    invoicePayload,
    totalAmount: input.totalAmount,
    currency,
    telegramUserId: input.telegramUserId,
    telegramPaymentChargeId,
    ...(providerPaymentChargeId ? { providerPaymentChargeId } : {}),
  };
}

function successfulPaymentInputToJson(
  input: SuccessfulPaymentInput,
): Prisma.InputJsonObject {
  return {
    invoicePayload: input.invoicePayload,
    totalAmount: input.totalAmount,
    currency: input.currency,
    telegramUserId: input.telegramUserId,
    telegramPaymentChargeId: input.telegramPaymentChargeId,
    ...(input.providerPaymentChargeId
      ? { providerPaymentChargeId: input.providerPaymentChargeId }
      : {}),
  };
}

function parseSuccessfulPaymentPayload(payload: unknown): SuccessfulPaymentInput {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Persisted Telegram payment event is malformed.");
  }
  const value = payload as Record<string, unknown>;
  if (
    typeof value.invoicePayload !== "string"
    || typeof value.totalAmount !== "number"
    || typeof value.currency !== "string"
    || typeof value.telegramUserId !== "number"
    || typeof value.telegramPaymentChargeId !== "string"
    || (
      value.providerPaymentChargeId !== undefined
      && value.providerPaymentChargeId !== null
      && typeof value.providerPaymentChargeId !== "string"
    )
  ) {
    throw new Error("Persisted Telegram payment event is malformed.");
  }
  return normalizeSuccessfulPaymentInput({
    invoicePayload: value.invoicePayload,
    totalAmount: value.totalAmount,
    currency: value.currency,
    telegramUserId: value.telegramUserId,
    telegramPaymentChargeId: value.telegramPaymentChargeId,
    ...(typeof value.providerPaymentChargeId === "string"
      ? { providerPaymentChargeId: value.providerPaymentChargeId }
      : {}),
  });
}

function assertMatchingSuccessfulPayment(
  incoming: SuccessfulPaymentInput,
  persisted: SuccessfulPaymentInput,
) {
  if (
    incoming.invoicePayload !== persisted.invoicePayload
    || incoming.totalAmount !== persisted.totalAmount
    || incoming.currency !== persisted.currency
    || incoming.telegramUserId !== persisted.telegramUserId
    || incoming.telegramPaymentChargeId !== persisted.telegramPaymentChargeId
    || (incoming.providerPaymentChargeId ?? null)
      !== (persisted.providerPaymentChargeId ?? null)
  ) {
    throw new Error(
      "Telegram payment charge was replayed with conflicting payment data.",
    );
  }
}

function telegramBotConnectionId(): string {
  const runtimeContext = getTelegramRuntimeContext();
  if (runtimeContext) {
    return runtimeContext.botId;
  }
  const configuredId = process.env.TELEGRAM_BOT_ID?.trim();
  const tokenId = process.env.TELEGRAM_BOT_TOKEN?.trim().match(/^([1-9]\d*):/)?.[1];
  const connectionId = configuredId || tokenId;
  if (!connectionId || !/^[1-9]\d*$/.test(connectionId)) {
    throw new Error(
      "Telegram runtime requires TELEGRAM_BOT_ID or a token with a numeric bot id.",
    );
  }
  return connectionId;
}

function buildOwnerAction(plan: ConversationPlan): string {
  void plan;
  return "Review the request and decide whether the owner should step in or create a governed follow-up task.";
}

function mapComputeNetworkModeFromDb(value: ComputeNetworkMode) {
  return value.toLowerCase() as "no_network" | "allowlist" | "full";
}

function mapComputeFilesystemModeFromDb(value: ComputeFilesystemMode) {
  return value.toLowerCase() as "workspace_only" | "read_only_workspace" | "ephemeral_full";
}

function calculatePriority(plan: ConversationPlan): number {
  if (plan.intent === "refund") {
    return 95;
  }
  if (plan.suggestedPlan === "deep_help") {
    return 88;
  }
  if (plan.intent === "media") {
    return 68;
  }
  return 78;
}

function summarizeText(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > 180 ? `${normalized.slice(0, 177)}...` : normalized;
}

function mapPricingPlanTypeFromDb(value: PricingPlanType): PlanTier {
  switch (value) {
    case PricingPlanType.PASS:
      return "pass";
    case PricingPlanType.DEEP_HELP:
      return "deep_help";
    case PricingPlanType.SPONSOR:
      return "sponsor";
    case PricingPlanType.FREE:
    default:
      return "free";
  }
}
