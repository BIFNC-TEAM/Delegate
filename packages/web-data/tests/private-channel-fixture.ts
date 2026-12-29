import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../src/prisma";

export async function createPrivateChannelFixture(channel: "telegram" | "matrix", snapshot: Prisma.InputJsonObject = {}) {
  const id = randomUUID().replaceAll("-", "");
  const owner = await prisma.owner.create({ data: { displayName: "测试接待员" } });
  const rep = await prisma.representative.create({ data: {
    ownerId: owner.id, slug: "replay-test-" + id, displayName: "活动预约", roleSummary: "活动安排",
    tone: "clear", languages: ["zh"], freeScope: [], paywalledIntents: [], handoffPrompt: "人工服务", allowedSkills: [], actionGate: {},
    accessMode: "FREE", lifecycleState: "PUBLISHED",
  } });
  const version = await prisma.representativeVersion.create({ data: {
    representativeId: rep.id, versionNumber: 1, status: "PUBLISHED",
    snapshot,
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
  return { principal, senderId, externalConversationId, representativeMatrixUserId, binding, proofId: proof.id, operator: { ...principal, operatorId: owner.id, operatorName: owner.displayName } };
}
