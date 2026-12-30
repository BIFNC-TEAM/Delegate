import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { afterAll, describe, expect, it, vi } from "vitest";
import { getRepresentativeRuntimeSetupSnapshot } from "@delegate/web-data";
import { digest, fixture, nextRun } from "./citation-postgres-fixture";
import { acceptInboundConversationMessage } from "../src/conversation-platform";
import { prisma } from "../src/prisma";
import { loadSafeCitationHistory } from "../src/citation-history";
import { createAgentContextAuthorization, revalidateAgentContextDeliveryInTransaction } from "../src/agent-context-authorization";
import { readPublishedKnowledgeByProjectionInTransaction } from "../src/openviking";
import { resolveConversationWorkerConfig } from "../../../apps/conversation-worker/src/config";
import { startGenerationLeaseHeartbeat, type GenerationItem } from "../../../apps/conversation-worker/src/generation-lease";
import { processV2ConversationTurn } from "../../../apps/conversation-worker/src/processor-v2";

const enabled = process.env.DELEGATE_CITATION_POSTGRES_E2E === "1";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (!["127.0.0.1", "localhost"].includes(url.hostname) || url.pathname !== "/delegate_citation_test") {
    throw new Error("isolated_citation_database_required");
  }
}

const question = "定制商品还没发货，可以退款吗？";
const refund = "定制商品尚未发货时，可以退款。";
const condition = "适用条件：生产尚未开始。";
const refundMethod = "Unopened custom accessories are eligible for reimbursement to the original payment method.";
const remoteOnly = "R014-REMOTE-ONLY";
const workingCopyOnly = "R014-WORKING-COPY-ONLY";
const filler = "Warehouse navigation and archive instructions. 本段为索引。 ".repeat(105);

type ModelMessage = { role: string; content: unknown };
type Envelope = {
  status: string;
  text: string;
  sources: Array<{ id: string; title: string }>;
};
type Candidate = { candidateId: string; title: string; heading?: string };
type ToolCall = { name: string; args: Record<string, string> };

async function publishFixture(secondTitle: string) {
  const base = await fixture();
  const body = `[定制商品未发货退款](#refund)\n${filler}\n## 定制商品退款\n${refund}\n- ${condition}`;
  expect(body.indexOf(refund)).toBeGreaterThan(4_000);
  const rep = await prisma.representative.update({
    where: { id: base.repId },
    data: { lifecycleState: "PUBLISHED", publicMode: true, accessMode: "FREE", openvikingEnabled: true, openvikingAutoRecall: true, openvikingRecallLimit: 6, openvikingRecallScoreThreshold: 0.01 },
  });
  const binding = await prisma.representativeChannelBinding.create({ data: { representativeId: rep.id, kind: "WEB", status: "CONNECTED" } });
  await prisma.conversationChannelBinding.create({
    data: { conversationId: base.conversationId, representativeBindingId: binding.id, kind: "WEB", externalConversationId: `web:${base.conversationId}` },
  });
  const assets = await Promise.all([
    prisma.knowledgeAsset.update({
      where: { id: base.assetId }, data: { title: "定制商品退款规则", extractedText: body, checksum: digest(body) },
    }),
    prisma.knowledgeAsset.create({
      data: { ownerId: rep.ownerId, kind: "TEXT", status: "READY", visibility: "PUBLIC_MATERIAL", title: secondTitle, extractedText: `${filler}\n${refundMethod}`, checksum: digest(`${filler}\n${refundMethod}`),
        representativeLinks: { create: { representativeId: rep.id, enabled: true, reviewStatus: "APPROVED" } },
      },
    }),
  ]);
  const version = await prisma.representativeVersion.create({ data: {
    representativeId: rep.id, versionNumber: 2, status: "PUBLISHED", snapshot: {
      identity: { displayName: "Synthetic", roleSummary: "Assistant", tone: "neutral", languages: ["zh"] },
      publicMode: true, humanInLoop: false, groupActivation: "mention",
      conversation: { freeReplyLimit: 5, handoffWindowHours: 24, handoffPrompt: "Help" },
      governance: { allowedSkills: [] },
      knowledge: { identitySummary: "", faq: [], materials: [], policies: [] },
      knowledgeAssets: assets.map(asset => ({ assetId: asset.id, checksum: asset.checksum!, processingVersion: 1 })),
    },
  } });
  await prisma.$transaction([
    prisma.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id } }),
    prisma.conversationEpisode.update({ where: { id: base.episodeId }, data: { representativeVersionId: version.id } }),
    prisma.generationRun.update({ where: { id: base.runId }, data: { representativeVersionId: version.id } }),
    prisma.message.update({ where: { id: base.messageId }, data: { text: question } }),
  ]);
  const projections = await Promise.all(assets.map(asset => {
    const resourceKey = `knowledge/${asset.id}.md`;
    return prisma.publicKnowledgeProjectionItem.create({ data: {
      representativeId: rep.id, publishedVersionId: version.id, sourceKind: "KNOWLEDGE_ASSET",
      knowledgeAssetId: asset.id, resourceKey, contentHash: asset.checksum!,
      remoteUri: `viking://resources/delegate/reps/${rep.slug}/versions/${version.id}/${resourceKey}`, projectedAt: new Date(),
    } });
  }));
  // The Owner saves a working copy after publication. The pin still owns the evidence.
  await prisma.knowledgeAsset.update({
    where: { id: base.assetId }, data: { extractedText: workingCopyOnly, checksum: digest(workingCopyOnly) },
  });
  return { ...base, versionId: version.id, projections, input: { ...base.input, representativeVersionId: version.id } };
}

