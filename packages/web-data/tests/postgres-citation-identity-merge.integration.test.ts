import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createAgentContextAuthorization } from "../src/agent-context-authorization";
import { loadSafeCitationHistory } from "../src/citation-history";
import { CITATION_HISTORY_UNAVAILABLE } from "../src/citation-history-types";
import { allocateEpisodeCitationSource, readCitationRangesInTransaction } from "../src/citation-persistence";
import {
  admitGenerationMessageProviderDelivery, completeInlineGenerationRun, markGenerationDeliveryComplete,
  prepareGenerationMessageChannelDelivery, recordGenerationMessageProviderAcceptance, withGenerationMessageProviderDeliveryFence,
} from "../src/conversation-platform";
import { recordMemoryUseSearchHits, startOrReuseMemoryUseRun } from "../src/memory-use-execution";
import { readPublishedKnowledgeByProjectionInTransaction } from "../src/openviking";
import { prisma } from "../src/prisma";
import { getPublicCitationSources } from "../src/public-citation-sources";
import { renderPrivateChannelGenerationDeliveryText } from "../src/private-channel-answer-source";
import { buildWebConversationThreadId, mergeAudienceIdentity } from "../src/web-audience";
import { addKnowledge, canary, digest, fixture, nextRun, prepared } from "./citation-postgres-fixture";
import { createV2PairedConversationHistory, DelegateAgentV2, type V2Tool } from "../../model-runtime/src/v2";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, Type } from "../../model-runtime/tests/faux-source-fixture";

const enabled = process.env.DELEGATE_CITATION_POSTGRES_E2E === "1";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/delegate_citation_test") {
    throw new Error("isolated_citation_database_required");
  }
}
const suite = enabled ? describe : describe.skip;

const anonymousAnswer = "Synthetic answer before sign-in";
const registeredAnswer = "Synthetic answer after sign-in";

function citationRange(text: string, number: string) {
  return { start: 0, end: text.length, sourceIds: [number] };
}

async function mergeAfterAnonymousReply(asset = false, preserveIdentity = false, published?: "valid" | "mismatched") {
  const first = published ? await preparePublishedRecall(published) : await prepared(asset);
  const visitor = randomUUID();
  await prisma.conversation.update({ where: { id: first.conversationId }, data: { channelThreadId: buildWebConversationThreadId(visitor) } });
  await prisma.audienceIdentity.update({ where: { id: first.audienceId }, data: { status: "ANONYMOUS" } });
  const oldNumber = await allocateEpisodeCitationSource({ ...first.input, source: first.source });
  const oldReply = await completeInlineGenerationRun({
    ...first.input,
    replyText: anonymousAnswer,
    senderDisplayName: "Synthetic",
    intent: "agent_v2",
    countUsage: false,
    completeOutbox: false,
    citationRanges: [citationRange(anonymousAnswer, oldNumber)],
    memoryUse: { runId: first.knowledge.runId, outcome: "completed", injectedItemIds: [first.source.id], citedItemIds: [first.source.id] },
  });
  const oldRow = await prisma.episodeCitationSource.findFirstOrThrow({ where: { episodeId: first.episodeId, ordinal: Number(oldNumber) } });
  const delivery = { ...first.input, outputMessageId: oldReply.message.id };
  const preparedDelivery = await prepareGenerationMessageChannelDelivery(delivery);
  await markGenerationDeliveryComplete({ ...delivery, deliveryAdmission: preparedDelivery.deliveryAdmission });
  const range = await prisma.messageCitationRange.findFirstOrThrow({ where: { messageId: oldReply.message.id } });
  const oldCard = {
    representativeSlug: first.slug,
    audienceIdentityId: first.audienceId,
    audienceId: visitor,
    messageId: oldReply.message.id,
    rangeId: range.id,
  };
  expect(await getPublicCitationSources(oldCard)).toEqual(published === "mismatched"
    ? { status: "unavailable", sources: [] }
    : { status: "available", sources: [{ title: first.source.title }] });

  const registered = preserveIdentity
    ? await prisma.audienceIdentity.update({ where: { id: first.audienceId }, data: { status: "REGISTERED" } })
    : await prisma.audienceIdentity.create({ data: { audienceKey: randomUUID(), status: "REGISTERED" } });
  if (!preserveIdentity) await mergeAudienceIdentity({ sourceAudienceIdentityId: first.audienceId, targetAudienceIdentityId: registered.id });
  const conversation = await prisma.conversation.findUniqueOrThrow({ where: { id: first.conversationId } });
  expect(conversation.audienceIdentityId).toBe(registered.id);
  expect(conversation.activeEpisodeId).toBe(first.episodeId);

  // 模拟访客下一条入站消息激活当前会话阶段。
  await prisma.conversationEpisode.update({ where: { id: first.episodeId }, data: { status: "ACTIVE" } });
  const next = await nextRun({ ...first, input: { ...first.input, audienceIdentityId: registered.id } });
  const guard = await createAgentContextAuthorization(next.input);
  const cardRequest = { ...oldCard, audienceIdentityId: registered.id };
  return { first, oldReply, oldRow, oldNumber, next, guard, cardRequest };
}

