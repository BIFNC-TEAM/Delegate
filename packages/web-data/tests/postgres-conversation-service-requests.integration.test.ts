import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import { prepareWebServiceRequestContext, prepareInitialRequestTool, getPreparation, editPreparation, confirmInitialPreparation, publishConfirmedInitial,
  submitServiceRequestForm, previewRequestSuccessor, confirmRequestSuccessor, answerClarification, listPreparations } from "../src/service-request-preparations";
import { serviceRequestPublicResult } from "../src/service-request-api";
import { getServiceRequest, resolveServiceRequest, createServiceRequestBatch } from "../src/service-requests";
import { acceptInboundConversationMessage, getPublicConversationHistory } from "../src/conversation-platform";
import { c008Fixture, serviceRequestPostgresEnabled } from "./c008-postgres-fixture";

const enabled = serviceRequestPostgresEnabled();
afterAll(async () => { if (enabled) await prisma.$disconnect(); });
describe.skipIf(!enabled)("c008 PostgreSQL", () => {
  it("queues a single generation event across concurrent Web submissions and a later replay", async () => {
    const f = await c008Fixture();
    const send = () => acceptInboundConversationMessage({
      representativeSlug: f.rep.slug, conversationId: f.context.conversationId, channel: "web",
      sourceIdentityLinkId: f.context.sourceIdentityLinkId, clientMessageId: "same-input", text: "普通咨询",
    });
    const accepted = await Promise.all([send(), send()]);
    expect(accepted.filter(result => result.replayed)).toHaveLength(1);
    const run = accepted[0]!.run;
    if (!run) throw Error("expected a queued run");
    expect(accepted[1]!.run?.id).toBe(run.id);
    const where = { conversationId: f.context.conversationId, eventType: "generation.requested" };
    const event = await prisma.outboxEvent.findFirstOrThrow({ where });
    expect(event).toMatchObject({ idempotencyKey: `generation.requested:${run.id}`,
      payload: { runId: run.id, conversationId: where.conversationId, messageId: run.inputMessageId } });
    const claimed = await prisma.outboxEvent.update({
      where: { id: event.id }, data: { status: "PROCESSING", attemptCount: 1 },
    });
    expect(await send()).toMatchObject({ replayed: true, run: { id: run.id } });
    expect(await prisma.outboxEvent.findMany({ where })).toEqual([claimed]);
  });

  it("requires typed details and preserves the selected option plus actual supplemental text", async () => {
    const f = await c008Fixture();
    const p = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [f.item], question: "期望时间？", choices: [{ id: "morning", label: "上午", requiresText: true, inputPlaceholder: "具体日期时间" }] });
    const count = await prisma.message.count({ where: { conversationId: f.context.conversationId } });
    await expect(answerClarification(f.context, { id: p.id, revision: p.revision, key: randomUUID(), selectedOptionId: "morning" })).rejects.toThrow("additional_information_required");
    expect(await prisma.message.count({ where: { conversationId: f.context.conversationId } })).toBe(count);
    const result = await answerClarification(f.context, { id: p.id, revision: p.revision, key: randomUUID(), selectedOptionId: "morning", text: "12月1日10点" });
    expect((await prisma.message.findUniqueOrThrow({ where: { id: result.messageId } })).text).toContain("上午；12月1日10点");
    await expect(answerClarification(f.context, { id: p.id, revision: p.revision + 1, key: randomUUID(), selectedOptionId: "morning", text: "12月1日10点" })).rejects.toThrow("clarification_already_answered");
  });
  it("distinguishes an active confirmation from a completed run without publication and permits explicit rechecking", async () => {
    const f = await c008Fixture();
    const draft = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [f.item] });
    const confirmed = await confirmInitialPreparation(f.context, { id: draft.id, revision: draft.revision, text: "确认" });
    expect((await prisma.message.findUniqueOrThrow({ where: { id: confirmed.confirmationMessageId! } })).text).toBe("确认");
    expect(serviceRequestPublicResult((await listPreparations(f.context))[0])).toMatchObject({ publicationState: "pending", confirmationPending: true });
    await prisma.generationRun.updateMany({ where: { inputMessageId: confirmed.confirmationMessageId! }, data: { status: "COMPLETED", completedAt: new Date() } });
    expect(serviceRequestPublicResult((await listPreparations(f.context))[0])).toMatchObject({ publicationState: "failed", confirmationPending: false });
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
    const payload = confirmed.payload as unknown as { items: Array<{ content: string; options: Array<{ id: string; label: string }> }> };
    const revised = await editPreparation(f.context.actor, { id: draft.id, revision: draft.revision, items: payload.items.map(i => ({ content: i.content, options: i.options.map(({ id, label }) => ({ id, label })) })) });
    expect(revised.confirmedRevision).toBeNull();
    const retried = await confirmInitialPreparation(f.context, { id: revised.id, revision: revised.revision });
    expect(retried.confirmationMessageId).not.toBe(confirmed.confirmationMessageId);
    await publishConfirmedInitial(f.context, draft.id, retried.confirmationMessageId!);
    expect(serviceRequestPublicResult((await listPreparations(f.context))[0])).toMatchObject({ status: "published", confirmationPending: false });
  });
  it("requires current explicit confirmation and publishes exactly once under concurrent tool calls", async () => {
    const f = await c008Fixture();
    const draft = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [f.item] });
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
    await expect(publishConfirmedInitial(f.context, draft.id, f.source.id)).rejects.toThrow("confirmation_required");
    const edited = await editPreparation(f.context.actor, { id: draft.id, revision: draft.revision, items: [{ content: "申请商品a八折，按原公开服务范围", options: [{ id: "accept", label: "同意" }] }] });
    await expect(confirmInitialPreparation(f.context, { id: draft.id, revision: draft.revision })).rejects.toThrow("revision_conflict");
    const confirmed = await confirmInitialPreparation(f.context, { id: edited.id, revision: edited.revision });
    const results = await Promise.all([publishConfirmedInitial(f.context, draft.id, confirmed.confirmationMessageId!), publishConfirmedInitial(f.context, draft.id, confirmed.confirmationMessageId!)]);
    expect(JSON.parse(JSON.stringify(results[0]))).toEqual(JSON.parse(JSON.stringify(results[1])));
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(1);
    await expect(editPreparation(f.context.actor, { id: draft.id, revision: edited.revision, cancel: true })).rejects.toThrow("preparation_state_conflict");
    const outsider = await c008Fixture();
    await expect(getPreparation(outsider.context.actor, draft.id)).rejects.toThrow("not_found");
  });
  it("stores clarification as a Message without creating a formal request", async () => {
    const f = await c008Fixture();
    const draft = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, question: "商品a还是b？", choices: [{ id: "a", label: "商品a" }], items: [f.item] });
    expect(draft.status).toBe("clarifying");
    const message = await prisma.message.findFirstOrThrow({ where: { conversationId: f.context.conversationId, content: { path: ["serviceRequest", "preparationId"], equals: draft.id } } });
    expect(message.content).toMatchObject({ serviceRequest: { type: "clarification" } });
    await expect(confirmInitialPreparation(f.context, { id: draft.id, revision: 1 })).rejects.toThrow("invalid_target");
    await answerClarification(f.context, { id: draft.id, revision: 1, key: randomUUID(), selectedOptionId: "a" });
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
  });
  it("completes custom ordinary choices and preserves artificial/human control state", async () => {
    const f = await c008Fixture();
    await prisma.conversation.update({ where: { id: f.context.conversationId }, data: { state: "HUMAN_ACTIVE" } });
    const result = await submitServiceRequestForm(f.context, { key: randomUUID(), payload: { items: [{ ...f.item, options: [{ id: "monday", label: "周一", action: "accept" }] }] } });
    const row = result.results[0]!.request;
    expect(await prisma.conversation.findUniqueOrThrow({ where: { id: f.context.conversationId } })).toMatchObject({ state: "HUMAN_ACTIVE" });
    const terminal = await resolveServiceRequest(f.ownerActor, row.id, "accepted", "", "monday");
    expect(terminal.status).toBe("completed"); expect(terminal.reply).toMatchObject({ selectedOptionLabel: "周一", action: "completed" });
    expect(await prisma.generationRun.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
  });
  it("rolls back every application and manifest in a failing batch", async () => {
    const f = await c008Fixture();
    await expect(createServiceRequestBatch(f.context, { messageId: f.source.id, overflow: false, items: [f.item, { ...f.item, itemId: "2", ruleIds: ["dispute"] }] })).rejects.toThrow("request_not_permitted");
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
    expect(await prisma.serviceRequestBatch.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
  });
  it("uses two confirmed reverse successors and owner resolves only the latest visitor request", async () => {
    const f = await c008Fixture();
    const result = await submitServiceRequestForm(f.context, { key: randomUUID(), payload: { items: [{ ...f.item, options: [{ id: "yes", label: "同意", action: "complete" }] }] } });
    const first = result.results[0]!.request;
    const summary = async () => ({ content: "访客申请商品a八折，已确认商品。是否同意？", summary: "商品a八折", ruleIds: ["discount"] });
    const options = async () => [{ id: "a", label: "商品a" }];
    const ownerDraft = await previewRequestSuccessor(f.ownerActor, { parentId: first.id, key: randomUUID(), selectedOptionId: "other", text: "你要哪个商品，a还是b？" }, summary, options);
    expect((await getServiceRequest(f.ownerActor, first.id)).status).toBe("pending");
    const second = await confirmRequestSuccessor(f.ownerActor, { id: ownerDraft.id, revision: 1 }) as { id: string };
    expect((await getServiceRequest(f.ownerActor, first.id)).status).toBe("disabled");
    const visitorDraft = await previewRequestSuccessor(f.context.actor, { parentId: second.id, key: randomUUID(), selectedOptionId: "a" }, summary, options);
    expect((await getServiceRequest(f.context.actor, second.id)).status).toBe("pending");
    const third = await confirmRequestSuccessor(f.context.actor, { id: visitorDraft.id, revision: 1 }) as { id: string };
    const history = await getPublicConversationHistory({ representativeSlug: f.rep.slug, audienceIdentityId: f.audience.id, audienceId: f.audienceId });
    const draftMessage = history.messages.find(m => m.serviceRequest?.preparationId === visitorDraft.id);
    const submittedMessage = history.messages.find(m => m.serviceRequest?.requestId === third.id);
    expect(draftMessage?.text).toContain("已确认并提交");
    expect(submittedMessage?.text).toContain("无需再次确认");
    expect(submittedMessage?.text).not.toContain("请审核");
    expect(submittedMessage?.text).not.toContain("访客申请商品a八折");
    expect((await getServiceRequest(f.context.actor, third.id)).content).toContain("访客申请商品a八折");
    const accepted = await resolveServiceRequest(f.ownerActor, third.id, "accepted", "", "accept");
    expect(accepted.parentId).toBe(second.id); expect(accepted.status).toBe("completed");
    await expect(resolveServiceRequest(f.ownerActor, first.id, "accepted")).rejects.toThrow("state_conflict");
  });
});
