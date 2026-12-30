import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import { createServiceRequestBatch, getServiceRequest, listServiceRequests } from "../src/service-requests";
import { serviceRequestPublicResult } from "../src/service-request-api";
import { c008Fixture, serviceRequestPostgresEnabled } from "./c008-postgres-fixture";
import { readWebServiceRequestContext, prepareWebServiceRequestContext, prepareInitialRequestTool, editPreparation, confirmInitialPreparation, publishConfirmedInitial, requestServiceHandoffs, beginRequestIntake, submitServiceRequestForm, previewRequestSuccessor, confirmRequestSuccessor, listPreparations } from "../src/service-request-preparations";
import { normalizeRequestOptions } from "../src/conversation-service-request-contract";
import { queryWorkflowRequests, executeConversationRequestOperation } from "../src/conversation-service-request-api";
import { acceptInboundConversationMessage, getPublicConversationHistory, getPublicGenerationRunSnapshot, redactConversationMessage, getConversationDetailSnapshot, listConversationInboxSnapshot } from "../src/conversation-platform";
const enabled = serviceRequestPostgresEnabled();
afterAll(async () => { if (enabled) await prisma.$disconnect(); });
const options = async () => [{ id: "a", label: "商品a" }];
const summarize = async () => ({ content: "Q: 商品a八折\n\nA: 哪个商品？\n\nQ: 商品a八折", summary: "商品a八折", ruleIds: ["discount"] });
describe.skipIf(!enabled)("c008 reviewed boundaries", () => {
  it("keeps a cross-browser answer private until it rejoins the original request chain", async () => {
    const f = await c008Fixture();
    const parent = (await submitServiceRequestForm(f.context, {
      key: randomUUID(), payload: { items: [{ ...f.item, options: [] }] },
    })).results[0]!.request;
    const questionDraft = await previewRequestSuccessor(f.ownerActor, {
      parentId: parent.id, text: "商品a需要多少件？", key: randomUUID(),
    }, summarize, options);
    const question = await confirmRequestSuccessor(f.ownerActor, questionDraft) as { id: string };

    const party = { representativeId: f.rep.id, audienceIdentityId: f.audience.id };
    const contact = await prisma.contact.create({ data: { ...party, sourceChannel: "web" } });
    const second = await prisma.conversation.create({ data: {
      ...party, contactId: contact.id, channel: "PRIVATE_CHAT", sourceChannel: "web", channelThreadId: randomUUID(),
    } });
    const episode = await prisma.conversationEpisode.create({ data: {
      conversationId: second.id, sequence: 1, representativeVersionId: f.version.id,
    } });
    await prisma.conversation.update({ where: { id: second.id }, data: { activeEpisodeId: episode.id } });
    const context = { ...f.context, conversationId: second.id, actor: { ...f.context.actor, contactId: contact.id } };
    const caller = { context, actor: context.actor, summarize, generateOptions: options };
    const preview = { operation: "preview", parentId: question.id, key: randomUUID(), text: "10件" };
    const answer = await executeConversationRequestOperation(caller, preview) as { id: string; revision: number };
    expect(await executeConversationRequestOperation(caller, preview)).toMatchObject({ id: answer.id });
    expect((await listPreparations(context)).some(row => row.id === answer.id)).toBe(true);
    expect((await listPreparations(f.context)).some(row => row.id === answer.id)).toBe(false);
    await expect(editPreparation(f.context.actor, { id: answer.id, revision: answer.revision, cancel: true })).rejects.toThrow("not_found");
    const result = await executeConversationRequestOperation(caller, {
      operation: "confirm", id: answer.id, revision: answer.revision,
    });
    expect(result).toMatchObject({ conversationId: f.context.conversationId, parentId: question.id });
  });

  // Includes two independent visitors, two approval chains and both owner inbox reads.
  it("previews and sends an answer for only the follow-up explicitly selected by the visitor", { timeout: 15_000 }, async () => {
    const f = await c008Fixture();
    const ownerQuestion = async (text: string) => {
      const parent = (await submitServiceRequestForm(f.context, { key: randomUUID(), payload: { items: [{ ...f.item, options: [] }] } })).results[0]!.request;
      const draft = await previewRequestSuccessor(f.ownerActor, { parentId: parent.id, text, key: randomUUID() }, summarize, options);
      return await confirmRequestSuccessor(f.ownerActor, { id: draft.id, revision: draft.revision }) as { id: string };
    };
    const chosen = await ownerQuestion("商品a需要多少件？");
    const other = await ownerQuestion("商品b需要多少件？");
    const visible = await queryWorkflowRequests(f.context.actor, new URLSearchParams({ status: "pending" }));
    expect(new Set(visible.items.map(item => item.id))).toEqual(new Set([chosen.id, other.id]));
    const reply = { parentId: chosen.id, text: "10件", key: randomUUID() };
    const outsider = await c008Fixture();
    await expect(previewRequestSuccessor(outsider.context.actor, reply, summarize, options)).rejects.toThrow("not_found");
    const draft = await previewRequestSuccessor(f.context.actor, reply, summarize, options);
    const conversationId = f.context.conversationId;
    const notice = await prisma.message.findFirstOrThrow({ where: { conversationId, clientMessageId: { startsWith: "service:draft:" + draft.id } } });
    expect(notice.text).not.toContain("商品a八折");
    // Reproduce the historical record format, which stored the full draft.
    const secretDraft = "补充后申请草稿待确认：尚未发送的访客补充内容";
    await prisma.message.update({ where: { id: notice.id }, data: { text: secretDraft } });
    const list = await listConversationInboxSnapshot(f.rep.slug, f.owner.id, f.owner.id);
    expect(list?.conversations[0]?.lastMessage).toContain("商品b需要多少件");
    const detail = await getConversationDetailSnapshot(f.rep.slug, conversationId, f.owner.id);
    expect(detail?.messages.some(m => m.id === notice.id)).toBe(false);
    const direct = await getConversationDetailSnapshot(f.rep.slug, conversationId, f.owner.id, undefined, notice.id);
    expect(direct?.messages).toEqual([]);
    expect((await listPreparations(f.context)).some(row => row.id === draft.id)).toBe(true);
    expect(await prisma.serviceRequest.count({ where: { parentId: { in: [chosen.id, other.id] } } })).toBe(0);
    expect(await confirmRequestSuccessor(f.context.actor, { id: draft.id, revision: draft.revision })).toMatchObject({ parentId: chosen.id });
    expect(await prisma.serviceRequest.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({ status: "pending" });
    expect(await prisma.serviceRequest.count({ where: { parentId: other.id } })).toBe(0);
  });

  it("checks parent scope in the database on draft insertion and rebinding", async () => {
    const local = await c008Fixture();
    const foreign = await c008Fixture();
    const submit = async (f: Awaited<ReturnType<typeof c008Fixture>>) => (await submitServiceRequestForm(f.context, {
      key: randomUUID(), payload: { items: [{ ...f.item, options: [] }] },
    })).results[0]!.request;
    const localParent = await submit(local);
    const foreignParent = await submit(foreign);
    const draft = await previewRequestSuccessor(local.ownerActor, {
      parentId: localParent.id, text: "哪个商品？", key: randomUUID(),
    }, summarize, options);
    const { id, reply: _reply, result: _result, ...fields } = draft;
    const error = "Preparation parent must belong to the same conversation";
    await expect(prisma.serviceRequestPreparation.create({ data: {
      ...fields, payload: draft.payload as Prisma.InputJsonObject, parentId: foreignParent.id, idempotencyKey: randomUUID(),
    } })).rejects.toThrow(error);
    await expect(prisma.serviceRequestPreparation.update({ where: { id }, data: { parentId: foreignParent.id } })).rejects.toThrow(error);
    await expect(prisma.serviceRequestPreparation.update({ where: { id }, data: { conversationId: foreignParent.conversationId } })).rejects.toThrow(error);
    expect(await prisma.serviceRequestPreparation.findUniqueOrThrow({ where: { id } })).toEqual(draft);
    expect(await confirmRequestSuccessor(local.ownerActor, { id, revision: draft.revision })).toMatchObject({ parentId: localParent.id });
  });

  it("rejects returning published and canceled preparations to active states", async () => {
    const f = await c008Fixture();
    const parent = (await submitServiceRequestForm(f.context, {
      key: randomUUID(), payload: { items: [{ ...f.item, options: [] }] },
    })).results[0]!.request;
    const draft = await previewRequestSuccessor(f.ownerActor, {
      parentId: parent.id, text: "哪个商品？", key: randomUUID(),
    }, summarize, options);
    const confirmation = { id: draft.id, revision: draft.revision };
    const published = await confirmRequestSuccessor(f.ownerActor, confirmation);
    const initial = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [f.item] });
    const canceled = await editPreparation(f.context.actor, { id: initial.id, revision: initial.revision, cancel: true });
    for (const [id, status] of [[draft.id, "published"], [canceled.id, "canceled"]] as const) {
      for (const active of ["draft", "clarifying"]) {
        await expect(prisma.serviceRequestPreparation.update({ where: { id }, data: { status: active } }))
          .rejects.toThrow("Terminal preparation cannot return to an active state");
      }
      expect(await prisma.serviceRequestPreparation.findUniqueOrThrow({ where: { id } })).toMatchObject({ status });
    }
    expect(await confirmRequestSuccessor(f.ownerActor, confirmation)).toEqual(JSON.parse(JSON.stringify(published)));
  });

  it("normalizes new form options while preserving old submission replay and actions", async () => {
    const f = await c008Fixture();
    const key = randomUUID();
    const choices = [{ id: "plain", label: "无法接受" }, { id: "condition", label: "无法接受周一，周二可以" }];
    const form = { operation: "form", key, items: [{ content: f.item.content, ruleIds: f.item.ruleIds, options: choices }] };
    const execute = (actor: typeof f.context.actor | typeof f.ownerActor, value: unknown) =>
      executeConversationRequestOperation({ actor, context: f.context, summarize, generateOptions: options }, value);
    const originalMessage = await acceptInboundConversationMessage({
      representativeSlug: f.rep.slug, conversationId: f.context.conversationId, text: f.item.content,
      channel: "web", clientMessageId: `request-form:${key}`, queueGeneration: false, sourceIdentityLinkId: f.context.sourceIdentityLinkId,
    });
    const oldOptions = [
      ...choices.map(choice => ({ ...choice, action: "complete" as const })),
      { id: "reject", label: "拒绝", action: "reject" as const },
      { id: "other", label: "其他", action: "other" as const },
    ];
    const prior = await createServiceRequestBatch(f.context, {
      messageId: originalMessage.message.id, overflow: false, items: [{ ...f.item, itemId: "1", summary: f.item.content }],
    }, undefined, { "1": oldOptions });
    const oldRequest = prior.results[0]!.request;
    expect(await execute(f.context.actor, form)).toMatchObject({ results: [{ request: { id: oldRequest.id, options: oldOptions } }] });
    await expect(execute(f.context.actor, { ...form, items: [{ ...form.items[0], options: choices.slice(1) }] })).rejects.toThrow("batch_manifest_conflict");

    const newRequest = (await execute(f.context.actor, { ...form, key: randomUUID() }) as typeof prior).results[0]!.request;
    expect(newRequest.options).toEqual(oldOptions.slice(1));
    expect(await execute(f.ownerActor, { operation: "select", id: oldRequest.id, selectedOptionId: "plain" })).toMatchObject({ status: "completed" });
    expect(await execute(f.ownerActor, { operation: "select", id: newRequest.id, selectedOptionId: "reject" })).toMatchObject({ status: "rejected" });
  });

  it("shows and publishes a single rejection for a reply draft saved before the repair", async () => {
    const f = await c008Fixture();
    const first = (await submitServiceRequestForm(f.context, { key: randomUUID(), payload: { items: [{ ...f.item, options: normalizeRequestOptions([]) }] } })).results[0]!.request;
    const preview = await previewRequestSuccessor(f.ownerActor, { parentId: first.id, key: randomUUID(), text: "哪个商品？" }, summarize, options);
    const item = (preview.payload as { items: Prisma.InputJsonObject[] }).items[0]!;
    const legacyOption = { id: "plain", label: "无法接受", action: "continue" };
    const draft = await prisma.serviceRequestPreparation.update({ where: { id: preview.id }, data: {
      payload: { items: [{ ...item, options: [legacyOption, ...item.options as Prisma.InputJsonArray] }] },
    } });
    const expected = { items: [{ options: item.options }] };
    expect(serviceRequestPublicResult(draft)).toMatchObject({ payload: expected });
    const published = await confirmRequestSuccessor(f.ownerActor, { id: draft.id, revision: draft.revision });
    expect(published).toMatchObject({ options: item.options });
  });

  it.each(["new", "saved before the repair"] as const)("inherits the parent category for a draft %s", async mode => {
    const f = await c008Fixture();
    const first = (await submitServiceRequestForm(f.context, { key: randomUUID(), payload: { items: [{ ...f.item, options: normalizeRequestOptions([]) }] } })).results[0]!.request;
    const ownerDraft = await previewRequestSuccessor(f.ownerActor, { parentId: first.id, key: randomUUID(), text: "哪个商品？" }, summarize, options);
    const question = await confirmRequestSuccessor(f.ownerActor, { id: ownerDraft.id, revision: ownerDraft.revision }) as { id: string };
    const input = { parentId: question.id, key: randomUUID(), selectedOptionId: "a", text: "周五到店" };
    const content = "Q: 商品a八折\n\nA: 哪个商品？\n\nQ: 申请商品a八折，周五到店。";
    const extraCategories = ["appointment", "discount", "scope"];
    const draft = await previewRequestSuccessor(f.context.actor, input, async () => ({ content, summary: "商品a八折", ruleIds: extraCategories }), options);
    if (mode === "new") {
      expect(draft.payload).toMatchObject({ items: [{ content, ruleIds: ["discount"] }] });
    } else {
      const item = (draft.payload as { items: Prisma.InputJsonObject[] }).items[0]!;
      await prisma.serviceRequestPreparation.update({ where: { id: draft.id }, data: { payload: { items: [{ ...item, ruleIds: extraCategories }] } } });
    }

    const confirmation = { id: draft.id, revision: draft.revision };
    const result = await confirmRequestSuccessor(f.context.actor, confirmation) as { id: string };
    expect(await confirmRequestSuccessor(f.context.actor, confirmation)).toEqual(JSON.parse(JSON.stringify(result)));
    expect(await prisma.serviceRequest.findUniqueOrThrow({ where: { id: result.id } })).toMatchObject({
      content, kind: "discount", ruleIds: ["discount"],
    });
    const rejected = await executeConversationRequestOperation({ actor: f.ownerActor, summarize, generateOptions: options },
      { operation: "select", id: result.id, selectedOptionId: "reject" });
    expect(rejected).toMatchObject({ status: "rejected" });
    expect(await prisma.serviceRequest.count({ where: { parentId: result.id } })).toBe(0);
  });

  it("returns only task status after its application reply was hidden from public history", async () => {
    const f = await c008Fixture();
    const accepted = await beginRequestIntake(f.context, { key: randomUUID(), text: f.item.content });
    const run = await prisma.generationRun.findUniqueOrThrow({ where: { id: accepted.runId! } });
    const question = "Synthetic private application details";
    const interaction = { version: 1, type: "clarification", question };
    const message = await prisma.message.create({ data: {
      conversationId: run.conversationId, episodeId: run.episodeId,
      senderType: "REPRESENTATIVE", deliveryStatus: "SENT", text: question, content: { serviceRequest: interaction },
    } });
    // The simulated web reply has already been sent. Finish its queue event
    // too so a later worker cannot retry the redacted test reply.
    await prisma.$transaction([
      prisma.generationRun.update({ where: { id: run.id }, data: { status: "COMPLETED", outputMessageId: message.id } }),
      prisma.outboxEvent.updateMany({
        where: { aggregateId: run.id, eventType: "generation.requested", status: { in: ["PENDING", "PROCESSING"] } },
        data: { status: "PROCESSED", processedAt: new Date() },
      }),
    ]);
    const principal = { representativeSlug: f.rep.slug, audienceIdentityId: f.audience.id, audienceId: f.audienceId };
    const read = { ...principal, runId: run.id };

    expect(await getPublicGenerationRunSnapshot(read)).toMatchObject({ status: "completed", message: { text: question, serviceRequest: interaction } });
    await redactConversationMessage({ representativeSlug: f.rep.slug, conversationId: run.conversationId, messageId: message.id });
    expect((await getPublicConversationHistory(principal)).messages.some(item => item.id === message.id)).toBe(false);
    expect(await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).toMatchObject({ content: { serviceRequest: interaction } });
    expect(await getPublicGenerationRunSnapshot({ ...read, allowDraftPreview: true })).toEqual({ id: run.id, status: "completed", statusOnly: true });
  });

  it("projects authorized visitor names on list and detail, with verified-account and empty-name fallbacks", async () => {
    const f = await c008Fixture();
    await prisma.contact.update({ where: { id: f.context.actor.contactId }, data: { displayName: "一二三四五六七八九" } });
    const content = "Q: 申请9折\n\nA: 最高95折\n\nQ: 重新申请95折";
    const row = (await submitServiceRequestForm(f.context, { key: randomUUID(), payload: { items: [{ ...f.item, content, options: normalizeRequestOptions([]) }] } })).results[0]!.request;
    const detail = await getServiceRequest(f.ownerActor, row.id);
    expect(detail.visitorName).toBe("一二三四五六七八");
    expect(detail.ownerName).toBe("c008 Syn");
    expect((await listServiceRequests(f.ownerActor, {})).items[0]!.visitorName).toBe(detail.visitorName);
    expect(serviceRequestPublicResult(detail)).toMatchObject({ content, displayContent: content });
    await prisma.contact.update({ where: { id: f.context.actor.contactId }, data: { displayName: "Web visitor" } });
    await prisma.authIdentity.updateMany({ where: { accountId: f.account.id }, data: { displayName: "小林" } });
    expect((await getServiceRequest(f.ownerActor, row.id)).visitorName).toBe("小林");
    await prisma.authIdentity.updateMany({ where: { accountId: f.account.id }, data: { displayName: null } });
    expect((await getServiceRequest(f.ownerActor, row.id)).visitorName).toBe("访客");
  });
  it("does not expire legacy drafts and preserves ten custom choices through edit and publication", async () => {
    const f = await c008Fixture();
    const choices = Array.from({ length: 10 }, (_, i) => ({ id: `day-${i}`, label: `时间${i}` }));
    const draft = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [{ ...f.item, options: choices }] });
    expect(draft.expiresAt).toBeNull();
    await prisma.serviceRequestPreparation.update({ where: { id: draft.id }, data: { expiresAt: new Date(0) } });
    const revised = await editPreparation(f.context.actor, { id: draft.id, revision: draft.revision, items: [{ content: f.item.content, options: choices }] });
    const confirmed = await confirmInitialPreparation(f.context, { id: draft.id, revision: revised.revision });
    const result = await publishConfirmedInitial(f.context, draft.id, confirmed.confirmationMessageId!) as { results: Array<{ request: { id: string } }> };
    const row = await executeConversationRequestOperation({ actor: f.ownerActor, summarize, generateOptions: options }, { operation: "select", id: result.results[0]!.request.id, selectedOptionId: "day-0" }) as { status: string; reply: unknown };
    expect(row).toMatchObject({ status: "completed", reply: { action: "completed", selectedOptionLabel: "时间0" } });
    const anotherSource = await prisma.message.create({ data: { conversationId: f.context.conversationId, senderType: "AUDIENCE", text: "另一个草稿" } });
    const another = await prepareInitialRequestTool(f.context, anotherSource.id, { overflow: false, items: [f.item] });
    await prisma.serviceRequestPreparation.update({ where: { id: another.id }, data: { expiresAt: new Date(0) } });
    expect((await editPreparation(f.context.actor, { id: another.id, revision: another.revision, cancel: true })).status).toBe("canceled");
  });
  it("polls an existing or empty visitor context without any activity or episode writes", async () => {
    const f = await c008Fixture();
    const before = await prisma.conversation.findUniqueOrThrow({ where: { id: f.context.conversationId } });
    const episodes = await prisma.conversationEpisode.count({ where: { conversationId: before.id } });
    const found = await readWebServiceRequestContext({ slug: f.rep.slug, audienceId: f.audienceId, audienceIdentityId: f.audience.id });
    expect(found?.conversationId).toBe(before.id);
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: before.id } })).lastMessageAt).toEqual(before.lastMessageAt);
    expect(await prisma.conversationEpisode.count({ where: { conversationId: before.id } })).toBe(episodes);
    const missing = await readWebServiceRequestContext({ slug: f.rep.slug, audienceId: randomUUID(), audienceIdentityId: f.audience.id });
    expect(missing).toBeNull();
    expect(await prisma.conversation.count({ where: { representativeId: f.rep.id } })).toBe(1);
  });
  it("atomically enters human waiting, retains drafts, and publishes explicit confirmation without restarting AI", async () => {
    const f = await c008Fixture();
    await prisma.representative.update({ where: { id: f.rep.id }, data: { humanInLoop: true, handoffAccessMode: "FREE" } });
    const draft = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [f.item] });
    const waiting = await requestServiceHandoffs(f.context, f.source.id, { overflow: false, items: [{ ...f.item, ruleIds: ["human"] }] });
    expect(waiting.results[0]).toMatchObject({ status: "created" });
    expect(await prisma.conversation.findUniqueOrThrow({ where: { id: f.context.conversationId } })).toMatchObject({ state: "NEEDS_HUMAN" });
    expect(await prisma.conversationEpisode.findUniqueOrThrow({ where: { id: (await prisma.conversation.findUniqueOrThrow({ where: { id: f.context.conversationId } })).activeEpisodeId! } })).toMatchObject({ status: "NEEDS_HUMAN" });
    const inbound = await beginRequestIntake(f.context, { key: randomUUID(), text: "等人工回复" });
    expect(inbound).toMatchObject({ runId: null, heldForOperator: true });
    const published = await confirmInitialPreparation(f.context, { id: draft.id, revision: draft.revision, text: "确认" });
    expect(published.status).toBe("published");
    expect(await prisma.generationRun.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(1);
    expect((await confirmInitialPreparation(f.context, { id: draft.id, revision: draft.revision })).id).toBe(draft.id);
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: f.context.conversationId } })).state).toBe("NEEDS_HUMAN");
  });
  it("lets a queued confirmation be explicitly recovered after handoff without an immortal pending control", async () => {
    const f = await c008Fixture();
    await prisma.representative.update({ where: { id: f.rep.id }, data: { humanInLoop: true, handoffAccessMode: "FREE" } });
    const draft = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [f.item] });
    await confirmInitialPreparation(f.context, { id: draft.id, revision: 1 });
    await requestServiceHandoffs(f.context, f.source.id, { overflow: false, items: [{ ...f.item, ruleIds: ["human"] }] });
    expect((await listPreparations(f.context)).find(p => p.id === draft.id)).toMatchObject({ publicationState: "failed" });
    const payload = draft.payload as unknown as { items: Array<{ content: string; options: Array<{ id: string; label: string }> }> };
    const rechecked = await editPreparation(f.context.actor, { id: draft.id, revision: 1, items: payload.items });
    expect((await confirmInitialPreparation(f.context, { id: draft.id, revision: rechecked.revision })).status).toBe("published");
  });
  it("continues old chains after the actual published-version episode advance and permits visitor refusal", async () => {
    const f = await c008Fixture();
    const first = (await submitServiceRequestForm(f.context, { key: randomUUID(), payload: { items: [{ ...f.item, options: normalizeRequestOptions([{ id: "yes", label: "同意" }]) }] } })).results[0]!.request;
    const ownerDraft = await previewRequestSuccessor(f.ownerActor, { parentId: first.id, key: randomUUID(), selectedOptionId: "other", text: "哪个商品？" }, summarize, options);
    const question = await confirmRequestSuccessor(f.ownerActor, { id: ownerDraft.id, revision: 1 }) as { id: string };
    const conversation = await prisma.conversation.findUniqueOrThrow({ where: { id: f.context.conversationId } });
    await prisma.conversationEpisode.update({ where: { id: conversation.activeEpisodeId! }, data: { status: "WAITING_USER" } });
    const v2 = await prisma.representativeVersion.create({ data: { representativeId: f.rep.id, versionNumber: 2, status: "PUBLISHED", snapshot: { knowledge: { serviceBoundaries: { version: 1, boundaries: ["appointment", "discount", "scope", "dispute", "human"].map(id => ({ id, request: "", action: id === "discount" || id === "dispute" ? "decline" : id === "human" ? "handoff" : "approve" })) } } } } });
    await prisma.representative.update({ where: { id: f.rep.id }, data: { activeVersionId: v2.id } });
    await acceptInboundConversationMessage({ representativeSlug: f.rep.slug, conversationId: f.context.conversationId, text: "新会话咨询", clientMessageId: randomUUID(), channel: "web", queueGeneration: false, sourceIdentityLinkId: f.context.sourceIdentityLinkId });
    const current = await prepareWebServiceRequestContext({ slug: f.rep.slug, audienceId: f.audienceId, audienceIdentityId: f.audience.id });
    expect(current.representativeVersionId).toBe(v2.id);
    const answer = await previewRequestSuccessor(f.context.actor, { parentId: question.id, key: randomUUID(), selectedOptionId: "a" }, summarize, options);
    const latest = await confirmRequestSuccessor(f.context.actor, { id: answer.id, revision: 1 }) as { id: string; representativeVersionId: string };
    expect(latest.representativeVersionId).toBe(f.version.id);
    const follow = await previewRequestSuccessor(f.ownerActor, { parentId: latest.id, key: randomUUID(), selectedOptionId: "other", text: "是否接受95折？" }, summarize, options);
    const followRequest = await confirmRequestSuccessor(f.ownerActor, { id: follow.id, revision: 1 }) as { id: string };
    const refused = await executeConversationRequestOperation({ actor: f.context.actor, summarize, generateOptions: options }, { operation: "select", id: followRequest.id, selectedOptionId: "reject" }) as { status: string };
    expect(refused.status).toBe("rejected");
    expect(await prisma.serviceRequest.count({ where: { parentId: followRequest.id } })).toBe(0);
    await expect(submitServiceRequestForm({ ...f.context, representativeVersionId: v2.id }, { key: randomUUID(), payload: { items: [{ ...f.item, options: [] }] } })).rejects.toThrow("request_not_permitted");
  });
  it("provides cursor access to all history, latest-first pages, and target neighbors without granting outsiders access", async () => {
    const f = await c008Fixture();
    const base = { ownerId: f.owner.id, representativeId: f.rep.id, conversationId: f.context.conversationId, contactId: f.context.actor.contactId, audienceIdentityId: f.audience.id, representativeVersionId: f.version.id, direction: "visitor_to_owner", kind: "discount", content: "申请", summary: "申请", ruleIds: ["discount"], options: normalizeRequestOptions([]), payloadHash: "test" };
    await prisma.serviceRequest.createMany({ data: Array.from({ length: 102 }, (_, i) => ({ ...base, id: `review-${randomUUID()}`, idempotencyKey: String(i), createdAt: new Date(Date.now() - 2000 + i) })) });
    const page = await queryWorkflowRequests(f.ownerActor, new URLSearchParams());
    expect(page.items).toHaveLength(100); expect(page.nextCursor).toBeTruthy();
    const rest = await queryWorkflowRequests(f.ownerActor, new URLSearchParams({ cursor: page.nextCursor! }));
    expect(rest.items).toHaveLength(2); expect(rest.nextCursor).toBeNull();
    expect(new Set([...page.items, ...rest.items].map(r => r.id)).size).toBe(102);
    const oldest = rest.items.at(-1)!;
    const draft = await previewRequestSuccessor(f.ownerActor, { parentId: oldest.id, key: randomUUID(), selectedOptionId: "other", text: "需要补问" }, summarize, options);
    const child = await confirmRequestSuccessor(f.ownerActor, { id: draft.id, revision: 1 }) as { id: string };
    expect((await queryWorkflowRequests(f.ownerActor, new URLSearchParams({ id: child.id }))).items.map(r => r.id)).toEqual([oldest.id, child.id]);
    const outsider = await c008Fixture();
    await expect(queryWorkflowRequests(outsider.ownerActor, new URLSearchParams({ id: child.id }))).rejects.toThrow("not_found");
  });
});