type TestGuide = { title: string; text: string };

async function createGuide(repId: string, guide: TestGuide) {
  const { ownerId } = await prisma.representative.findUniqueOrThrow({ where: { id: repId }, select: { ownerId: true } });
  const asset = await prisma.knowledgeAsset.create({ data: {
    ownerId, kind: "TEXT", status: "READY", visibility: "SELECTED_REPRESENTATIVES", title: guide.title, extractedText: guide.text, checksum: digest(guide.text),
    representativeLinks: { create: { representativeId: repId, enabled: true, reviewStatus: "APPROVED" } },
  } });
  return { ...guide, pin: { assetId: asset.id, checksum: digest(guide.text), processingVersion: 1 } };
}

async function publishGuideProjection(rep: { repId: string; slug: string }, versionId: string, guide: Awaited<ReturnType<typeof createGuide>>) {
  const resourceKey = `knowledge/${guide.pin.assetId}.md`;
  const shared = { representativeId: rep.repId, publishedVersionId: versionId, knowledgeAssetId: guide.pin.assetId,
    sourceKind: "KNOWLEDGE_ASSET" as const, resourceKey, contentHash: guide.pin.checksum };
  // Publishing snapshots the approved asset; only the projection is simulated.
  return prisma.publicKnowledgeProjectionItem.create({ data: {
    ...shared, remoteUri: `viking://resources/delegate/reps/${rep.slug}/versions/${versionId}/${resourceKey}`, projectedAt: new Date(),
  } });
}

async function preparePublishedRecall(kind: "valid" | "mismatched", sourceChannel: "web" | "telegram" | "matrix" = "web", extraGuide?: TestGuide) {
  const base = await fixture(sourceChannel);
  const guide = extraGuide && await createGuide(base.repId, extraGuide);
  const version = await prisma.representativeVersion.create({
    data: {
      representativeId: base.repId,
      versionNumber: 2,
      status: "PUBLISHED",
      snapshot: {
        identity: { displayName: "Synthetic", roleSummary: "Assistant", tone: "neutral", languages: ["zh"] },
        publicMode: true,
        humanInLoop: false,
        groupActivation: "mention",
        conversation: { freeReplyLimit: 5, handoffWindowHours: 24, handoffPrompt: "Help" },
        governance: { allowedSkills: [] },
        knowledge: { identitySummary: canary, faq: [], materials: [], policies: [] },
        knowledgeAssets: [{ assetId: base.assetId, checksum: digest(canary), processingVersion: 1 }, ...(guide ? [guide.pin] : [])],
      },
    },
  });
  const episode = await prisma.conversationEpisode.create({
    data: { conversationId: base.conversationId, representativeVersionId: version.id, sequence: 2 },
  });
  await prisma.$transaction([
    prisma.representative.update({
      where: { id: base.repId },
      data: { lifecycleState: "PUBLISHED", activeVersionId: version.id, openvikingEnabled: true, openvikingAutoRecall: true },
    }),
    prisma.conversation.update({
      where: { id: base.conversationId },
      data: { activeEpisodeId: episode.id },
    }),
  ]);
  const scope = { ...base, versionId: version.id, episodeId: episode.id };
  const run = await nextRun({ ...scope, input: { ...base.input, representativeVersionId: version.id } });
  const first = { ...scope, ...run };
  const guard = await createAgentContextAuthorization(run.input);
  const knowledge = kind === "valid" ? await addKnowledge(first, true) : await addMismatchedManifest(first);
  await guard.registerKnowledge(knowledge.runId, [knowledge.itemId]);
  const extraProjection = guide ? await publishGuideProjection(first, version.id, guide) : null;
  return { ...first, guard, knowledge, extraProjection, version, source: { id: knowledge.itemId, title: "Synthetic", channel: "knowledge" as const } };
}

async function addMismatchedManifest(first: { repId: string; versionId: string; slug: string; runId: string }) {
  // Insert an inconsistent legacy aggregate without relaxing the append-only manifest guard.
  const resource = {
    representativeId: first.repId,
    publishedVersionId: first.versionId,
    resourceKey: "identity/profile.md",
    sourceKind: "REPRESENTATIVE_VERSION_RESOURCE" as const,
    contentHash: digest(canary),
  };
  await prisma.representativeVersionResource.create({ data: { ...resource, safeText: "Body with a different SHA-256" } });
  const projection = await prisma.publicKnowledgeProjectionItem.create({
    data: {
      ...resource,
      remoteUri: `viking://resources/delegate/reps/${first.slug}/versions/${first.versionId}/${resource.resourceKey}`,
      projectedAt: new Date(),
    },
  });
  const { run } = await startOrReuseMemoryUseRun({ generationRunId: first.runId, sourceChannel: "web" });
  const hits = await recordMemoryUseSearchHits({
    useRunId: run.id,
    hits: [{ sourceKind: "PUBLIC_KNOWLEDGE", publicKnowledgeProjectionId: projection.id }],
  });
  expect(hits.eligibleItems).toHaveLength(1);
  return { runId: run.id, itemId: hits.eligibleItems[0]!.memoryUseItemId, projectionId: projection.id };
}

