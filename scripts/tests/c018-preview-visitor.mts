import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { buildRepresentativeFaqUri, buildRepresentativeVersionResourceRootUri } from "@delegate/openviking";
import { startGenerationLeaseHeartbeat } from "../../apps/conversation-worker/src/generation-lease";
import { processV2ConversationTurn } from "../../apps/conversation-worker/src/processor-v2";
import {
  acceptInboundConversationMessage, claimNextGenerationWorkItem, pinGenerationAgentVariant,
} from "../../packages/web-data/src/conversation-platform";
import { processRepresentativeOpenVikingSyncJob } from "../../packages/web-data/src/openviking";
import { prisma } from "../../packages/web-data/src/prisma";
import { getRepresentativeRuntimeSetupSnapshot } from "../../packages/web-data/src/representative-setup";
import { resolveWebAudienceContact, resolveWebAudienceConversation } from "../../packages/web-data/src/web-audience";
import { workbenchRetrieval } from "../../packages/web-data/src/workbench-retrieval";

function assertIsolated() {
  const db = new URL(process.env.DATABASE_URL!);
  assert.equal(db.hostname, "127.0.0.1");
  assert.equal(db.pathname, "/delegate_post_test");
  assert.equal(db.port, process.env.C018_DISPOSABLE_PORT);
  const model = new URL(process.env.DELEGATE_V2_MODEL_BASE_URL!);
  assert.equal(model.hostname, "127.0.0.1");
  assert.ok(process.env.DELEGATE_V2_MODEL_API_KEY === "test" && process.env.DELEGATE_V2_MODEL_ID);
  const endpoint = process.env.OPENVIKING_INTERNAL_BASE_URL ?? process.env.OPENVIKING_BASE_URL;
  assert.equal(new URL(endpoint!).hostname, "127.0.0.1");
  assert.ok(!process.env.OPENVIKING_API_KEY && !process.env.OPENVIKING_ROOT_API_KEY);
}

// Exercise real owner consent, pinned manifests and projection checks. Only
// the external indexer's write receipt and URI ranking are simulated.
export async function preparePreviewKnowledge({ slug }: { slug: string }) {
  assertIsolated();
  const rep = await prisma.representative.findUniqueOrThrow({ where: { slug },
    select: { id: true, ownerId: true, activeVersion: { select: { id: true, versionNumber: true } } } });
  assert.ok(rep.activeVersion);
  const state = await workbenchRetrieval(slug, rep.ownerId, rep.activeVersion.versionNumber);
  assert.equal(state?.status, "queued");
  const job = await prisma.representativeContextSync.findFirstOrThrow({ where: {
    representativeId: rep.id, requestedVersionId: rep.activeVersion.id, trigger: "owner_published_version",
    requestedByOwnerId: rep.ownerId, status: "queued",
  } });
  const result = await processRepresentativeOpenVikingSyncJob({
    jobId: job.id, syncDocument: async ({ document }) => ({
      remoteUri: document.uri, contentHash: createHash("sha256").update(document.content).digest("hex"),
    }),
  });
  assert.equal(result.status, "succeeded");
  assert.ok((await workbenchRetrieval(slug, rep.ownerId))?.indexed);
}

async function withFaqSearch<T>(slug: string, versionId: string, turn: () => Promise<T>) {
  const root = buildRepresentativeVersionResourceRootUri(slug, versionId);
  const uri = buildRepresentativeFaqUri(slug, root);
  let hits = 0;
  const search = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/api/v1/search/search") return response.writeHead(404).end();
    let body = "";
    request.setEncoding("utf8");
    for await (const chunk of request) body += chunk;
    const match = JSON.parse(body).target_uri === root;
    if (match) hits++;
    // Never supply the FAQ body. The Worker must authorize and read it from PostgreSQL.
    const resources = match ? [{ uri, context_type: "resource", is_leaf: true, score: 1 }] : [];
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "ok", result: { resources } }));
  }).listen(0, "127.0.0.1");
  await once(search, "listening");
  const previous = process.env.OPENVIKING_INTERNAL_BASE_URL;
  try {
    process.env.OPENVIKING_INTERNAL_BASE_URL = "http://127.0.0.1:" + (search.address() as { port: number }).port;
    const result = await turn();
    assert.ok(hits > 0, "No request to the published version's knowledge root");
    return result;
  } finally {
    if (previous === undefined) delete process.env.OPENVIKING_INTERNAL_BASE_URL;
    else process.env.OPENVIKING_INTERNAL_BASE_URL = previous;
    search.close();
  }
}

