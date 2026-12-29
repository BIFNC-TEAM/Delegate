import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import {
  acceptInboundConversationMessage, assignConversationOperator, returnConversationToAi,
} from "../src/conversation-platform";

const enabled = process.env.DELEGATE_POSTGRES_E2E === "1";
if (enabled) {
  const db = new URL(process.env.DATABASE_URL ?? "");
  if (db.hostname !== "127.0.0.1" || !db.pathname.endsWith("_test")) throw new Error("local isolated test database required");
}

(enabled ? describe : describe.skip)("private-channel replay while under operator control", () => {
  afterAll(async () => { await prisma.$disconnect(); });

  it("keeps Web replays in the original takeover, rejecting same-key changes to text, sender or attachment", async () => {
    const id = randomUUID();
    const owner = await prisma.owner.create({ data: { displayName: "测试接待员" } });
    const rep = await prisma.representative.create({ data: {
      ownerId: owner.id, slug: "web-replay-" + id, displayName: "活动预约", roleSummary: "活动安排",
      tone: "clear", languages: ["zh"], freeScope: [], paywalledIntents: [], handoffPrompt: "人工服务", allowedSkills: [], actionGate: {},
      accessMode: "FREE", lifecycleState: "PUBLISHED",
    } });
    const version = await prisma.representativeVersion.create({ data: {
      representativeId: rep.id, versionNumber: 1, status: "PUBLISHED", snapshot: {},
    } });
    await prisma.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id } });
    const audience = await prisma.audienceIdentity.create({ data: { audienceKey: id, status: "ANONYMOUS" } });
    const contact = await prisma.contact.create({ data: {
      representativeId: rep.id, sourceChannel: "WEB", audienceIdentityId: audience.id,
    } });
    const c = await prisma.conversation.create({ data: {
      representativeId: rep.id, contactId: contact.id, channel: "PRIVATE_CHAT", sourceChannel: "web", audienceIdentityId: audience.id,
    } });
    const episode = await prisma.conversationEpisode.create({ data: {
      conversationId: c.id, representativeVersionId: version.id, sequence: 1, status: "ACTIVE",
    } });
    await prisma.conversation.update({ where: { id: c.id }, data: { activeEpisodeId: episode.id } });
    const binding = await prisma.representativeChannelBinding.create({ data: {
      kind: "WEB", representativeId: rep.id, healthStatus: "HEALTHY",
    } });
    await prisma.conversationChannelBinding.create({ data: {
      conversationId: c.id, representativeBindingId: binding.id, kind: "WEB", externalConversationId: id,
    } });
    const operator = { representativeSlug: rep.slug, conversationId: c.id, operatorId: owner.id, operatorName: owner.displayName };
    await assignConversationOperator(operator);
    const file = { fileName: "booking.txt", sizeBytes: 3, mimeType: "text/plain", checksum: "a".repeat(64), objectKey: "qa-original-" + id };
    const message = { representativeSlug: rep.slug, conversationId: c.id, clientMessageId: id,
      senderId: id, channel: "web" as const, text: "请确认预约", attachments: [file] };
    const first = await acceptInboundConversationMessage(message);
    expect(first.heldForOperator).toBe(true);
    await returnConversationToAi(operator);
    const replay = await acceptInboundConversationMessage({ ...message, attachments: [{ ...file, objectKey: "qa-retry-" + id }] });
    expect(replay).toMatchObject({ run: null, replayed: true, message: { id: first.message.id } });
    for (const change of [{ text: "更改预约" }, { senderId: randomUUID() }, { attachments: [] },
      { attachments: [{ ...file, checksum: "b".repeat(64) }] }]) {
      await expect(acceptInboundConversationMessage({ ...message, ...change })).rejects.toMatchObject({ statusCode: 409 });
    }
    expect(await prisma.message.count({ where: { conversationId: c.id, senderType: "AUDIENCE" } })).toBe(1);
    expect(await prisma.generationRun.count({ where: { conversationId: c.id } })).toBe(0);
    expect(await prisma.messageAttachment.findFirst({ where: { messageId: first.message.id } })).toMatchObject({ objectKey: file.objectKey });
  }, 30000);

  it.each(["telegram", "matrix"] as const)("preserves identity, unread count and takeover when %s retries after handback", async channel => {
    const fixture = await createFixture(channel);
    await assignConversationOperator(fixture.operator);
    const message = { ...fixture.principal, channel, text: "请核对预约时间", queueGeneration: true, senderId: fixture.senderId,
      occurredAt: new Date(), senderDisplayName: "测试访客", clientMessageId: channel + ":" + randomUUID(), externalMessageId: randomUUID() };
    const first = await acceptInboundConversationMessage(message);
    expect(first.heldForOperator).toBe(true);
    expect(first.run).toBeNull();
    const state = () => prisma.conversation.findUniqueOrThrow({ where: { id: fixture.principal.conversationId },
      select: { unreadCount: true, state: true } });
    const before = await state();
    expect(before.state).toBe("HUMAN_ACTIVE");
    const retry = await acceptInboundConversationMessage(message);
    expect(retry.message.id).toBe(first.message.id);
    expect(await state()).toEqual(before);
    expect(retry.replayed).toBe(true);
    await returnConversationToAi(fixture.operator);
    const returned = await state();
    // No new model or outbound job may survive this check, even on a regression.
    const end = new Error("rollback synthetic inspection");
    await expect(prisma.$transaction(async tx => {
      const late = await acceptInboundConversationMessage(message, tx);
      expect(late).toMatchObject({ replayed: true, heldForOperator: true, run: null });
      expect(await tx.generationRun.count({ where: { conversationId: message.conversationId } })).toBe(0);
      const fresh = await acceptInboundConversationMessage({ ...message, clientMessageId: randomUUID(), externalMessageId: randomUUID() }, tx);
      expect(fresh.run).not.toBeNull();
      throw end;
    })).rejects.toBe(end);
    expect(await state()).toEqual(returned);
    await prisma.identityLinkConnectionProof.update({ where: { id: fixture.proofId }, data: { revokedAt: new Date() } });
    await expect(acceptInboundConversationMessage(message)).rejects.toThrow("identity_provenance_invalid");
    expect(await state()).toEqual(returned);
  }, 30000);
});