async function runWorker(publication: Awaited<ReturnType<typeof publishFixture>>, runId: string, messageId: string, outboxId: string, query: string) {
  const setup = await getRepresentativeRuntimeSetupSnapshot(publication.slug, publication.versionId);
  if (!setup) throw new Error("missing fixture setup");
  const item: GenerationItem = {
    runId, conversationId: publication.conversationId, inputMessageId: messageId, representativeSlug: publication.slug,
    representativeName: "Synthetic", representativeVersionId: publication.versionId, contactId: publication.contactId, audienceIdentityId: publication.audienceId,
    channel: "web", userText: query, accessMode: "FREE", inputAttachments: [], outboxId, leaseAttempt: 1,
    controlState: "AUTO", usage: { freeRepliesUsed: 0, passUnlocked: false, deepHelpUnlocked: false },
  };
  const leaseGuard = startGenerationLeaseHeartbeat(item);
  try {
    const result = await processV2ConversationTurn({ config: resolveConversationWorkerConfig({ NODE_ENV: "test" }), setup,
      item, leaseGuard, workLease: { outboxId, leaseAttempt: item.leaseAttempt } });
    const run = await prisma.generationRun.findUniqueOrThrow({ where: { id: runId }, include: { outputMessage: true, memoryUseRun: { include: { items: true } } } });
    return { result, run };
  } finally {
    leaseGuard.stop();
  }
}

