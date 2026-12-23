import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";
import { readWorkspaceDraft, saveWorkspaceDraft } from "../src/workspace/editor";
import { createPublishedInstructions, previewInstructions, confirmInstructions } from "../src/workspace/activation";
import { prisma } from "../src/prisma";
import { c008Fixture, serviceRequestPostgresEnabled } from "./c008-postgres-fixture";
import { prepareWebServiceRequestContext, submitServiceRequestForm, prepareInitialRequestTool, editPreparation, confirmInitialPreparation, publishConfirmedInitial,
  answerClarification, retryClarification, listPreparations, serviceRequestMessageBinding } from "../src/service-request-preparations";
import { serviceRequestPublicResult } from "../src/service-request-api";
import { acceptInboundConversationMessage, assignConversationOperator, claimNextGenerationWorkItem, completeInlineGenerationRun,
  controlPublicAudienceHandoff, failGenerationRun, redactConversationMessage, returnConversationToAi } from "../src/conversation-platform";
import { createAgentContextAuthorization } from "../src/agent-context-authorization";
import { loadSafeCitationHistory } from "../src/citation-history";
import { readPublishedServiceBoundaries } from "../src/service-requests";
const enabled = serviceRequestPostgresEnabled();
type Fixture = Awaited<ReturnType<typeof c008Fixture>>;
async function publish(f: Fixture, action: "approve" | "decline") {
  const version = await prisma.representativeVersion.create({ data: { representativeId: f.rep.id, versionNumber: 2, status: "PUBLISHED",
    snapshot: { knowledge: { serviceBoundaries: { version: 1, boundaries: ["appointment", "discount", "scope", "dispute", "human"].map(id => ({ id, request: "", action: id === "discount" ? action : "approve" })) } } } } });
  await prisma.representative.update({ where: { id: f.rep.id }, data: { activeVersionId: version.id } });
  return version;
}
const payload = (f: Fixture) => ({ items: [{ ...f.item, options: [{ id: "yes", label: "同意", action: "complete" as const }] }] });
async function clarification(existing?: Fixture) {
  const f = existing ?? await c008Fixture();
  const source = existing ? await prisma.message.create({ data: { conversationId: f.context.conversationId,
    senderType: "AUDIENCE", text: "申请商品a八折" } }) : f.source;
  const p = await prepareInitialRequestTool(f.context, source.id, { overflow: false, items: [f.item], question: "商品a还是b？", choices: [{ id: "a", label: "商品a" }] });
  const input = { id: p.id, revision: p.revision, selectedOptionId: "a", key: randomUUID() };
  const answer = await answerClarification(f.context, input);
  if (!answer.runId) throw new Error("Expected generation for the saved answer.");
  const row = await prisma.serviceRequestPreparation.findUniqueOrThrow({ where: { id: p.id } });
  return { f, row, answer, input, runId: answer.runId };
}
afterAll(async () => { if (enabled) await prisma.$disconnect(); });
describe.skipIf(!enabled)("c008 current policy and clarification recovery", () => {
  it("keeps mixed clarification states separate in one poll", async () => {
    const queued = await clarification();
    const { f } = queued;
    const legacyRetrying = await clarification(f);
    const waitingForHuman = await clarification(f);
    const alreadyResumed = await clarification(f);
    const completed = await clarification(f);
    const { answerMessageId: _, ...legacyPayload } = legacyRetrying.row.payload as Prisma.InputJsonObject;
    const resumeTime = new Date("2026-12-01T00:01:00Z");
    await prisma.$transaction([
      prisma.serviceRequestPreparation.update({ where: { id: legacyRetrying.row.id }, data: { payload: legacyPayload } }),
      prisma.generationRun.update({ where: { id: legacyRetrying.runId }, data: { status: "FAILED" } }),
      prisma.generationRun.update({ where: { id: waitingForHuman.runId }, data: { status: "WAITING_HUMAN", startedAt: new Date(resumeTime.getTime() + 1_000) } }),
      prisma.generationRun.update({ where: { id: alreadyResumed.runId }, data: { status: "WAITING_HUMAN", startedAt: new Date(resumeTime.getTime() - 1_000) } }),
      prisma.generationRun.update({ where: { id: completed.runId }, data: { status: "COMPLETED" } }),
      prisma.conversationStateTransition.create({ data: { conversationId: f.context.conversationId, fromState: "HUMAN_ACTIVE", toState: "ACTIVE",
        reason: "operator_returned_to_ai", actorType: "operator", actorId: f.owner.id, createdAt: resumeTime } }),
    ]);
    const rows = await listPreparations(f.context);
    expect(Object.fromEntries(rows.map(row => [row.id, row.clarificationState]))).toEqual({
      [queued.row.id]: "pending",
      [legacyRetrying.row.id]: "pending",
      [waitingForHuman.row.id]: "held",
      [alreadyResumed.row.id]: "failed",
      [completed.row.id]: "failed",
    });
  });
  it("checks form conversation ownership before inspecting an existing submission key", async () => {
    const visitor = await c008Fixture();
    const outsider = await c008Fixture();
    const conversationId = visitor.context.conversationId;
    const key = randomUUID();
    await submitServiceRequestForm(visitor.context, { key, payload: payload(visitor) });
    const messageCount = await prisma.message.count({ where: { conversationId } });

    await expect(submitServiceRequestForm({ ...outsider.context, conversationId }, {
      key,
      payload: payload(outsider),
    })).rejects.toMatchObject({ code: "not_found", status: 404 });

    expect(await prisma.message.count({ where: { conversationId } })).toBe(messageCount);
    expect(await prisma.serviceRequestBatch.count({ where: { conversationId } })).toBe(1);
    expect(await prisma.serviceRequest.count({ where: { conversationId } })).toBe(1);
  });
  it("does not overwrite a clarified draft when the bound answer is processed twice", async () => {
    const { f, row, answer } = await clarification();
    const binding = { id: row.id, revision: row.revision };
    const results = await Promise.allSettled(["商品a八折", "商品a九折"].map(content =>
      prepareInitialRequestTool(f.context, answer.messageId, {
        overflow: false, items: [{ ...f.item, content }],
      }, binding)));
    const [applied] = results.filter(result => result.status === "fulfilled");
    const [rejected] = results.filter(result => result.status === "rejected");

    expect(applied?.value.revision).toBe(row.revision + 1);
    expect(rejected?.reason).toMatchObject({ code: "revision_conflict" });
    const saved = await prisma.serviceRequestPreparation.findUniqueOrThrow({ where: { id: row.id } });
    expect(saved).toMatchObject({ status: "draft", revision: row.revision + 1, payload: applied?.value.payload });
    expect(await prisma.message.count({ where: {
      conversationId: row.conversationId,
      content: { path: ["serviceRequest", "type"], equals: "draft" },
    } })).toBe(1);
  });

  it.each(["WAITING_USER", "NEEDS_HUMAN", "HUMAN_ACTIVE"] as const)("uses current policy for a direct form during %s without needing prior chat", async state => {
    const f = await c008Fixture();
    const conv = await prisma.conversation.findUniqueOrThrow({ where: { id: f.context.conversationId } });
    await prisma.conversationEpisode.update({ where: { id: conv.activeEpisodeId! }, data: { status: state } });
    await prisma.conversation.update({ where: { id: conv.id }, data: { state } });
    const version = await publish(f, "approve");
    const key = randomUUID();
    const result = await submitServiceRequestForm(f.context, { key, payload: payload(f) });
    expect(result.results[0]!.request.representativeVersionId).toBe(version.id);
    expect(await prisma.generationRun.count({ where: { conversationId: conv.id } })).toBe(0);
    if (state !== "WAITING_USER") expect((await prisma.conversation.findUniqueOrThrow({ where: { id: conv.id } })).state).toBe(state);
    const snapshot = version.snapshot as { knowledge: { serviceBoundaries: { version: number; boundaries: Array<{ id: string; request: string; action: string }> } } };
    const v3 = await prisma.representativeVersion.create({ data: { representativeId: f.rep.id, versionNumber: 3, status: "PUBLISHED", snapshot: { knowledge: { serviceBoundaries: { ...snapshot.knowledge.serviceBoundaries, boundaries: snapshot.knowledge.serviceBoundaries.boundaries.map(rule => ({ ...rule, action: rule.id === "discount" ? "decline" : rule.action })) } } } } });
    await prisma.representative.update({ where: { id: f.rep.id }, data: { activeVersionId: v3.id } });
    expect((await submitServiceRequestForm(f.context, { key, payload: payload(f) })).results[0]!.request.id).toBe(result.results[0]!.request.id);
    await expect(submitServiceRequestForm(f.context, { key: randomUUID(), payload: payload(f) })).rejects.toThrow("request_not_permitted");
    expect(await prisma.serviceRequest.count({ where: { conversationId: conv.id } })).toBe(1);
  });
  it("checks current policy before editing/confirming a draft, preserving contents and cancellation", async () => {
    const f = await c008Fixture();
    const p = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [f.item] });
    await publish(f, "decline");
    await expect(editPreparation(f.context.actor, { id: p.id, revision: p.revision, items: [{ content: "修改后的申请", options: [] }] })).rejects.toThrow("request_not_permitted");
    await expect(confirmInitialPreparation(f.context, { id: p.id, revision: p.revision })).rejects.toThrow("request_not_permitted");
    expect((await prisma.serviceRequestPreparation.findUniqueOrThrow({ where: { id: p.id } })).payload).toEqual(p.payload);
    expect((await editPreparation(f.context.actor, { id: p.id, revision: p.revision, cancel: true })).status).toBe("canceled");
  });
  it("rechecks current policy when worker publishes a previously confirmed draft", async () => {
    const f = await c008Fixture();
    const p = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [f.item] });
    const c = await confirmInitialPreparation(f.context, { id: p.id, revision: p.revision });
    await publish(f, "decline");
    await expect(publishConfirmedInitial(f.context, p.id, c.confirmationMessageId!)).rejects.toThrow("request_not_permitted");
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
  });
  it("keeps a trusted confirmation on a catalog-free active episode while publishing under latest policy", async () => {
    const f = await c008Fixture();
    const p = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [f.item] });
    // Synthetic historical/compatibility snapshot, not a claim that the public UI can clear rules.
    const noCatalog = await prisma.representativeVersion.create({ data: { representativeId: f.rep.id, versionNumber: 2, status: "PUBLISHED", snapshot: { knowledge: {} } } });
    await prisma.representative.update({ where: { id: f.rep.id }, data: { activeVersionId: noCatalog.id } });
    const conversation = await prisma.conversation.findUniqueOrThrow({ where: { id: f.context.conversationId } });
    await prisma.conversationEpisode.update({ where: { id: conversation.activeEpisodeId! }, data: { status: "WAITING_USER" } });
    await prisma.conversation.update({ where: { id: conversation.id }, data: { state: "WAITING_USER" } });
    await acceptInboundConversationMessage({ representativeSlug: f.rep.slug, conversationId: conversation.id, text: "普通咨询", clientMessageId: randomUUID(), channel: "web", sourceIdentityLinkId: f.context.sourceIdentityLinkId });
    const latest = await prisma.representativeVersion.create({ data: { representativeId: f.rep.id, versionNumber: 3, status: "PUBLISHED", snapshot: f.version.snapshot as Prisma.InputJsonValue } });
    await prisma.representative.update({ where: { id: f.rep.id }, data: { activeVersionId: latest.id } });
    const confirmed = await confirmInitialPreparation(f.context, { id: p.id, revision: p.revision });
    const run = await prisma.generationRun.findFirstOrThrow({ where: { inputMessageId: confirmed.confirmationMessageId! } });
    expect(run.representativeVersionId).toBe(noCatalog.id);
    expect(await readPublishedServiceBoundaries(f.rep.id, run.representativeVersionId!)).toBeNull();
    const runContext = { ...f.context, representativeVersionId: run.representativeVersionId! };
    expect(await serviceRequestMessageBinding(runContext, run.inputMessageId!)).toMatchObject({ type: "confirmation", id: p.id, revision: p.revision });
    const result = await publishConfirmedInitial(runContext, p.id, run.inputMessageId!) as { results: Array<{ request: { id: string; representativeVersionId: string } }> };
    expect(result.results[0]!.request.representativeVersionId).toBe(latest.id);
    expect((await prisma.serviceRequestPreparation.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("published");
    const denied = await prisma.representativeVersion.create({ data: { representativeId: f.rep.id, versionNumber: 4, status: "PUBLISHED", snapshot: { knowledge: {} } } });
    await prisma.representative.update({ where: { id: f.rep.id }, data: { activeVersionId: denied.id } });
    expect(await publishConfirmedInitial(runContext, p.id, run.inputMessageId!)).toEqual(JSON.parse(JSON.stringify(result)));
    expect(await prisma.serviceRequest.count({ where: { conversationId: conversation.id } })).toBe(1);
  });
  it.each(["missing", "decline", "handoff"] as const)("rejects a latest %s policy after confirmation without losing the draft", async action => {
    const f = await c008Fixture();
    const p = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [f.item] });
    const confirmed = await confirmInitialPreparation(f.context, { id: p.id, revision: p.revision });
    const config = (f.version.snapshot as { knowledge: { serviceBoundaries: { version: number; boundaries: Array<{ id: string; request: string; action: string }> } } }).knowledge.serviceBoundaries;
    const next = await prisma.representativeVersion.create({ data: { representativeId: f.rep.id, versionNumber: 2, status: "PUBLISHED", snapshot: { knowledge: action === "missing" ? {} : { serviceBoundaries: { ...config, boundaries: config.boundaries.map(rule => ({ ...rule, action: rule.id === "discount" ? action : rule.action })) } } } } });
    await prisma.representative.update({ where: { id: f.rep.id }, data: { activeVersionId: next.id } });
    await expect(publishConfirmedInitial(f.context, p.id, confirmed.confirmationMessageId!)).rejects.toThrow("request_not_permitted");
    const saved = await prisma.serviceRequestPreparation.findUniqueOrThrow({ where: { id: p.id } });
    expect(saved).toMatchObject({ status: "draft", revision: p.revision, confirmedRevision: p.revision, confirmationMessageId: confirmed.confirmationMessageId });
    expect(saved.payload).toEqual(p.payload);
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
    expect(await prisma.serviceRequestBatch.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
  });
  it("allows an existing first draft under a new permitting policy even when source ingress advances the episode", async () => {
    const f = await c008Fixture();
    const p = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [f.item] });
    const version = await publish(f, "approve");
    const conv = await prisma.conversation.findUniqueOrThrow({ where: { id: f.context.conversationId } });
    await prisma.conversationEpisode.update({ where: { id: conv.activeEpisodeId! }, data: { status: "WAITING_USER" } });
    const edited = await editPreparation(f.context.actor, { id: p.id, revision: p.revision, items: [{ content: f.item.content, options: [] }] });
    const confirmed = await confirmInitialPreparation(f.context, { id: p.id, revision: edited.revision });
    const result = await publishConfirmedInitial(f.context, p.id, confirmed.confirmationMessageId!) as { results: Array<{ request: { representativeVersionId: string } }> };
    expect(result.results[0]!.request.representativeVersionId).toBe(version.id);
    expect((await prisma.serviceRequestPreparation.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("published");
  });
  it("rejects a removed custom category without deleting its saved draft", async () => {
    const f = await c008Fixture();
    const config = (f.version.snapshot as { knowledge: { serviceBoundaries: { version: number; boundaries: Array<{ id: string; request: string; action: string }> } } }).knowledge.serviceBoundaries;
    const v2 = await prisma.representativeVersion.create({ data: { representativeId: f.rep.id, versionNumber: 2, status: "PUBLISHED", snapshot: { knowledge: { serviceBoundaries: { ...config, boundaries: [...config.boundaries, { id: "custom", request: "定制申请", action: "approve" }] } } } } });
    await prisma.representative.update({ where: { id: f.rep.id }, data: { activeVersionId: v2.id } });
    const p = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [{ ...f.item, ruleIds: ["custom"] }] });
    await prisma.representative.update({ where: { id: f.rep.id }, data: { activeVersionId: f.version.id } });
    await expect(confirmInitialPreparation(f.context, { id: p.id, revision: p.revision })).rejects.toThrow("request_not_permitted");
    expect((await prisma.serviceRequestPreparation.findUniqueOrThrow({ where: { id: p.id } })).status).toBe("draft");
  });
  it.each(["FAILED", "COMPLETED", "CANCELED"] as const)("recovers a %s clarification without resubmitting or duplicating the answer", async status => {
    const { f, row, answer, input, runId } = await clarification();
    expect((await listPreparations(f.context))[0]).toMatchObject({ clarificationState: "pending" });
    await expect(retryClarification(f.context, { id: row.id, revision: row.revision })).rejects.toThrow("clarification_in_progress");
    await prisma.generationRun.updateMany({ where: { inputMessageId: answer.messageId }, data: { status, completedAt: new Date() } });
    await prisma.outboxEvent.updateMany({ where: { aggregateId: runId }, data: { status: status === "FAILED" ? "DEAD_LETTER" : "PROCESSED" } });
    expect((await listPreparations(f.context))[0]).toMatchObject({ clarificationState: "failed" });
    const conversationId = f.context.conversationId;
    const activityFields = { unreadCount: true, lastMessageAt: true };
    const activity = await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId }, select: activityFields });
    const messages = await prisma.message.findMany({ where: { conversationId }, orderBy: { id: "asc" } });
    const outboxCount = await prisma.outboxEvent.count({ where: { conversationId } });
    const [a, b] = await Promise.all([retryClarification(f.context, { id: row.id, revision: row.revision }), retryClarification(f.context, { id: row.id, revision: row.revision })]);
    expect(a).toEqual(b); expect(a.revision).toBe(row.revision + 1);
    expect(a.payload).toMatchObject({ answerMessageId: answer.messageId });
    expect((a.payload as { answers: unknown }).answers).toEqual((row.payload as { answers: unknown }).answers);
    expect(await prisma.message.findMany({ where: { conversationId }, orderBy: { id: "asc" } })).toEqual(messages);
    expect(await prisma.conversation.findUniqueOrThrow({ where: { id: conversationId }, select: activityFields })).toEqual(activity);
    const runs = await prisma.generationRun.findMany({ where: { conversationId } });
    expect(runs).toHaveLength(2);
    const retryRun = runs.find(run => run.id !== answer.runId)!;
    expect(retryRun).toMatchObject({ inputMessageId: answer.messageId, status: "QUEUED" });
    expect(await prisma.outboxEvent.count({ where: { aggregateId: retryRun.id, eventType: "generation.requested" } })).toBe(1);
    expect(await prisma.outboxEvent.count({ where: { conversationId } })).toBe(outboxCount + 1);
    expect((await listPreparations(f.context))[0]).toMatchObject({ clarificationState: "pending" });
    expect(await answerClarification(f.context, input)).toEqual(answer);
    await expect(serviceRequestMessageBinding(f.context, answer.messageId, runId)).rejects.toThrow("revision_conflict");
    expect(await serviceRequestMessageBinding(f.context, answer.messageId, retryRun.id)).toMatchObject({ id: row.id, revision: a.revision });
    expect(JSON.stringify(serviceRequestPublicResult(a))).not.toContain("answerMessageId");
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
    const outsider = await c008Fixture();
    await expect(retryClarification(outsider.context, { id: row.id, revision: a.revision })).rejects.toThrow("not_found");
    await editPreparation(f.context.actor, { id: row.id, revision: a.revision, cancel: true });
    await expect(retryClarification(f.context, { id: row.id, revision: row.revision })).rejects.toThrow("preparation_state_conflict");
  });
  it("recovers legacy answer bindings and holds during human control", async () => {
    const { f, row, answer, runId } = await clarification();
    const { answerMessageId: _, ...legacy } = row.payload as Record<string, unknown>;
    await prisma.serviceRequestPreparation.update({ where: { id: row.id }, data: { payload: legacy as Prisma.InputJsonObject } });
    await prisma.generationRun.updateMany({ where: { inputMessageId: answer.messageId }, data: { status: "FAILED" } });
    await prisma.outboxEvent.updateMany({ where: { aggregateId: runId }, data: { status: "DEAD_LETTER" } });
    expect((await listPreparations(f.context))[0]).toMatchObject({ clarificationState: "failed" });
    await prisma.conversation.update({ where: { id: f.context.conversationId }, data: { state: "NEEDS_HUMAN" } });
    expect((await listPreparations(f.context))[0]).toMatchObject({ clarificationState: "held" });
    await expect(retryClarification(f.context, { id: row.id, revision: row.revision })).rejects.toThrow("human_control_active");
    expect(await prisma.generationRun.count({ where: { conversationId: f.context.conversationId } })).toBe(1);
    await prisma.conversation.update({ where: { id: f.context.conversationId }, data: { state: "ACTIVE" } });
    const retried = await retryClarification(f.context, { id: row.id, revision: row.revision });
    const messageId = (retried.payload as { answerMessageId: string }).answerMessageId;
    await prepareInitialRequestTool(f.context, messageId, { overflow: false, items: [f.item] }, { id: row.id, revision: retried.revision });
    expect((await listPreparations(f.context))[0]).toMatchObject({ status: "draft" });
    expect((await listPreparations(f.context))[0]).not.toHaveProperty("clarificationState");
  });

  it("leaves manual retry disabled while the worker will retry the failed answer", async () => {
    const { f, row, runId } = await clarification();
    const outbox = await prisma.outboxEvent.update({ where: { idempotencyKey: `generation.requested:${runId}` },
      data: { status: "PROCESSING", attemptCount: 1, availableAt: new Date(Date.now() + 60_000) } });
    await prisma.generationRun.update({ where: { id: runId }, data: { status: "PROCESSING" } });
    await failGenerationRun({ conversationId: f.context.conversationId, runId, outboxId: outbox.id, leaseAttempt: 1, errorCode: "synthetic_failure", errorMessage: "Retryable test failure" });
    expect((await listPreparations(f.context))[0]).toMatchObject({ clarificationState: "pending" });
    await expect(retryClarification(f.context, { id: row.id, revision: row.revision })).rejects.toThrow("clarification_in_progress");
    expect(await prisma.generationRun.count({ where: { conversationId: f.context.conversationId } })).toBe(1);
  });

  it("keeps the answer held when the current run is waiting for a human and the conversation row still says active", async () => {
    const { f, row, runId } = await clarification();
    const conversationId = f.context.conversationId;
    await prisma.generationRun.update({ where: { id: runId }, data: { status: "WAITING_HUMAN" } });
    await prisma.outboxEvent.updateMany({ where: { aggregateId: runId }, data: { status: "PROCESSED" } });
    await prisma.conversation.update({ where: { id: conversationId }, data: { state: "ACTIVE" } });
    await prisma.conversationStateTransition.create({ data: {
      conversationId, fromState: "HUMAN_ACTIVE", toState: "ACTIVE",
      reason: "operator_returned_to_ai", actorType: "operator", actorId: f.owner.id, createdAt: new Date(0),
    } });

    const retry = { id: row.id, revision: row.revision };
    expect((await listPreparations(f.context))[0]).toMatchObject({ clarificationState: "held" });
    await expect(retryClarification(f.context, retry)).rejects.toThrow("human_control_active");
    expect(await prisma.serviceRequestPreparation.findUniqueOrThrow({ where: { id: row.id } })).toEqual(row);
    expect(await prisma.generationRun.count({ where: { conversationId } })).toBe(1);
  });

  it("keeps clarification held when the active episode is still under human control", async () => {
    const { f, row, runId } = await clarification();
    const conversationId = f.context.conversationId;
    const run = await prisma.generationRun.findUniqueOrThrow({ where: { id: runId } });
    await prisma.conversationEpisode.update({ where: { id: run.episodeId! }, data: { status: "NEEDS_HUMAN" } });
    expect((await listPreparations(f.context))[0]).toMatchObject({ clarificationState: "held" });
    await expect(retryClarification(f.context, { id: row.id, revision: row.revision })).rejects.toThrow("human_control_active");
    expect(await prisma.generationRun.count({ where: { conversationId } })).toBe(1);
  });

  it.each(["operator", "visitor"] as const)("permits manual retry when the %s returned an actual human-controlled conversation to AI", async actor => {
    const { f, row, runId, answer } = await clarification();
    const conversationId = f.context.conversationId;
    await prisma.representative.update({ where: { id: f.rep.id }, data: { humanInLoop: true, handoffAccessMode: "FREE" } });
    const handoff = { representativeSlug: f.rep.slug, conversationId, operatorId: f.owner.id };
    await assignConversationOperator({ ...handoff, operatorName: f.owner.displayName });
    expect((await listPreparations(f.context))[0]).toMatchObject({ clarificationState: "held" });
    await expect(retryClarification(f.context, { id: row.id, revision: row.revision })).rejects.toThrow("human_control_active");
    if (actor === "operator") {
      await returnConversationToAi(handoff);
    } else {
      await controlPublicAudienceHandoff({ representativeSlug: f.rep.slug, audienceIdentityId: f.audience.id, audienceId: f.audienceId, action: "end_human_service" });
    }

    expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({ status: "WAITING_HUMAN" });
    expect(await prisma.generationRun.count({ where: { conversationId } })).toBe(1);
    expect((await listPreparations(f.context))[0]).toMatchObject({ clarificationState: "failed" });
    expect(await retryClarification(f.context, { id: row.id, revision: row.revision })).toMatchObject({ payload: { answerMessageId: answer.messageId } });
    expect(await prisma.generationRun.count({ where: { conversationId } })).toBe(2);
  });

  it.each([false, true])("resolves an old retry copy back to its real answer (redacted: %s)", async hidden => {
    const { f, row, answer, runId } = await clarification();
    const original = await prisma.message.findUniqueOrThrow({ where: { id: answer.messageId } });
    const oldRetry = await acceptInboundConversationMessage({
      representativeSlug: f.rep.slug, conversationId: original.conversationId, text: original.text!,
      clientMessageId: `clarification-retry:${row.id}:${row.revision}`, channel: "web", sourceIdentityLinkId: f.context.sourceIdentityLinkId,
    });
    const legacy = await prisma.serviceRequestPreparation.update({ where: { id: row.id }, data: {
      revision: { increment: 1 }, payload: { ...row.payload as Prisma.InputJsonObject, answerMessageId: oldRetry.message.id },
    } });
    const originalContent = original.content as Prisma.InputJsonObject;
    await prisma.message.update({ where: { id: oldRetry.message.id }, data: {
      content: { serviceRequest: { ...originalContent.serviceRequest as Prisma.InputJsonObject, revision: legacy.revision } },
    } });
    const terminalRunIds = [runId, oldRetry.run!.id];
    await prisma.generationRun.updateMany({ where: { id: { in: terminalRunIds } }, data: { status: "FAILED" } });
    await prisma.outboxEvent.updateMany({ where: { aggregateId: { in: terminalRunIds } }, data: { status: "DEAD_LETTER" } });
    expect(await retryClarification(f.context, { id: row.id, revision: row.revision })).toEqual(legacy);
    const count = await prisma.message.count({ where: { conversationId: original.conversationId } });
    if (hidden) {
      await redactConversationMessage({ representativeSlug: f.rep.slug, conversationId: original.conversationId, messageId: original.id });
      await expect(retryClarification(f.context, { id: row.id, revision: legacy.revision })).rejects.toThrow("invalid_target");
      expect(await prisma.generationRun.count({ where: { conversationId: original.conversationId } })).toBe(2);
    } else {
      const result = await retryClarification(f.context, { id: row.id, revision: legacy.revision });
      expect(result.payload).toMatchObject({ answerMessageId: original.id });
      expect(await prisma.generationRun.count({ where: { conversationId: original.conversationId, inputMessageId: original.id } })).toBe(2);
    }
    expect(await prisma.message.count({ where: { conversationId: original.conversationId } })).toBe(count);
  });

  it("keeps ordinary chat keys separate from clarification retries", async () => {
    const { f, row, answer, runId } = await clarification();
    const ordinary = await acceptInboundConversationMessage({
      representativeSlug: f.rep.slug, conversationId: f.context.conversationId, text: "普通咨询",
      clientMessageId: `clarification-retry:${row.id}:${row.revision}`, channel: "web", sourceIdentityLinkId: f.context.sourceIdentityLinkId,
    });
    await prisma.generationRun.update({ where: { id: runId }, data: { status: "FAILED" } });
    await prisma.outboxEvent.updateMany({ where: { aggregateId: runId }, data: { status: "DEAD_LETTER" } });
    const retried = await retryClarification(f.context, { id: row.id, revision: row.revision });
    expect(retried).toMatchObject({ revision: row.revision + 1, payload: { answerMessageId: answer.messageId } });
    await expect(serviceRequestMessageBinding(f.context, answer.messageId, ordinary.run!.id)).rejects.toThrow("revision_conflict");
    expect(await prisma.generationRun.count({ where: { conversationId: f.context.conversationId } })).toBe(3);
  });

  it.each(["complete", "redact"] as const)("retries with only the bound old answer on a new version (%s)", async outcome => {
    const { f, row, answer, runId } = await clarification();
    const original = await prisma.message.findUniqueOrThrow({ where: { id: answer.messageId } });
    const unrelated = await prisma.message.create({ data: {
      conversationId: original.conversationId, episodeId: original.episodeId, senderType: "AUDIENCE", text: "Unrelated old history",
    } });
    await prisma.generationRun.update({ where: { id: runId }, data: { status: "FAILED" } });
    await prisma.outboxEvent.updateMany({ where: { aggregateId: runId }, data: { status: "DEAD_LETTER" } });
    const version = await publish(f, "approve");
    await prisma.conversationEpisode.update({ where: { id: original.episodeId! }, data: { status: "WAITING_USER" } });

    const retried = await retryClarification(f.context, { id: row.id, revision: row.revision });
    const run = await prisma.generationRun.findFirstOrThrow({ where: { conversationId: original.conversationId, id: { not: runId } } });
    expect(run).toMatchObject({ representativeVersionId: version.id, inputMessageId: original.id });
    expect(run.episodeId).not.toBe(original.episodeId);
    const retryOutbox = await prisma.outboxEvent.findUniqueOrThrow({ where: { idempotencyKey: `generation.requested:${run.id}` } });
    await prisma.outboxEvent.update({ where: { id: retryOutbox.id }, data: { createdAt: new Date(0) } });
    const item = await claimNextGenerationWorkItem();
    expect(item).toMatchObject({ runId: run.id, inputMessageId: original.id, clarificationInputFromPreviousEpisode: true });
    const workerInput = {
      runId: run.id, outboxId: retryOutbox.id, leaseAttempt: item!.leaseAttempt, representativeId: f.rep.id,
      representativeVersionId: version.id, conversationId: original.conversationId, contactId: f.context.actor.contactId,
      audienceIdentityId: f.audience.id, sourceChannel: "web", history: [], restoring: false, userText: original.text!,
    };
    await expect(createAgentContextAuthorization({ ...workerInput, history: [{ id: unrelated.id, text: unrelated.text! }] })).rejects.toThrow("authorization_failed");
    const authority = await createAgentContextAuthorization(workerInput);
    const history = await loadSafeCitationHistory({ ...workerInput, byteBudget: 20_000 });
    expect(history.messages).toEqual([]);
    await authority.registerDerivedHistory(history);
    await authority.check("model");
    const context = { ...f.context, representativeVersionId: version.id };
    const binding = await serviceRequestMessageBinding(context, original.id, run.id);
    expect(binding).toMatchObject({ id: row.id, revision: retried.revision });

    if (outcome === "complete") {
      const draft = await prepareInitialRequestTool(context, original.id, { overflow: false, items: [f.item] }, binding!);
      expect(draft).toMatchObject({ id: row.id, status: "draft", revision: retried.revision + 1 });
      const result = await completeInlineGenerationRun({ ...workerInput, replyText: "请检查最新申请草稿。", senderDisplayName: f.rep.displayName,
        countUsage: false, citationRanges: [] });
      expect(result.message).toMatchObject({ episodeId: run.episodeId, content: { citationProtocol: "reference-v1" } });
    } else {
      await redactConversationMessage({ representativeSlug: f.rep.slug, conversationId: original.conversationId, messageId: original.id });
      await expect(authority.check("release")).rejects.toThrow();
      expect(await prisma.generationRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ status: "CANCELED" });
      expect(await prisma.conversationEpisode.findUniqueOrThrow({ where: { id: run.episodeId! } })).toMatchObject({ status: "WAITING_USER" });
      await expect(retryClarification(context, { id: row.id, revision: retried.revision })).rejects.toThrow("invalid_target");
    }
  });
  it("pins a saved clarification retry to the original instructions after an instant change", async () => {
    const f = await c008Fixture();
    const target = { slug: f.rep.slug, representativeId: f.rep.id, ownerId: f.owner.id, versionId: f.version.id };
    async function edit(tone: string) {
      const draft = await readWorkspaceDraft(target);
      await saveWorkspaceDraft(target, {
        action: "save", expectedRevision: draft.representative.revisionId, scope: "representative",
        text: "[开]\n# Tone\n" + tone, operationId: randomUUID(), selection: { owner: false, representative: true },
      });
    }
    await edit("Initial");
    await prisma.$transaction(tx => createPublishedInstructions(tx, target));
    // The service form can start a phase before the first chat message.
    await prisma.conversation.update({ where: { id: f.context.conversationId }, data: { activeEpisodeId: null } });
    const context = await prepareWebServiceRequestContext({
      slug: f.rep.slug, audienceId: f.audienceId, audienceIdentityId: f.audience.id,
    });
    const phase = await prisma.conversationEpisode.findFirstOrThrow({
      where: { conversationId: context.conversationId }, orderBy: { sequence: "desc" },
    });
    const { runId, answer, row } = await clarification(f);
    const original = await prisma.generationRun.findUniqueOrThrow({ where: { id: runId } });
    expect(original.workspaceSnapshotId).toBeTruthy();
    expect(original.workspaceSnapshotId).toBe(phase.workspaceSnapshotId);
    await prisma.generationRun.update({ where: { id: runId }, data: { status: "FAILED" } });
    await prisma.outboxEvent.updateMany({ where: { aggregateId: runId }, data: { status: "DEAD_LETTER" } });
    await edit("Updated");
    const plan = await prisma.$transaction(tx => previewInstructions(tx, target, { mode: "personal" }));
    const update = await prisma.$transaction(tx => confirmInstructions(tx, target, { previewId: plan.previewId!, operationId: randomUUID() }));
    expect(update.snapshotId).not.toBe(original.workspaceSnapshotId);
    await retryClarification(f.context, { id: row.id, revision: row.revision });
    const replacement = await prisma.generationRun.findFirstOrThrow({
      where: { inputMessageId: answer.messageId, id: { not: runId } },
    });
    expect(replacement.workspaceSnapshotId).toBe(original.workspaceSnapshotId);
    const event = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: replacement.id } });
    expect(event.eventType).toBe("generation.workspace.requested");
    expect(event.payload).toMatchObject({ workspaceSnapshotId: original.workspaceSnapshotId });
  });
});