async function createFixture(channel: "telegram" | "matrix") {
  const id = randomUUID().replaceAll("-", "");
  const owner = await prisma.owner.create({ data: { displayName: "测试接待员" } });
  const rep = await prisma.representative.create({ data: {
    ownerId: owner.id, slug: "replay-test-" + id, displayName: "活动预约", roleSummary: "活动安排",
    tone: "clear", languages: ["zh"], freeScope: [], paywalledIntents: [], handoffPrompt: "人工服务", allowedSkills: [], actionGate: {},
    accessMode: "FREE", lifecycleState: "PUBLISHED",
  } });
  const version = await prisma.representativeVersion.create({ data: {
    representativeId: rep.id, versionNumber: 1, status: "PUBLISHED", snapshot: {},
  } });
  await prisma.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id } });
  const matrix = channel === "matrix";
  const kind = matrix ? "MATRIX" as const : "TELEGRAM" as const;
  const connectionId = matrix ? "matrix-" + id : "70" + Date.now();
  const senderId = matrix ? "@visitor_" + id + ":example.test" : "90" + Date.now();
  const issuer = matrix ? "example.test" : "delegate-managed-bot";
  const representativeMatrixUserId = "@rep_" + id + ":example.test";
  const externalConversationId = matrix ? "!room_" + id + ":example.test" : senderId;
  const telegram = matrix ? null : await prisma.telegramBotConnection.create({ data: {
    ownerId: owner.id, scope: "OWNER_MANAGED", botId: connectionId, username: "replay_" + id.slice(0, 12) + "_bot",
    displayName: "合成预约接待", status: "ACTIVE", healthStatus: "HEALTHY", credentialRevision: 1,
  } });
  const binding = await prisma.representativeChannelBinding.create({ data: {
    representativeId: rep.id, kind, transport: kind, sourceProvider: kind, connectionId, status: "CONNECTED",
    healthStatus: "HEALTHY", desiredState: "ACTIVE", endpointAssignmentRevision: 1, endpointLifecycleRevision: 1,
    ...(telegram ? { telegramBotConnectionId: telegram.id } : { externalUserId: representativeMatrixUserId }),
  } });
  if (matrix) await prisma.matrixVirtualUserBinding.create({ data: {
    matrixUserId: representativeMatrixUserId, representativeId: rep.id, kind: "REPRESENTATIVE", displayName: rep.displayName, enabled: true,
  } });
  const audience = await prisma.audienceIdentity.create({ data: { audienceKey: randomUUID(), status: "REGISTERED" } });
  const link = await prisma.identityLink.create({ data: {
    audienceIdentityId: audience.id, provider: kind, providerSubject: senderId, issuer, verifiedAt: new Date(), assuranceLevel: "PLATFORM_VERIFIED",
  } });
  const proof = await prisma.identityLinkConnectionProof.create({ data: {
    identityLinkId: link.id, issuer, connectionId, verifiedAt: new Date(), assuranceLevel: "PLATFORM_VERIFIED",
  } });
  const contact = await prisma.contact.create({ data: {
    representativeId: rep.id, sourceChannel: kind, audienceIdentityId: audience.id,
  } });
  const conversation = await prisma.conversation.create({ data: {
    representativeId: rep.id, contactId: contact.id, channel: "PRIVATE_CHAT", sourceChannel: channel,
    audienceIdentityId: audience.id, ...(telegram ? { telegramChatId: externalConversationId } : {}),
  } });
  const episode = await prisma.conversationEpisode.create({ data: {
    conversationId: conversation.id, representativeVersionId: version.id, sequence: 1, status: "ACTIVE",
  } });
  await prisma.conversation.update({ where: { id: conversation.id }, data: { activeEpisodeId: episode.id } });
  await prisma.conversationChannelBinding.create({ data: {
    conversationId: conversation.id, representativeBindingId: binding.id, representativeAssignmentRevision: 1,
    kind, transport: kind, sourceProvider: kind, interactionMode: "PRIVATE_CHAT", connectionId, externalConversationId,
    ...(matrix ? { metadata: { directMessageOnly: true, encrypted: false, securityState: "ACTIVE",
      audienceMatrixUserId: senderId, representativeMatrixUserId, representativeAssignmentRevision: 1 } } : {}),
  } });
  const principal = { representativeSlug: rep.slug, conversationId: conversation.id };
  return { principal, senderId, proofId: proof.id, operator: { ...principal, operatorId: owner.id, operatorName: owner.displayName } };
}
