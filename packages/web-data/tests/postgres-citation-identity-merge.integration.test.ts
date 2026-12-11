import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { createAgentContextAuthorization } from "../src/agent-context-authorization";
import { loadSafeCitationHistory } from "../src/citation-history";
import { CITATION_HISTORY_UNAVAILABLE } from "../src/citation-history-types";
import { allocateEpisodeCitationSource, readCitationRangesInTransaction } from "../src/citation-persistence";
import { completeInlineGenerationRun, markGenerationDeliveryComplete, prepareGenerationMessageChannelDelivery } from "../src/conversation-platform";
import { recordMemoryUseSearchHits, startOrReuseMemoryUseRun } from "../src/memory-use-execution";
import { prisma } from "../src/prisma";
import { getPublicCitationSources } from "../src/public-citation-sources";
import { buildWebConversationThreadId, mergeAudienceIdentity } from "../src/web-audience";
import { addKnowledge, canary, digest, fixture, nextRun, prepared } from "./citation-postgres-fixture";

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

async function preparePublishedRecall(kind: "valid" | "mismatched") {
  const base = await fixture();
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
        knowledgeAssets: [{ assetId: base.assetId, checksum: digest(canary), processingVersion: 1 }],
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
  return { ...first, guard, knowledge, source: { id: knowledge.itemId, title: "Synthetic", channel: "knowledge" as const } };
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
      const recalled = await guard.readHistoricalPublicKnowledge(4);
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
    const { first, next, guard, oldNumber } = await mergeAfterAnonymousReply();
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
    expect(await prisma.episodeCitationSource.count({ where: { episodeId: first.episodeId } })).toBe(2);
  });

  it("hides the old card title and does not reacquire a source revoked after the anonymous reply", async () => {
    const { first, oldRow, next, guard, cardRequest } = await mergeAfterAnonymousReply(false, false, "valid");
    expect(await guard.readHistoricalPublicKnowledge(4)).toHaveLength(1);
    await prisma.knowledgeAssetRepresentative.updateMany({
      where: { assetId: first.assetId, representativeId: first.repId },
      data: { enabled: false },
    });

    expect(await guard.readHistoricalPublicKnowledge(4)).toEqual([]);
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

  it("excludes a saved citation from model exposure when short-term memory is disabled after selection", async () => {
    const { first, guard } = await mergeAfterAnonymousReply(false, false, "valid");
    const recalled = await guard.readHistoricalPublicKnowledge(4);
    expect(recalled).toEqual([{ projectionId: first.knowledge.projectionId, title: expect.any(String), text: canary }]);
    const hits = recalled.map(item => ({
      sourceKind: "PUBLIC_KNOWLEDGE" as const,
      publicKnowledgeProjectionId: item.projectionId,
    }));
    const batch = await guard.admitPublicKnowledge({ hits }, { historical: true });
    expect(batch.eligibleItems).toHaveLength(1);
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
    expect(await guard.readHistoricalPublicKnowledge(4)).toEqual([]);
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
    expect(await eighth.readHistoricalPublicKnowledge(4)).toEqual([
      { projectionId: first.knowledge.projectionId, title: expect.any(String), text: canary },
    ]);

    await addDeliveredTurn(8);
    const ninth = await createAgentContextAuthorization(current.input);
    expect(await ninth.readHistoricalPublicKnowledge(4)).toEqual([]);
  }, 15_000);

  it("excludes the stored body of a saved citation whose manifest hash does not match it", async () => {
    const { first, guard, cardRequest } = await mergeAfterAnonymousReply(false, false, "mismatched");
    expect(await getPublicCitationSources(cardRequest)).toEqual({ status: "unavailable", sources: [] });
    expect(await guard.readHistoricalPublicKnowledge(4)).toEqual([]);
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