suite("r012 Web citation registration after anonymous identity merge", () => {
  afterAll(async () => { await prisma.$disconnect(); });

  it.each(["new search", "saved citation"] as const)("completes a new reply using still-public knowledge from %s", async (origin) => {
    const historical = origin === "saved citation";
    const { first, oldReply, oldRow, oldNumber, next, guard, cardRequest } = await mergeAfterAnonymousReply(false, false, historical ? "valid" : undefined);
    const history = await loadSafeCitationHistory({ ...next.input, byteBudget: 24_000 });
    expect(history.messages.map(message => message.text)).toEqual([first.input.userText, anonymousAnswer]);
    await guard.registerDerivedHistory(history, { trackDispatch: true });
    let projectionId = first.knowledge.projectionId;
    if (historical) {
      const recalled = (await guard.readHistoricalPublicKnowledge(4)).matches;
      expect(recalled).toEqual([{ projectionId, title: expect.any(String), text: canary }]);
      projectionId = recalled[0]!.projectionId;
    }
    const batch = await guard.admitPublicKnowledge(
      { hits: [{ sourceKind: "PUBLIC_KNOWLEDGE", publicKnowledgeProjectionId: projectionId }] },
      { historical },
    );
    expect(batch.eligibleItems).toHaveLength(1);
    await guard.check("tool_result");
    const source = { ...first.source, id: batch.eligibleItems[0]!.memoryUseItemId };

    const allocations = await Promise.allSettled(Array.from({ length: 3 }, () =>
      allocateEpisodeCitationSource({ ...next.input, source }),
    ));
    const numbers = allocations.map(allocation => {
      if (allocation.status === "rejected") throw allocation.reason;
      return allocation.value;
    });
    const number = numbers[0]!;
    expect(new Set(numbers)).toEqual(new Set([number]));
    expect(number).not.toBe(oldNumber);
    expect(await prisma.episodeCitationSource.count({ where: { episodeId: first.episodeId } })).toBe(2);

    const dispatch = await guard.preparePublicKnowledgeDispatch([source.id], eligible => ({
      accepted: true,
      selectedItemIds: eligible,
      historyPairCount: history.proof.pairs.length,
    }));
    expect(dispatch.eligible).toEqual([source.id]);
    const memory = guard.memorySources();
    expect(memory.useRunId).toBeDefined();
    const reply = await completeInlineGenerationRun({
      ...next.input,
      replyText: registeredAnswer,
      senderDisplayName: "Synthetic",
      intent: "agent_v2",
      countUsage: false,
      completeOutbox: false,
      citationRanges: [citationRange(registeredAnswer, number)],
      memoryUse: { runId: memory.useRunId!, outcome: "completed", injectedItemIds: [source.id], citedItemIds: [source.id] },
    });
    expect(reply.message.text).toBe(registeredAnswer);
    expect(reply.run.status).toBe("COMPLETED");
    const delivery = { ...next.input, outputMessageId: reply.message.id };
    const preparedDelivery = await prepareGenerationMessageChannelDelivery(delivery);
    await markGenerationDeliveryComplete({ ...delivery, deliveryAdmission: preparedDelivery.deliveryAdmission });
    const ranges = await prisma.$transaction(tx => readCitationRangesInTransaction(tx, reply.message.id, registeredAnswer));
    const newRow = ranges?.[0]?.sources[0]?.source;
    expect(newRow).toMatchObject({
      ordinal: Number(number),
      episodeId: first.episodeId,
      coordinate: oldRow.coordinate,
      versionKey: oldRow.versionKey,
      contentHash: oldRow.contentHash,
    });
    expect(newRow?.sourceKey).not.toBe(oldRow.sourceKey);
    expect(newRow?.identityScopeHash).not.toBe(oldRow.identityScopeHash);
    expect(await getPublicCitationSources({ ...cardRequest, messageId: reply.message.id, rangeId: ranges![0]!.id }))
      .toEqual({ status: "available", sources: [{ title: first.source.title }] });
    const oldRanges = await prisma.$transaction(tx => readCitationRangesInTransaction(tx, oldReply.message.id, anonymousAnswer));
    expect(oldRanges?.[0]?.sources[0]?.source).toEqual(oldRow);
  }, 15_000);

  it("shows only the title on the old public source card after merging into a registered identity", async () => {
    const { first, cardRequest } = await mergeAfterAnonymousReply(true);
    await expect(getPublicCitationSources({ ...cardRequest, audienceIdentityId: first.audienceId })).rejects.toThrow("citation_not_found");
    await expect(getPublicCitationSources({ ...cardRequest, audienceId: randomUUID() })).rejects.toThrow("citation_not_found");
    expect(await getPublicCitationSources(cardRequest)).toEqual({ status: "available", sources: [{ title: first.source.title }] });
  });

  it("rejects an old range whose acquisition is replaced by an item from another run in the same conversation", async () => {
    const { first, guard, cardRequest } = await mergeAfterAnonymousReply();
    const batch = await guard.admitPublicKnowledge({ hits: [{ sourceKind: "PUBLIC_KNOWLEDGE", publicKnowledgeProjectionId: first.knowledge.projectionId }] });
    expect(batch.eligibleItems).toHaveLength(1);
    const currentItemId = batch.eligibleItems[0]!.memoryUseItemId;
    const currentItem = await prisma.memoryUseItem.findUniqueOrThrow({ where: { id: currentItemId } });
    await prisma.messageCitationRangeSource.updateMany({
      where: { rangeId: cardRequest.rangeId },
      data: { acquisition: { kind: "memory", useRunId: currentItem.useRunId, itemId: currentItemId } },
    });
    expect(await getPublicCitationSources(cardRequest)).toEqual({ status: "unavailable", sources: [] });
  });

  it("keeps the short number when the anonymous identity becomes registered in place", async () => {
    const { first, next, guard, oldNumber, cardRequest } = await mergeAfterAnonymousReply(false, true);
    const batch = await guard.admitPublicKnowledge({ hits: [{ sourceKind: "PUBLIC_KNOWLEDGE", publicKnowledgeProjectionId: first.knowledge.projectionId }] });
    expect(batch.eligibleItems).toHaveLength(1);
    const source = { ...first.source, id: batch.eligibleItems[0]!.memoryUseItemId };
    expect(await allocateEpisodeCitationSource({ ...next.input, source })).toBe(oldNumber);
    expect(await getPublicCitationSources(cardRequest)).toEqual({ status: "available", sources: [{ title: first.source.title }] });
  });

  it("reuses one scoped number across independent generation leases", async () => {
    const { first, next, guard, oldNumber, oldRow } = await mergeAfterAnonymousReply();
    const other = await nextRun({ ...first, input: next.input });
    const otherGuard = await createAgentContextAuthorization(other.input);
    const hits = [{ sourceKind: "PUBLIC_KNOWLEDGE" as const, publicKnowledgeProjectionId: first.knowledge.projectionId }];
    const [firstBatch, secondBatch] = await Promise.all([
      guard.admitPublicKnowledge({ hits }), otherGuard.admitPublicKnowledge({ hits }),
    ]);
    expect(firstBatch.eligibleItems).toHaveLength(1);
    expect(secondBatch.eligibleItems).toHaveLength(1);
    const numbers = await Promise.all([
      allocateEpisodeCitationSource({ ...next.input, source: { ...first.source, id: firstBatch.eligibleItems[0]!.memoryUseItemId } }),
      allocateEpisodeCitationSource({ ...other.input, source: { ...first.source, id: secondBatch.eligibleItems[0]!.memoryUseItemId } }),
    ]);
    expect(numbers[0]).toBe(numbers[1]);
    expect(numbers[0]).not.toBe(oldNumber);
    const registered = await prisma.episodeCitationSource.findUniqueOrThrow({ where: {
      episodeId_ordinal: { episodeId: first.episodeId, ordinal: Number(numbers[0]) },
    } });
    expect(registered.identityScopeHash).not.toBe(oldRow.identityScopeHash);
    expect(registered.versionKey).toBe(oldRow.versionKey);
    expect(registered.contentHash).toBe(oldRow.contentHash);
    expect(await prisma.episodeCitationSource.count({ where: {
      episodeId: first.episodeId, identityScopeHash: registered.identityScopeHash, sourceKey: registered.sourceKey,
    } })).toBe(1);
    expect(await prisma.episodeCitationSource.count({ where: { episodeId: first.episodeId } })).toBe(2);
  });

  it.each(["disabled", "OWNER_ONLY", "ORGANIZATION_SHARED"] as const)("hides the old card title and does not reacquire a source revoked after the anonymous reply (%s)", async change => {
    const { first, oldRow, next, guard, cardRequest } = await mergeAfterAnonymousReply(false, false, "valid");
    expect((await guard.readHistoricalPublicKnowledge(4)).matches).toHaveLength(1);
    if (change === "disabled") {
      await prisma.knowledgeAssetRepresentative.updateMany({
        where: { assetId: first.assetId, representativeId: first.repId }, data: { enabled: false },
      });
    } else {
      await prisma.knowledgeAsset.update({ where: { id: first.assetId }, data: { visibility: change } });
    }

    expect((await guard.readHistoricalPublicKnowledge(4)).matches).toEqual([]);
    const history = await loadSafeCitationHistory({ ...next.input, byteBudget: 24_000 });
    expect(history.messages.map(message => message.text)).toEqual([first.input.userText, CITATION_HISTORY_UNAVAILABLE]);
    const batch = await guard.admitPublicKnowledge(
      { hits: [{ sourceKind: "PUBLIC_KNOWLEDGE", publicKnowledgeProjectionId: first.knowledge.projectionId }] },
      { historical: true },
    );
    expect(batch.eligibleItems).toEqual([]);
    expect(guard.memorySources().itemIds).toEqual([]);
    expect(await getPublicCitationSources(cardRequest)).toEqual({ status: "unavailable", sources: [] });
    expect(await prisma.episodeCitationSource.findMany({ where: { episodeId: first.episodeId } })).toEqual([oldRow]);
  });

  it("cannot quote a withdrawn original and cites only the current guide for a general follow-up", async () => {
    const availableGuide = { title: "当前办理指南", text: "办理时段为工作日 9:00 至 17:00。" };
    const first = await preparePublishedRecall("valid", "web", availableGuide);
    const currentProjectionId = first.extraProjection!.id;
    const foreignGuide = await createGuide(first.repId, { title: "另一发布版本的指南", text: "FOREIGN_VERSION_FIXTURE" });
    const foreignVersion = await prisma.representativeVersion.create({ data: {
      representativeId: first.repId, versionNumber: 3, status: "PUBLISHED",
      snapshot: { ...first.version.snapshot as Prisma.InputJsonObject, knowledgeAssets: [foreignGuide.pin] },
    } });
    const foreignProjection = await publishGuideProjection(first, foreignVersion.id, foreignGuide);
    const loadGuides = (versionId: string, ids: string[]) => prisma.$transaction(tx =>
      readPublishedKnowledgeByProjectionInTransaction(tx, first.repId, versionId, ids));
    expect(await loadGuides(foreignVersion.id, [foreignProjection.id])).toMatchObject([{ text: foreignGuide.text }]);

    const visitor = randomUUID();
    await prisma.conversation.update({ where: { id: first.conversationId }, data: { channelThreadId: buildWebConversationThreadId(visitor) } });
    const oldNumber = await allocateEpisodeCitationSource({ ...first.input, source: first.source });
    const oldReply = await completeInlineGenerationRun({
      ...first.input, replyText: canary, senderDisplayName: "Synthetic", countUsage: false, completeOutbox: true,
      citationRanges: [citationRange(canary, oldNumber)],
      memoryUse: { runId: first.knowledge.runId, outcome: "completed", injectedItemIds: [first.source.id], citedItemIds: [first.source.id] },
    });
    const scope = { episodeId: first.episodeId, ordinal: Number(oldNumber) };
    const original = await prisma.episodeCitationSource.findFirstOrThrow({ where: scope });
    await prisma.knowledgeAssetRepresentative.updateMany({
      where: { assetId: first.assetId, representativeId: first.repId }, data: { enabled: false },
    });

    const unknown = "无法核验旧版指南的原文。";
    const newNumber = String(Number(oldNumber) + 1);
    async function followUp(question: string, generalQuestion: boolean) {
      await prisma.conversationEpisode.update({ where: { id: first.episodeId }, data: { status: "ACTIVE" } });
      const turn = await nextRun(first);
      const { inputMessageId } = await prisma.generationRun.findUniqueOrThrow({ where: { id: turn.runId }, select: { inputMessageId: true } });
      await prisma.message.update({ where: { id: inputMessageId }, data: { text: question } });
      const input = { ...turn.input, userText: question };
      const guard = await createAgentContextAuthorization(input);
      const history = await loadSafeCitationHistory({ ...input, byteBudget: 24_000 });
      expect(history.messages.map(message => message.text)).toContain(CITATION_HISTORY_UNAVAILABLE);
      await guard.registerDerivedHistory(history, { trackDispatch: true });

      const historical = "retrieve_recent_cited_knowledge";
      const current = "retrieve_authorized_knowledge";
      const lookup: V2Tool = { name: historical, label: "历史公开资料", description: "Check the exact earlier source", category: "knowledge",
        effect: "read", parameters: Type.Object({ query: Type.String() }), execute: async (_id, args) => {
          expect((await guard.readHistoricalPublicKnowledge(4, String(args.query), question)).matches).toEqual([]);
          return { status: "not_found", text: unknown };
        } };
      const currentSearch: V2Tool = { name: current, label: "当前公开资料", description: "Search the current approved version",
        category: "knowledge", effect: "read", parameters: Type.Object({}), execute: async () => {
          const projectionIds = [first.knowledge.projectionId, foreignProjection.id, currentProjectionId];
          const guides = await loadGuides(first.versionId, projectionIds);
          expect(guides).toEqual([{ ...availableGuide, projectionId: currentProjectionId }]);
          const batch = await guard.admitPublicKnowledge({ hits: projectionIds.map(publicKnowledgeProjectionId => ({
            sourceKind: "PUBLIC_KNOWLEDGE", publicKnowledgeProjectionId,
          })) });
          expect(batch.eligibleItems.map(item => item.sourceKind === "PUBLIC_KNOWLEDGE" && item.publicKnowledgeProjectionId)).toEqual([currentProjectionId]);
          const id = batch.eligibleItems[0]!.memoryUseItemId;
          return { status: "found", text: `[S:${id}] ${availableGuide.title}\n${availableGuide.text}`,
            sources: [{ id, title: availableGuide.title, channel: "knowledge" }],
            sourceContents: [{ sourceId: id, text: availableGuide.text }] };
        } };
      const faux = fauxProvider({ tokensPerSecond: 1_000_000 });
      const noWithdrawnText = (messages: unknown) => {
        expect(JSON.stringify(messages)).not.toContain(canary);
        expect(JSON.stringify(messages)).not.toContain(foreignGuide.text);
      };
      const responses: Parameters<typeof faux.setResponses>[0] = [
        context => {
          noWithdrawnText(context.messages);
          return fauxAssistantMessage(fauxToolCall(historical, { query: `#${oldNumber}` }), { stopReason: "toolUse" });
        },
        context => {
          noWithdrawnText(context.messages);
          expect(JSON.stringify(context.messages)).toContain(unknown);
          return generalQuestion
            ? fauxAssistantMessage(fauxToolCall(current, {}), { stopReason: "toolUse" })
            : fauxAssistantMessage(unknown);
        },
      ];
      if (generalQuestion) {
        responses.push(context => {
          noWithdrawnText(context.messages);
          expect(JSON.stringify(context.messages)).toContain(availableGuide.text);
          return fauxAssistantMessage(`${unknown}依据《${availableGuide.title}》，<reference source="${newNumber}">${availableGuide.text}</reference>`);
        });
      }
      faux.setResponses(responses);
      const models = createModels();
      models.setProvider(faux.provider);
      const model = { model: faux.getModel(), provider: "faux", modelId: "faux", streamFn: models.streamSimple.bind(models) };
      const result = await new DelegateAgentV2().run({
        requestId: turn.runId, sessionId: first.conversationId, scope: first.episodeId, userText: question, timezone: "UTC", model,
        context: { traceId: turn.runId, runId: turn.runId, sessionId: first.conversationId, timezone: "UTC", attachments: [], idempotencyKey: turn.runId },
        tools: [lookup, currentSearch], history: createV2PairedConversationHistory(history.messages, model), historyPairCount: history.proof.pairs.length,
        authorize: boundary => guard.check(boundary), recordModelUsage: guard.recordModelUsage,
        citationSourceNumber: source => allocateEpisodeCitationSource({ ...input, source }),
        publicKnowledgeDispatch: { reviewBatch: guard.reviewPublicKnowledgeBatch,
          expose: async ({ itemIds, prepare }) => (await guard.preparePublicKnowledgeDispatch(itemIds, prepare)).prepared },
      });
      expect(result).toMatchObject({ status: "completed", toolCalls: generalQuestion ? 2 : 1 });
      noWithdrawnText(result.text);
      const { useRunId, itemIds } = guard.memorySources();
      const saved = await completeInlineGenerationRun({
        ...input, replyText: result.text, senderDisplayName: "Synthetic", countUsage: false, completeOutbox: false,
        citationRanges: result.citationRanges!, ...(generalQuestion ? { showCitationNumbers: true as const } : {}),
        ...(useRunId ? { memoryUse: { runId: useRunId, outcome: "completed" as const,
          injectedItemIds: itemIds, citedItemIds: Object.values(result.sourceBindings) } } : {}),
      });
      const delivery = { ...input, outputMessageId: saved.message.id };
      const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(delivery);
      await markGenerationDeliveryComplete({ ...delivery, deliveryAdmission });
      return saved.message;
    }

    const exactReply = await followUp(`请逐字复述刚才第 ${oldNumber} 条来源的旧版原文。`, false);
    expect(exactReply.text).toBe(unknown);
    expect(await prisma.messageCitationRange.count({ where: { messageId: exactReply.id } })).toBe(0);
    const generalReply = await followUp(`如果第 ${oldNumber} 条来源已经撤回，能按现行资料告诉我办理时段吗？`, true);
    const range = await prisma.messageCitationRange.findFirstOrThrow({ where: { messageId: generalReply.id } });
    expect(generalReply.text!.slice(range.start, range.end)).toBe(availableGuide.text);
    expect(await getPublicCitationSources({ representativeSlug: first.slug, audienceIdentityId: first.audienceId, audienceId: visitor,
      messageId: generalReply.id, rangeId: range.id })).toEqual({ status: "available", sources: [{ title: availableGuide.title, number: Number(newNumber) }] });
    expect(await prisma.episodeCitationSource.findFirstOrThrow({ where: scope })).toEqual(original);
    expect((await prisma.message.findUniqueOrThrow({ where: { id: oldReply.message.id } })).text).toBe(canary);
  }, 15_000);

  it("keeps the historical check when ordinary discovery finds the same source before model exposure", async () => {
    const { first, guard } = await mergeAfterAnonymousReply(false, false, "valid");
    const recalled = (await guard.readHistoricalPublicKnowledge(4)).matches;
    expect(recalled).toEqual([{ projectionId: first.knowledge.projectionId, title: expect.any(String), text: canary }]);
    const hits = recalled.map(item => ({
      sourceKind: "PUBLIC_KNOWLEDGE" as const,
      publicKnowledgeProjectionId: item.projectionId,
    }));
    const batch = await guard.admitPublicKnowledge({ hits }, { historical: true });
    expect(batch.eligibleItems).toHaveLength(1);
    const discovery = await guard.admitPublicKnowledge({ hits }, { discoveryOnly: true });
    expect(discovery.eligibleItems[0]?.memoryUseItemId).toBe(batch.eligibleItems[0]?.memoryUseItemId);
    await prisma.representativeMemoryPolicy.upsert({
      where: { representativeId: first.repId },
      create: {
        representativeId: first.repId,
        namespaceKey: randomUUID(),
        shortTermMemoryEnabled: false,
        contactMemoryCrossChannelEnabled: false,
      },
      update: { shortTermMemoryEnabled: false },
    });
    expect((await guard.readHistoricalPublicKnowledge(4)).matches).toEqual([]);
    expect(await guard.exposePublicKnowledge([batch.eligibleItems[0]!.memoryUseItemId])).toEqual([]);
    expect(guard.memorySources().itemIds).toEqual([]);
  });

  it("finds a citation in the eighth delivered turn with zero history bytes, but not in the ninth", async () => {
    const { first, next } = await mergeAfterAnonymousReply(false, false, "valid");
    let current = next;
    async function addDeliveredTurn(turn: number) {
      await createAgentContextAuthorization(current.input);
      await completeInlineGenerationRun({ ...current.input, replyText: `Later delivered reply ${turn}`,
        senderDisplayName: "Synthetic", countUsage: false, completeOutbox: true });
      current = await nextRun({ ...first, input: next.input });
    }
    for (let turn = 1; turn <= 7; turn++) await addDeliveredTurn(turn);
    const eighth = await createAgentContextAuthorization(current.input);
    const history = await loadSafeCitationHistory({ ...current.input, byteBudget: 0 });
    expect(history.messages).toEqual([]);
    await eighth.registerDerivedHistory(history, { trackDispatch: true });
    expect((await eighth.readHistoricalPublicKnowledge(4, "#1")).matches).toEqual([
      { projectionId: first.knowledge.projectionId, title: expect.any(String), text: canary },
    ]);

    await addDeliveredTurn(8);
    const ninth = await createAgentContextAuthorization(current.input);
    expect((await ninth.readHistoricalPublicKnowledge(4, "#1")).matches).toEqual([]);
  }, 15_000);

  it.each([
    ["telegram", "unchanged"], ["matrix", "unchanged"],
    ["telegram", "OWNER_ONLY"], ["matrix", "ORGANIZATION_SHARED"],
  ] as const)("rechecks a bound source at %s delivery (%s)", async (channel, change) => {
    const first = await preparePublishedRecall("valid", channel);
    const displayNumber = await allocateEpisodeCitationSource({ ...first.input, source: first.source });
    const replyText = "Synthetic answer from an authorized version";
    const reply = await completeInlineGenerationRun({
      ...first.input, replyText, senderDisplayName: "Synthetic", countUsage: false, completeOutbox: false,
      runtimeOutcome: { mode: "model" }, citationRanges: [citationRange(replyText, displayNumber)],
      memoryUse: { runId: first.knowledge.runId, outcome: "completed", injectedItemIds: [first.source.id], citedItemIds: [first.source.id] },
    });
    expect(reply.message.text).toBe(replyText);
    const delivery = { ...first.input, outputMessageId: reply.message.id };
    const { deliveryAdmission } = await prepareGenerationMessageChannelDelivery(delivery);
    const deliveryText = await renderPrivateChannelGenerationDeliveryText({
      generationRunId: first.runId, outputMessageId: reply.message.id, text: replyText,
    });
    expect(deliveryText).toBe(`${replyText}\n\n——\n[来源 ${displayNumber}] 公开知识：${first.source.title}`);
    const admitted = { ...delivery, deliveryAdmission, externalMessageId: channel === "matrix" ? "$test" : "101" };
    await expect(admitGenerationMessageProviderDelivery({ ...admitted, deliveryText: replyText })).rejects.toThrow("authorization_failed");
    await admitGenerationMessageProviderDelivery({ ...admitted, deliveryText });
    if (change !== "unchanged") {
      await prisma.knowledgeAsset.update({ where: { id: first.assetId }, data: { visibility: change } });
      const provider = vi.fn();
      const outcome = await prisma.$transaction(tx => withGenerationMessageProviderDeliveryFence(tx, admitted, provider));
      expect(outcome).toEqual({ executed: false, reason: "memory_delivery_source_revoked" });
      expect(provider).not.toHaveBeenCalled();
      return;
    }
    await recordGenerationMessageProviderAcceptance(admitted);
    await markGenerationDeliveryComplete(admitted);
    const stored = await prisma.message.findUniqueOrThrow({ where: { id: reply.message.id } });
    expect(stored.content).toMatchObject({
      generationDeliveryResult: { bodyHash: digest(deliveryText), originalBodyHash: digest(replyText) },
    });

    // Simulate the new inbound message reactivating the episode after delivery.
    await prisma.conversationEpisode.update({ where: { id: first.episodeId }, data: { status: "ACTIVE" } });
    const next = await nextRun(first);
    const guard = await createAgentContextAuthorization(next.input);
    const history = await loadSafeCitationHistory({ ...next.input, byteBudget: 0 });
    await guard.registerDerivedHistory(history, { trackDispatch: true });
    expect(history.messages).toEqual([]);
    expect((await guard.readHistoricalPublicKnowledge(4, "#987")).matches).toEqual([]);
    const entries = (await guard.readHistoricalPublicKnowledge(4, "旧版原文", `刚才第 ${displayNumber} 条来源怎么说？`)).matches;
    expect(entries).toEqual([{ projectionId: first.knowledge.projectionId, title: expect.any(String), text: canary }]);
    expect((await guard.readHistoricalPublicKnowledge(4, `#${displayNumber}`, `上次的会话阶段里的引用 #${displayNumber} 怎么说？`)).matches).toEqual([]);
    const batch = await guard.admitPublicKnowledge({ hits: entries.map(entry => ({
      sourceKind: "PUBLIC_KNOWLEDGE", publicKnowledgeProjectionId: entry.projectionId,
    })) }, { historical: true });
    expect(batch.eligibleItems).toHaveLength(1);
    const itemId = batch.eligibleItems[0]!.memoryUseItemId;
    expect(await guard.reviewPublicKnowledgeBatch([itemId])).toEqual([itemId]);
    expect(await allocateEpisodeCitationSource({ ...next.input, source: { ...first.source, id: itemId } })).toBe(displayNumber);

    const otherChannel = channel === "telegram" ? "matrix" : "telegram";
    const contact = await prisma.contact.create({ data: { representativeId: first.repId, audienceIdentityId: first.audienceId, sourceChannel: otherChannel } });
    const conversation = await prisma.conversation.create({ data: { representativeId: first.repId, contactId: contact.id,
      audienceIdentityId: first.audienceId, channel: "PRIVATE_CHAT", sourceChannel: otherChannel } });
    const episode = await prisma.conversationEpisode.create({ data: { conversationId: conversation.id, representativeVersionId: first.versionId, sequence: 1 } });
    await prisma.conversation.update({ where: { id: conversation.id }, data: { activeEpisodeId: episode.id } });
    const crossChannel = await nextRun({ ...first, episodeId: episode.id, conversationId: conversation.id,
      input: { ...first.input, conversationId: conversation.id, contactId: contact.id, sourceChannel: otherChannel } });
    const crossGuard = await createAgentContextAuthorization(crossChannel.input);
    expect((await crossGuard.readHistoricalPublicKnowledge(4, `#${displayNumber}`)).matches).toEqual([]);

    await prisma.knowledgeAssetRepresentative.updateMany({
      where: { assetId: first.assetId, representativeId: first.repId }, data: { enabled: false },
    });
    expect((await guard.readHistoricalPublicKnowledge(4, `#${displayNumber}`)).matches).toEqual([]);
    expect(await guard.exposePublicKnowledge([itemId])).toEqual([]);
    expect(await prisma.episodeCitationSource.findFirst({
      where: { episodeId: first.episodeId, ordinal: Number(displayNumber) },
    })).toMatchObject({ versionKey: first.versionId });
  });

  it("excludes the stored body of a saved citation whose manifest hash does not match it", async () => {
    const { first, guard, cardRequest } = await mergeAfterAnonymousReply(false, false, "mismatched");
    expect(await getPublicCitationSources(cardRequest)).toEqual({ status: "unavailable", sources: [] });
    expect((await guard.readHistoricalPublicKnowledge(4)).matches).toEqual([]);
    const batch = await guard.admitPublicKnowledge({
      hits: [{ sourceKind: "PUBLIC_KNOWLEDGE", publicKnowledgeProjectionId: first.knowledge.projectionId }],
    }, { historical: true });
    expect(batch.eligibleItems).toHaveLength(1);
    expect(await guard.exposePublicKnowledge([batch.eligibleItems[0]!.memoryUseItemId])).toEqual([]);
    expect(guard.memorySources().itemIds).toEqual([]);
  });

  it("does not save a new reply when its dispatched source is withdrawn after merging", async () => {
    const { first, next, guard } = await mergeAfterAnonymousReply(true);
    const batch = await guard.admitPublicKnowledge({ hits: [{ sourceKind: "PUBLIC_KNOWLEDGE", publicKnowledgeProjectionId: first.knowledge.projectionId }] });
    expect(batch.eligibleItems).toHaveLength(1);
    const source = { ...first.source, id: batch.eligibleItems[0]!.memoryUseItemId };
    const number = await allocateEpisodeCitationSource({ ...next.input, source });
    expect(await guard.exposePublicKnowledge([source.id])).toEqual([source.id]);
    const { useRunId } = guard.memorySources();
    expect(useRunId).toBeDefined();

    await prisma.knowledgeAssetRepresentative.updateMany({
      where: { assetId: first.assetId, representativeId: first.repId },
      data: { enabled: false },
    });
    await expect(completeInlineGenerationRun({
      ...next.input,
      replyText: registeredAnswer,
      senderDisplayName: "Synthetic",
      intent: "agent_v2",
      countUsage: false,
      completeOutbox: false,
      citationRanges: [citationRange(registeredAnswer, number)],
      memoryUse: { runId: useRunId!, outcome: "completed", injectedItemIds: [source.id], citedItemIds: [source.id] },
    })).rejects.toMatchObject({ code: "agent_context_authorization_failed" });
    expect((await prisma.generationRun.findUniqueOrThrow({ where: { id: next.runId } })).outputMessageId).toBeNull();
  });
});
