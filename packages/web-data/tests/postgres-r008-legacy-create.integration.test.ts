import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/prisma";
import { executeServiceRequestOperation } from "../src/service-request-api";
import { executeConversationRequestOperation } from "../src/conversation-service-request-api";
import { prepareInitialRequestTool, editPreparation, publishConfirmedInitial } from "../src/service-request-preparations";
import { c008Fixture } from "./c008-postgres-fixture";

const enabled = process.env.DELEGATE_SERVICE_REQUEST_E2E === "1";
if (enabled) {
  const databaseUrl = process.env.DATABASE_URL ?? "";
  const target = URL.canParse(databaseUrl) ? new URL(databaseUrl) : null;
  if (!target || !["postgres:", "postgresql:"].includes(target.protocol)
    || !["localhost", "127.0.0.1"].includes(target.hostname) || !target.pathname.endsWith("_test")) {
    throw new Error("r008 legacy create regression requires a loopback PostgreSQL _test database.");
  }
}
afterAll(async () => { if (enabled) await prisma.$disconnect(); });

describe.skipIf(!enabled)("r008 legacy create retirement", () => {
  it("rejects a real ordinary source message without creating a batch or formal request", async () => {
    const f = await c008Fixture();
    expect(await prisma.serviceRequestPreparation.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
    await expect(executeServiceRequestOperation(f.context, { operation: "create",
      batch: { messageId: f.source.id, overflow: false, items: [f.item] } }))
      .rejects.toMatchObject({ code: "invalid_operation", status: 400 });
    expect(await prisma.serviceRequestBatch.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
    expect(await prisma.message.count({ where: { conversationId: f.context.conversationId } })).toBe(1);
  });

  it("still accepts explicit form submission through the new protocol and reuses its result", async () => {
    const f = await c008Fixture();
    const input = { actor: f.context.actor, context: f.context,
      summarize: async () => ({ content: "unused", summary: "unused", ruleIds: ["discount"] }), generateOptions: async () => [] };
    const value = { operation: "form", key: randomUUID(), items: [{ content: f.item.content, ruleIds: f.item.ruleIds, options: [] }] };
    const result = await executeConversationRequestOperation(input, value) as { results: Array<{ request: { id: string } }> };
    const replay = await executeConversationRequestOperation(input, value) as typeof result;
    expect(replay.results[0]!.request.id).toBe(result.results[0]!.request.id);
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(1);
    expect(await prisma.serviceRequestPreparation.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
  });

  it("keeps unconfirmed and stale drafts unpublished, then publishes the current confirmation once", async () => {
    const f = await c008Fixture();
    const draft = await prepareInitialRequestTool(f.context, f.source.id, { overflow: false, items: [f.item] });
    await expect(publishConfirmedInitial(f.context, draft.id, f.source.id)).rejects.toThrow("confirmation_required");
    const revised = await editPreparation(f.context.actor, { id: draft.id, revision: draft.revision,
      items: [{ content: f.item.content, options: [] }] });
    const input = { actor: f.context.actor, context: f.context,
      summarize: async () => ({ content: "unused", summary: "unused", ruleIds: ["discount"] }), generateOptions: async () => [] };
    await expect(executeConversationRequestOperation(input, { operation: "confirm", id: draft.id, revision: draft.revision }))
      .rejects.toThrow("revision_conflict");
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(0);
    const confirmed = await executeConversationRequestOperation(input, { operation: "confirm", id: revised.id, revision: revised.revision }) as { confirmationMessageId: string };
    await publishConfirmedInitial(f.context, revised.id, confirmed.confirmationMessageId);
    await publishConfirmedInitial(f.context, revised.id, confirmed.confirmationMessageId);
    expect(await prisma.serviceRequest.count({ where: { conversationId: f.context.conversationId } })).toBe(1);
  });
});