const suite = describe.skipIf(!enabled);
suite("published passages through the Worker and model HTTP transport", () => {
  afterAll(() => prisma.$disconnect());

  it.each([
    "two_sources_and_old_number", "no_passage", "withdrawn_candidate", "withdrawn_use_other",
    "title_delivery", "title_replaced", "title_revoked_at_reply", "same_title", "overlap_title",
    "OWNER_ONLY", "ORGANIZATION_SHARED", "candidate_only",
  ] as const)("%s", async scenario => {
    const sameTitle = scenario === "same_title";
    const secondTitle = sameTitle ? "定制商品退款规则" : scenario === "overlap_title" ? "定制商品退款方式" : "Return payment method";
    const publication = await publishFixture(secondTitle);
    const useOther = scenario === "withdrawn_use_other" || scenario === "overlap_title";
    const titleOnly = scenario === "title_delivery" || scenario === "title_revoked_at_reply";
    const withdrawn = useOther || scenario === "withdrawn_candidate" || scenario === "OWNER_ONLY" || scenario === "ORGANIZATION_SHARED";
    const inputs: ModelMessage[][] = [];
    let searchCalls = 0;
    let historicalNumber: string | undefined;
    let responseIndex = 0;
    let offered: Candidate[] = [];
    const serverError: unknown[] = [];
    const server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const payload = JSON.parse(Buffer.concat(chunks).toString() || "{}");
        if (req.url === "/api/v1/search/search") {
          searchCalls++;
          const [main, secondary] = publication.projections;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ status: "ok", result: { memories: [], resources: [
            { uri: main!.remoteUri, context_type: "resource", score: 0.97, is_leaf: true, abstract: remoteOnly, content: remoteOnly },
            { uri: secondary!.remoteUri, context_type: "resource", score: 0.89, is_leaf: true, abstract: remoteOnly, content: remoteOnly },
            { uri: "viking://resources/delegate/reps/other/versions/draft/knowledge/private.md", context_type: "resource", score: 0.99, is_leaf: true },
          ] } }));
          return;
        }
        if (req.url !== "/v1/chat/completions") { res.statusCode = 404; res.end(); return; }
        const step = responseIndex++;
        const messages = payload.messages as ModelMessage[];
        inputs.push(messages);
        const envelopes: Envelope[] = messages.filter(message => message.role === "tool").map(message => JSON.parse(String(message.content)));
        let call: ToolCall | undefined;
        let content = "<partial>未取得支持这项结论的资料。</partial>";
        if (historicalNumber) {
          if (step === 0) call = { name: "retrieve_recent_cited_knowledge", args: { query: `#${historicalNumber}` } };
          else {
            const selected = envelopes.find(envelope => envelope.text.includes(condition))?.sources[0];
            if (selected) content = `<reference source="${selected.id}">原资料规定生产尚未开始方可退款。</reference>`;
          }
        } else if (step === 0) call = { name: "retrieve_authorized_knowledge", args: { query: "定制商品尚未发货时的退款规则和适用条件" } };
        else if (step === 1) {
          offered = JSON.parse(envelopes[0]!.text).candidates;
          if (scenario === "OWNER_ONLY" || scenario === "ORGANIZATION_SHARED") {
            await prisma.knowledgeAsset.update({ where: { id: publication.assetId }, data: { visibility: scenario } });
          } else if (useOther || scenario === "withdrawn_candidate" || scenario === "title_revoked_at_reply") {
            await prisma.knowledgeAssetRepresentative.updateMany({ where: { assetId: publication.assetId, representativeId: publication.repId }, data: { enabled: false } });
          }
          if (sameTitle) {
            call = { name: "read_authorized_knowledge", args: { candidateId: offered[1]!.candidateId, query: "unopened custom accessories reimbursement payment method" } };
          } else if (scenario === "title_replaced") content = `《${offered[0]!.title}》规定退款需 7 天。`;
          else if (titleOnly) content = `<partial>尚不能核实《${offered[0]!.title}》的条款。</partial>`;
          else if (scenario !== "candidate_only") {
            call = { name: "read_authorized_knowledge", args: { candidateId: offered[0]!.candidateId,
              query: scenario === "two_sources_and_old_number" ? "定制商品尚未发货退款时适用条件" : useOther ? `${offered[0]!.title} 的退款条件` : "insurance liability exclusions" } };
          }
        } else if (step === 2 && scenario === "no_passage") {
          call = { name: "read_authorized_knowledge", args: { candidateId: offered[0]!.candidateId, query: "国际保险理赔范围" } };
        } else if (step === 2 && (useOther || scenario === "two_sources_and_old_number")) {
          call = { name: "read_authorized_knowledge", args: { candidateId: offered[1]!.candidateId, query: "unopened custom accessories reimbursement payment method" } };
        } else if (useOther || sameTitle) {
          const remaining = envelopes.find(envelope => envelope.text.includes(refundMethod))?.sources[0];
          if (remaining) content = `<reference source="${remaining.id}">《${secondTitle}》说明未拆封的定制配件可按原支付方式退款。</reference>`;
        } else if (scenario === "two_sources_and_old_number") {
          const main = envelopes.find(envelope => envelope.text.includes(condition))?.sources[0];
          const secondary = envelopes.find(envelope => envelope.text.includes(refundMethod))?.sources[0];
          if (main && secondary) content = `<reference source="${main.id}">尚未发货且生产尚未开始时可以退款。</reference> <reference source="${secondary.id}">按原支付方式退款。</reference>`;
        }
        const delta = call
          ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${inputs.length}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
          : { role: "assistant", content };
        res.setHeader("content-type", "text/event-stream");
        res.end(`data: ${JSON.stringify({ id: `fixture-${inputs.length}`, choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
      } catch (error) {
        serverError.push(error);
        res.statusCode = 500;
        res.end();
      }
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.stubEnv("OPENVIKING_ENABLED", "true");
    vi.stubEnv("OPENVIKING_MODEL_CREDENTIALS_CONFIGURED", "true");
    vi.stubEnv("OPENVIKING_INTERNAL_BASE_URL", origin);
    vi.stubEnv("OPENVIKING_BASE_URL", origin);
    vi.stubEnv("DELEGATE_V2_MODEL_BASE_URL", `${origin}/v1`);
    vi.stubEnv("DELEGATE_V2_MODEL_ID", "synthetic-r014-model");
    vi.stubEnv("DELEGATE_V2_MODEL_API_KEY", "fixture-only");
    try {
      const run = () => runWorker(publication, publication.runId, publication.messageId, publication.outboxId, question);
      if (scenario === "title_revoked_at_reply") {
        await expect(run()).rejects.toThrow("agent_context_authorization_failed");
        expect(serverError).toEqual([]);
        expect(responseIndex).toBe(2);
        const stored = await prisma.generationRun.findUniqueOrThrow({ where: { id: publication.runId } });
        expect(stored.outputMessageId).toBeNull();
        return;
      }
      const first = await run();
      expect(serverError).toEqual([]);
      expect(searchCalls).toBe(1);
      const toolEnvelopes = (messages: ModelMessage[]) => messages.filter(message => message.role === "tool")
        .map(message => JSON.parse(String(message.content)) as Envelope);
      // A file name can be disclosed by discovery, never by the standing prompt.
      expect(JSON.stringify(inputs[0])).not.toContain("定制商品退款规则");
      expect(JSON.stringify(inputs[0])).not.toContain(secondTitle);
      for (const messages of inputs) {
        const system = JSON.stringify(messages.filter(message => message.role === "system"));
        for (const asset of publication.projections) expect(system).not.toContain(asset.knowledgeAssetId!);
        expect(system).not.toContain("定制商品退款规则");
        expect(system).not.toContain(secondTitle);
      }
      const discovery = toolEnvelopes(inputs[1]!)[0]!;
      expect(discovery.sources).toEqual([]);
      expect(JSON.parse(discovery.text).candidates).toEqual([
        { candidateId: expect.any(String), title: "定制商品退款规则", heading: "定制商品退款" },
        { candidateId: expect.any(String), title: secondTitle },
      ]);
      expect(JSON.stringify(inputs)).not.toContain(remoteOnly);
      expect(JSON.stringify(inputs)).not.toContain(workingCopyOnly);
      expect(discovery.text).not.toContain(refund);
      expect(discovery.text).not.toContain("viking://");
      const finalTools = toolEnvelopes(inputs.at(-1)!);
      const injected = first.run.memoryUseRun?.items.filter(item => item.injectedAt);
      const canDeliver = () => prisma.$transaction(tx => revalidateAgentContextDeliveryInTransaction(tx, {
        runId: publication.runId, conversationId: publication.conversationId, outputMessageId: first.run.outputMessage!.id,
      }));
      if (sameTitle) {
        expect(first.result.status).toBe("completed");
        expect(first.run.outputMessage?.text).toContain(secondTitle);
        expect(injected?.map(item => item.publicKnowledgeProjectionId)).toEqual([publication.projections[1]!.id]);
        for (const index of [0, 1]) {
          await prisma.knowledgeAssetRepresentative.updateMany({
            where: { assetId: publication.projections[index]!.knowledgeAssetId!, representativeId: publication.repId }, data: { enabled: false },
          });
          expect(await canDeliver()).toBe(index === 0);
        }
        return;
      }
      if (scenario === "title_replaced" || scenario === "title_delivery") {
        const replaced = scenario === "title_replaced";
        const expected = replaced ? "暂时无法核实这项具体服务政策" : "定制商品退款规则";
        expect(first.run.outputMessage?.text).toContain(expected);
        expect(injected).toHaveLength(0);
        expect(await prisma.episodeCitationSource.count({ where: { episodeId: publication.episodeId } })).toBe(0);
        expect(await canDeliver()).toBe(true);
        await prisma.conversationEpisode.update({ where: { id: publication.episodeId }, data: { status: "ACTIVE" } });
        await wait(2);
        const queued = await nextRun(publication);
        await createAgentContextAuthorization(queued.input);
        const previous = async () => (await loadSafeCitationHistory({ ...queued.input, byteBudget: 20_000 })).messages.at(-1)?.text;
        // The original answer stays intact. Subsequent model calls must
        // retrieve a file name again instead of inheriting a detached label.
        expect(await previous()).toContain(replaced ? expected : "尚不能核实");
        expect(await previous()).not.toContain("定制商品退款规则");
        for (const index of [1, 0]) {
          await prisma.knowledgeAssetRepresentative.updateMany({
            where: { assetId: publication.projections[index]!.knowledgeAssetId!, representativeId: publication.repId }, data: { enabled: false },
          });
          expect(await canDeliver()).toBe(replaced || index === 1);
          const projected = await previous();
          if (replaced) expect(projected).toContain(expected);
          else {
            expect(projected).not.toContain("定制商品退款规则");
            expect(projected).toContain("尚不能核实");
          }
        }
        return;
      }
      if (withdrawn) {
        expect(inputs.length).toBeGreaterThan(2);
        for (const messages of inputs.slice(2)) {
          expect(JSON.stringify(messages)).not.toContain("定制商品退款规则");
          expect(JSON.parse(toolEnvelopes(messages)[0]!.text).candidates).toEqual([offered[1]]);
          expect(JSON.stringify(messages)).not.toContain(condition);
        }
      }
      if (useOther) {
        expect(first.result.status).toBe("completed");
        expect(first.run.outputMessage?.text).toContain("按原支付方式退款");
        expect(first.run.outputMessage?.text).toContain(secondTitle);
        expect(first.run.outputMessage?.text).not.toContain("定制商品退款规则");
        expect(finalTools[1]?.text).toContain("candidate_unavailable");
        expect(finalTools[2]?.text).toContain(refundMethod);
        expect(injected?.map(item => item.publicKnowledgeProjectionId)).toEqual([publication.projections[1]!.id]);
        expect(injected?.[0]?.citedAt).toBeInstanceOf(Date);
        expect(await prisma.episodeCitationSource.count({ where: { episodeId: publication.episodeId } })).toBe(1);
        return;
      }
      if (scenario !== "two_sources_and_old_number") {
        expect(first.result.status).toBe("partial");
        expect(injected).toHaveLength(0);
        expect(await prisma.episodeCitationSource.count({ where: { episodeId: publication.episodeId } })).toBe(0);
        expect(finalTools.slice(1).map(envelope => envelope.text.split("：")[0])).toEqual(
          scenario === "no_passage" ? ["no_relevant_passage", "no_relevant_passage"]
            : withdrawn ? ["candidate_unavailable"] : []);
        expect(finalTools.every(envelope => envelope.sources.length === 0)).toBe(true);
        if (withdrawn) {
          expect(finalTools[0]?.text).not.toContain("定制商品退款");
          expect(finalTools[0]?.text).toContain("Return payment method");
        }
        return;
      }
      expect(first.result.status).toBe("completed");
      expect(first.run.outputMessage?.text).toContain("尚未发货且生产尚未开始时可以退款");
      expect(finalTools[1]?.text).toContain(`${refund}\n- ${condition}`);
      expect(finalTools[2]?.text).toContain(refundMethod);
      expect(injected?.map(item => item.publicKnowledgeProjectionId)).toEqual(expect.arrayContaining(publication.projections.map(projection => projection.id)));
      expect(injected?.filter(item => item.citedAt)).toHaveLength(2);

      const [oldPrefix] = await prisma.$transaction(tx => readPublishedKnowledgeByProjectionInTransaction(tx, publication.repId, publication.versionId, [publication.projections[0]!.id]));
      expect(oldPrefix?.text).toHaveLength(4_000);
      expect(oldPrefix?.text).not.toContain(condition);
      const firstPublication = await prisma.representativeVersion.findUniqueOrThrow({ where: { id: publication.versionId } });
      const newPublication = await prisma.representativeVersion.create({ data: {
        representativeId: publication.repId, versionNumber: 3, status: "PUBLISHED", snapshot: {
          ...(firstPublication.snapshot as object), knowledgeAssets: publication.projections.map(projection => ({
            assetId: projection.knowledgeAssetId, processingVersion: 1,
            checksum: projection.knowledgeAssetId === publication.assetId ? digest(workingCopyOnly) : projection.contentHash,
          })),
        },
      } });
      await prisma.representative.update({ where: { id: publication.repId }, data: { activeVersionId: newPublication.id } });
      historicalNumber = finalTools[1]!.sources[0]!.id;
      responseIndex = 0;
      inputs.length = 0;
      await prisma.conversationEpisode.update({ where: { id: publication.episodeId }, data: { status: "ACTIVE" } });
      await wait(2);
      const followup = await nextRun(publication);
      const historicalRun = await prisma.generationRun.findUniqueOrThrow({ where: { id: followup.runId } });
      const followupQuestion = `引用 #${historicalNumber} 里的定制商品退款适用条件是什么？`;
      await prisma.message.update({ where: { id: historicalRun.inputMessageId }, data: { text: followupQuestion } });
      const followupResult = await runWorker(publication, followup.runId, historicalRun.inputMessageId, followup.input.outboxId, followupQuestion);
      expect(serverError).toEqual([]);
      expect(followupResult.result.status).toBe("completed");
      expect(searchCalls).toBe(1);
      const read = toolEnvelopes(inputs.at(-1)!)[0]!;
      expect(read.text).toContain(`${refund}\n- ${condition}`);
      expect(read.sources).toEqual([expect.objectContaining({ id: historicalNumber, title: "定制商品退款规则" })]);
      expect(followupResult.run.outputMessage?.text).toContain("原资料规定生产尚未开始方可退款");

      const previousPhaseQuestion = `上一会话阶段的引用 #${historicalNumber} 里，定制商品退款的适用条件是什么？`;
      const accepted = await acceptInboundConversationMessage({ representativeSlug: publication.slug,
        conversationId: publication.conversationId, text: previousPhaseQuestion, clientMessageId: "r014-new-phase", channel: "web" });
      if (!accepted.run) throw new Error("expected the Web follow-up to be queued");
      const currentPhaseRun = accepted.run;
      expect(currentPhaseRun.episodeId).not.toBe(publication.episodeId);
      expect(currentPhaseRun.representativeVersionId).toBe(newPublication.id);
      const outbox = await prisma.outboxEvent.findFirstOrThrow({ where: {
        aggregateId: currentPhaseRun.id, eventType: "generation.requested", status: "PENDING",
      } });
      await prisma.$transaction([
        prisma.outboxEvent.update({ where: { id: outbox.id }, data: { status: "PROCESSING", attemptCount: 1, availableAt: new Date(Date.now() + 300_000) } }),
        prisma.generationRun.update({ where: { id: currentPhaseRun.id }, data: { status: "PROCESSING" } }),
      ]);
      responseIndex = 0;
      inputs.length = 0;
      const newPhaseResult = await runWorker({ ...publication, versionId: newPublication.id }, currentPhaseRun.id,
        currentPhaseRun.inputMessageId, outbox.id, previousPhaseQuestion);
      expect(serverError).toEqual([]);
      expect(newPhaseResult.result.status).toBe("partial");
      expect(toolEnvelopes(inputs.at(-1)!)[0]).toMatchObject({ status: "not_found", sources: [] });
      expect(JSON.stringify(inputs)).not.toContain(condition);
      expect(searchCalls).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 35_000);
});
