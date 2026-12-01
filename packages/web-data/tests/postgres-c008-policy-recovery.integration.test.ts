import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import { c008Fixture } from "./c008-postgres-fixture";
import { submitServiceRequestForm, prepareInitialRequestTool, editPreparation, confirmInitialPreparation, publishConfirmedInitial,
  answerClarification, retryClarification, listPreparations, serviceRequestMessageBinding } from "../src/service-request-preparations";
import { serviceRequestPublicResult } from "../src/service-request-api";
const target = new URL(process.env.DATABASE_URL ?? "postgresql://invalid/none");
const enabled = process.env.DELEGATE_SERVICE_REQUEST_E2E === "1" && ["localhost", "127.0.0.1"].includes(target.hostname) && target.pathname.endsWith("_test");
type Fixture = Awaited<ReturnType<typeof c008Fixture>>;
async function publish(f: Fixture, action: "approve" | "decline") {
  const version = await prisma.representativeVersion.create({ data: { representativeId: f.rep.id, versionNumber: 2, status: "PUBLISHED",
    snapshot: { knowledge: { serviceBoundaries: { version: 1, boundaries: ["appointment", "discount", "scope", "dispute", "human"].map(id => ({ id, request: "", action: id === "discount" ? action : "approve" })) } } } } });
  await prisma.representative.update({ where: { id: f.rep.id }, data: { activeVersionId: version.id } });
  return version;
}
const payload = (f: Fixture) => ({ items: [{ ...f.item, options: [{ id: "yes", label: "同意", action: "complete" as const }] }] });
async function clarification() {
  const f = await c008Fixture();
  const p = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [f.item], question: "商品a还是b？", choices: [{ id: "a", label: "商品a" }] });
  const answer = await answerClarification(f.context, { id: p.id, revision: p.revision, selectedOptionId: "a", key: randomUUID() });
  const row = await prisma.serviceRequestPreparation.findUniqueOrThrow({ where: { id: p.id } });
  return { f, row, answer };
}
afterAll(async () => { if (enabled) await prisma.$disconnect(); });
describe.skipIf(!enabled)("c008 current policy and clarification recovery", () => {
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
    const { f, row, answer } = await clarification();
    expect((await listPreparations(f.context))[0]).toMatchObject({ clarificationState: "pending" });
    await expect(retryClarification(f.context, { id: row.id, revision: row.revision })).rejects.toThrow("clarification_in_progress");
    await prisma.generationRun.updateMany({ where: { inputMessageId: answer.messageId }, data: { status, completedAt: new Date() } });
    expect((await listPreparations(f.context))[0]).toMatchObject({ clarificationState: "failed" });
    const [a, b] = await Promise.all([retryClarification(f.context, { id: row.id, revision: row.revision }), retryClarification(f.context, { id: row.id, revision: row.revision })]);
    expect(a).toEqual(b); expect(a.revision).toBe(row.revision + 1);
    expect((a.payload as { answers: unknown }).answers).toEqual((row.payload as { answers: unknown }).answers);
    expect(await prisma.generationRun.count({ where: { conversationId: f.context.conversationId } })).toBe(2);
    expect((await listPreparations(f.context))[0]).toMatchObject({ clarificationState: "pending" });
    await expect(serviceRequestMessageBinding(f.context, answer.messageId)).rejects.toThrow("revision_conflict");
    expect(JSON.stringify(serviceRequestPublicResult(a))).not.toContain("answerMessageId");
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
    const outsider = await c008Fixture();
    await expect(retryClarification(outsider.context, { id: row.id, revision: a.revision })).rejects.toThrow("not_found");
    await editPreparation(f.context.actor, { id: row.id, revision: a.revision, cancel: true });
    await expect(retryClarification(f.context, { id: row.id, revision: row.revision })).rejects.toThrow("preparation_state_conflict");
  });
  it("recovers legacy answer bindings and holds during human control", async () => {
    const { f, row, answer } = await clarification();
    const { answerMessageId: _, ...legacy } = row.payload as Record<string, unknown>;
    await prisma.serviceRequestPreparation.update({ where: { id: row.id }, data: { payload: legacy as Prisma.InputJsonObject } });
    await prisma.generationRun.updateMany({ where: { inputMessageId: answer.messageId }, data: { status: "FAILED" } });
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
});