// Each visitor starts a fresh episode. The caller records the loopback model
// requests so a deterministic FAQ response cannot stand in for a model turn.
export async function runPreviewVisitor({ slug, question }: { slug: string; question: string }) {
  assertIsolated();
  const rep = await prisma.representative.findUniqueOrThrow({
    where: { slug, lifecycleState: "PUBLISHED", publicMode: true },
    select: { id: true, activeVersionId: true, freeReplyLimit: true },
  });
  const audienceId = randomUUID();
  const contact = await resolveWebAudienceContact({ representativeId: rep.id, representativeSlug: slug, audienceId });
  const { id: conversationId } = await resolveWebAudienceConversation({ representativeId: rep.id, contactId: contact.id, audienceId });
  const { run, message } = await acceptInboundConversationMessage({
    representativeSlug: slug, conversationId, text: question, channel: "web", senderId: audienceId, clientMessageId: randomUUID(),
    walletBilling: { representativeId: rep.id, externalUserId: audienceId, freeReplyLimit: rep.freeReplyLimit,
      tokenAmount: 1, idempotencyKey: randomUUID() },
  });
  assert.ok(run && run.status === "QUEUED" && run.workspaceSnapshotId && run.representativeVersionId);
  assert.equal(run.representativeVersionId, rep.activeVersionId);
  // Poll like the Worker. The outbox uses the database clock for eligibility.
  let item = await claimNextGenerationWorkItem();
  for (let i = 0; !item && i < 40; i++) {
    await delay(50);
    item = await claimNextGenerationWorkItem();
  }
  assert.ok(item && item.channel === "web" && item.runId === run.id && item.inputMessageId === message.id);
  assert.equal(item.workspaceExecution?.snapshotId, run.workspaceSnapshotId);
  assert.equal(item.representativeVersionId, run.representativeVersionId);
  const setup = await getRepresentativeRuntimeSetupSnapshot(slug, item.representativeVersionId);
  assert.ok(setup);
  const workLease = { outboxId: item.outboxId, leaseAttempt: item.leaseAttempt };
  const leaseGuard = startGenerationLeaseHeartbeat(item);
  try {
    assert.equal(await pinGenerationAgentVariant({ runId: run.id, ...workLease }), "v2");
    const result = await withFaqSearch(slug, run.representativeVersionId, () =>
      processV2ConversationTurn({ item, setup, workLease, leaseGuard, config: { port: 3000, pollMs: 100 } }));
    assert.equal(result.status, "completed");
  } finally {
    leaseGuard.stop();
  }
  const finished = await prisma.generationRun.findUniqueOrThrow({ where: { id: run.id },
    select: { status: true, model: true, outputMessage: { select: { text: true, conversationId: true } } } });
  assert.equal(finished.status, "COMPLETED");
  assert.equal(finished.model, process.env.DELEGATE_V2_MODEL_ID);
  assert.ok(finished.outputMessage?.text && finished.outputMessage.conversationId === conversationId);
  assert.equal(await prisma.memoryUseItem.count({ where: {
    useRun: { generationRunId: run.id }, sourceKind: "PUBLIC_KNOWLEDGE",
    publicKnowledgeProjection: { publishedVersionId: run.representativeVersionId, resourceKey: "faq/index.md" },
    injectedAt: { not: null }, citedAt: { not: null },
  } }), 1, "The delivered answer must cite the authorized FAQ of this release");
  return { snapshotId: run.workspaceSnapshotId, versionId: run.representativeVersionId };
}

// The fake provider must use IDs from the runtime, never IDs known to the fixture.
type Message = { role: string; content?: string | Array<{ text?: string }> | null };
export function previewVisitorChoices(messages: Message[], options: {
  skillId?: string; answer?: string; knowledge?: boolean;
} = {}) {
  const call = (name: string, args: object) => [
    { delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_" + randomUUID(), type: "function",
      function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null },
    { delta: {}, finish_reason: "tool_calls" },
  ];
  const last = messages.filter(m => m.role === "tool").at(-1)?.content;
  const body = Array.isArray(last) ? last.map(part => part.text).join("") : last;
  const result = body ? JSON.parse(body) : null;
  const record = result?.text?.startsWith("{") ? JSON.parse(result.text) : null;
  if (record?.kind === "candidates" && record.items.length) {
    const chosen = options.skillId
      ? record.items.find((item: { id: string }) => item.id === options.skillId) : record.items[0];
    assert.ok(chosen, "Expected skill was not offered to the model");
    return call("load_skill", { id: chosen.id, version: chosen.version });
  }
  if (record?.kind === "instructions" && record.continuation) {
    return call("load_skill", { id: record.id, version: record.version, continuation: record.continuation });
  }
  const query = "orchard";
  let content = options.answer ?? "已核对公开资料。";
  if (options.knowledge !== false) {
    const candidateId = record?.candidates?.[0]?.candidateId;
    if (candidateId) return call("read_authorized_knowledge", { candidateId, query });
    const source = result?.sources?.[0]?.id;
    if (!source) return call("retrieve_authorized_knowledge", { query });
    assert.match(result.text, /orchard/i);
    content = '<reference source="' + source + '">' + content + "</reference>";
  }
  return [{ delta: { role: "assistant", content }, finish_reason: null }, { delta: {}, finish_reason: "stop" }];
}
