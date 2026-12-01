import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import { c008Fixture } from "./c008-postgres-fixture";
import { requestServiceHandoffs, readWebServiceRequestContext, prepareWebServiceRequestContext, submitServiceRequestForm, prepareInitialRequestTool, answerClarification, getPreparation, previewRequestSuccessor, confirmRequestSuccessor } from "../src/service-request-preparations";
import { createServiceRequestBatch, getServiceRequest } from "../src/service-requests";
import { executeConversationRequestOperation } from "../src/conversation-service-request-api";
const target = new URL(process.env.DATABASE_URL ?? "postgresql://invalid/none");
const enabled = process.env.DELEGATE_SERVICE_REQUEST_E2E === "1" && ["localhost", "127.0.0.1"].includes(target.hostname) && target.pathname.endsWith("_test");
afterAll(async () => { if (enabled) await prisma.$disconnect(); });
const summary = async () => ({ content: "商品a八折", summary: "商品a八折", ruleIds: ["discount"] });
const options = async () => [{ id: "a", label: "商品a" }];
describe.skipIf(!enabled)("c008 remaining task acceptance", () => {
  it("retains a committed approval application when the separate handoff operation fails", async () => {
    const f = await c008Fixture();
    const submitted = await submitServiceRequestForm(f.context, { key: randomUUID(), payload: { items: [{ ...f.item, options: [] }] } });
    await expect(requestServiceHandoffs(f.context, f.source.id, { overflow: false, items: [f.item] })).rejects.toThrow("handoff_not_permitted");
    expect((await getServiceRequest(f.context.actor, submitted.results[0]!.request.id)).status).toBe("pending");
    expect(await prisma.handoffRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
  });
  it("retains a committed handoff when a separate approval batch exceeds its limit", async () => {
    const f = await c008Fixture();
    await prisma.representative.update({ where: { id: f.rep.id }, data: { humanInLoop: true, handoffAccessMode: "FREE" } });
    await requestServiceHandoffs(f.context, f.source.id, { overflow: false, items: [{ ...f.item, ruleIds: ["human"] }] });
    await expect(createServiceRequestBatch(f.context, { messageId: f.source.id, overflow: true, items: [f.item] })).rejects.toThrow("too_many_requests");
    expect(await prisma.handoffRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(1);
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: f.context.conversationId } })).state).toBe("NEEDS_HUMAN");
  });
  it.each([false, true])("prepares a first form for an empty/no conversation visitor (remove=%s)", async remove => {
    const f = await c008Fixture();
    // Only this test's fresh, empty fixture is removed to exercise first use.
    await prisma.message.delete({ where: { id: f.source.id } });
    if (remove) {
      await prisma.conversation.update({ where: { id: f.context.conversationId }, data: { activeEpisodeId: null } });
      await prisma.conversationEpisode.deleteMany({ where: { conversationId: f.context.conversationId } });
      await prisma.conversationChannelBinding.deleteMany({ where: { conversationId: f.context.conversationId } });
      await prisma.conversation.delete({ where: { id: f.context.conversationId } });
      expect(await readWebServiceRequestContext({ slug: f.rep.slug, audienceId: f.audienceId, audienceIdentityId: f.audience.id })).toBeNull();
    }
    const context = { ...await prepareWebServiceRequestContext({ slug: f.rep.slug, audienceId: f.audienceId, audienceIdentityId: f.audience.id }), sourceIdentityLinkId: f.context.sourceIdentityLinkId };
    const key = randomUUID(), payload = { items: [{ ...f.item, options: [] }] };
    const [a, concurrent] = await Promise.all([submitServiceRequestForm(context, { key, payload }), submitServiceRequestForm(context, { key, payload })]);
    expect(a.results[0]!.request.id).toBe(concurrent.results[0]!.request.id);
    const before = await prisma.conversation.findUniqueOrThrow({ where: { id: context.conversationId } });
    const b = await submitServiceRequestForm(context, { key, payload });
    expect(a.results[0]!.request.id).toBe(b.results[0]!.request.id);
    expect(await prisma.message.count({ where: { conversationId: context.conversationId, senderType: "AUDIENCE" } })).toBe(1);
    expect(await prisma.generationRun.count({ where: { conversationId: context.conversationId } })).toBe(0);
    expect((await prisma.conversation.findUniqueOrThrow({ where: { id: context.conversationId } })).unreadCount).toBe(before.unreadCount);
  });
  it("rolls back an actual mid-batch failure after the first application was inserted", async () => {
    const f = await c008Fixture(); let inserts = 0;
    await expect(prisma.$transaction(async tx => {
      const proxy = new Proxy(tx, { get(target, key) {
        if (key !== "serviceRequest") return Reflect.get(target, key);
        return new Proxy(target.serviceRequest, { get(model, method) {
          if (method !== "upsert") return Reflect.get(model, method);
          return async (...args: Parameters<typeof model.upsert>) => {
            if (++inserts === 2) throw new Error("synthetic_second_insert_failure");
            return model.upsert(...args);
          };
        } });
      } });
      await createServiceRequestBatch(f.context, { messageId: f.source.id, overflow: false, items: [f.item, { ...f.item, itemId: "2" }] }, proxy);
    })).rejects.toThrow("synthetic_second_insert_failure");
    expect(inserts).toBe(2);
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
    expect(await prisma.serviceRequestBatch.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
    expect(await prisma.message.count({ where: { conversationId: f.context.conversationId } })).toBe(1);
  });
  it("binds multiple clarification answers independently and rejects forged action/identity fields", async () => {
    const f = await c008Fixture();
    const first = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [f.item], question: "哪个商品？" });
    const source = await prisma.message.create({ data: { conversationId: f.context.conversationId, senderType: "AUDIENCE", text: "另一申请" } });
    const second = await prepareInitialRequestTool(f.context, source.id, { overflow: false, items: [f.item], question: "哪一天？" });
    const key = randomUUID();
    const reply = { id: first.id, revision: first.revision, key, text: "商品a" };
    const [accepted, replay] = await Promise.all([answerClarification(f.context, reply), answerClarification(f.context, reply)]);
    expect(accepted.messageId).toBe(replay.messageId);
    await expect(answerClarification(f.context, { ...reply, text: "商品b" })).rejects.toThrow("idempotency_conflict");
    expect((await getPreparation(f.context.actor, second.id)).revision).toBe(second.revision);
    const secondReply = await answerClarification(f.context, { id: second.id, revision: second.revision, key, text: "周一" });
    expect(secondReply.messageId).not.toBe(accepted.messageId);
    expect((await prisma.message.findUniqueOrThrow({ where: { id: accepted.messageId } })).content).toMatchObject({ serviceRequest: { preparationId: first.id } });
    const before = await prisma.message.count({ where: { conversationId: f.context.conversationId } });
    await expect(executeConversationRequestOperation({ actor: f.context.actor, context: f.context, summarize: summary, generateOptions: options }, { operation: "form", key: randomUUID(), audienceIdentityId: "forged", items: [] })).rejects.toThrow("invalid_operation");
    expect(await prisma.message.count({ where: { conversationId: f.context.conversationId } })).toBe(before);
  });
  it("keeps the parent actionable on canceled/failed previews and prevents rebindings or editing formal records", async () => {
    const f = await c008Fixture();
    const original = (await submitServiceRequestForm(f.context, { key: randomUUID(), payload: { items: [{ ...f.item, options: [] }] } })).results[0]!.request;
    await expect(previewRequestSuccessor(f.ownerActor, { parentId: original.id, key: randomUUID(), selectedOptionId: "other", text: "哪个商品？" }, summary, async () => { throw new Error("synthetic_model_failure"); })).rejects.toThrow("synthetic_model_failure");
    expect((await getServiceRequest(f.ownerActor, original.id)).status).toBe("pending");
    const preview = await previewRequestSuccessor(f.ownerActor, { parentId: original.id, key: randomUUID(), selectedOptionId: "other", text: "哪个商品？" }, summary, options);
    const execute = (value: unknown) => executeConversationRequestOperation({ actor: f.ownerActor, summarize: summary, generateOptions: options }, value);
    await expect(execute({ operation: "edit", id: preview.id, revision: preview.revision, parentId: "forged", items: [] })).rejects.toThrow("invalid_operation");
    await execute({ operation: "cancel", id: preview.id, revision: preview.revision });
    await expect(confirmRequestSuccessor(f.ownerActor, { id: preview.id, revision: preview.revision })).rejects.toThrow();
    expect((await getServiceRequest(f.ownerActor, original.id)).status).toBe("pending");
    await expect(execute({ operation: "edit", id: original.id, revision: 1, items: [{ content: "rewrite", options: [] }] })).rejects.toThrow("not_found");
  });
});
