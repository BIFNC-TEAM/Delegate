import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, it, expect, vi } from "vitest";
import { prisma } from "../src/prisma";
import { acceptInboundConversationMessage, claimNextGenerationWorkItem, queueClarificationRetryInTransaction,
  setConversationResolution } from "../src/conversation-platform";
import { createPublishedInstructions, previewInstructions, confirmInstructions } from "../src/workspace/activation";
import { currentExecution, readExecution } from "../src/workspace/history";
import { edit, setup, newChat } from "./workspace-activation-fixture";

// Inject loss on reads only. The original immutable row and all database guards
// remain intact. Reconnecting the reader cannot itself enqueue any work.
const fault = vi.hoisted(() => ({ snapshotId: "" }));
vi.mock("../src/prisma", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/prisma")>();
  const prisma = actual.prisma.$extends({
    query: { workspaceSnapshot: { async findFirst({ args, query }) {
      const row = await query(args);
      if (row && row.id === fault.snapshotId) return { ...row, content: { ...row.content as object, segments: null } };
      return row;
    } } },
  });
  return { ...actual, prisma };
});

// Worker eligibility uses the database clock. Check the exact pending
// event before making a single claim, without retrying failed dispatches.
async function awaitScheduledEvent(runId: string) {
  await expect.poll(async () => prisma.$queryRaw`
    SELECT status, "attemptCount", "availableAt" <= NOW() AS due
    FROM "OutboxEvent"
    WHERE "aggregateId" = ${runId} AND "eventType" = 'generation.workspace.requested'
  `, { timeout: 1000, interval: 10 }).toEqual([{ status: "PENDING", attemptCount: 0, due: true }]);
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
describe.runIf(process.env.DELEGATE_WORKSPACE_PG_TEST === "1" && process.env.DELEGATE_WORKSPACE_RECOVERY === "1")("recovery of pinned runs", () => {
  afterEach(() => { fault.snapshotId = ""; });

  it("never dispatches an unreadable run or silently retries it against a newer snapshot", async () => {
    const t = await setup("[开]\n# Tone\nS1");
    const input = await newChat(t);
    const { conversationId, representativeSlug } = input;
    const start = await acceptInboundConversationMessage({ ...input, queueGeneration: false });
    const episodeId = start.message.episodeId!;
    const change = async (marker: string) => {
      await edit(t, "representative", "[开]\n# Tone\n" + marker);
      const plan = await prisma.$transaction(tx => previewInstructions(tx, t, { mode: "personal" }));
      return prisma.$transaction(tx => confirmInstructions(tx, t, { operationId: randomUUID(), previewId: plan.previewId }));
    };
    const second = await change("S2");
    const request = { ...input, clientMessageId: randomUUID(), text: "Second" };
    const queued = (await acceptInboundConversationMessage(request)).run!;
    expect(queued.workspaceSnapshotId).toBe(second.snapshotId);
    const preparationId = randomUUID();
    const message = await prisma.message.update({ where: { id: queued.inputMessageId },
      data: { content: { serviceRequest: { version: 1, type: "clarification_answer", revision: 1, preparationId } } } });
    const retry = () => prisma.$transaction(tx => queueClarificationRetryInTransaction(tx, { representativeSlug }, message,
      { preparationId, revision: 2, answerMessageId: message.id }));
    const reference = { ...t, snapshotId: second.snapshotId };
    const original = digest(await readExecution(prisma, reference));
    const latest = await change("S3");
    const queue = () => prisma.generationRun.count({ where: { conversationId } });
    const oldEvent = await prisma.outboxEvent.findFirstOrThrow({ where: { aggregateId: queued.id } });
    await awaitScheduledEvent(queued.id);
    fault.snapshotId = second.snapshotId;
    expect(await claimNextGenerationWorkItem()).toBeNull();
    expect(await prisma.generationRun.findUnique({ where: { id: queued.id } })).toMatchObject({
      status: "FAILED", errorCode: "representative_version_context_mismatch" });
    expect(await prisma.outboxEvent.findUnique({ where: { id: oldEvent.id } })).toMatchObject({ status: "DEAD_LETTER" });
    await prisma.conversationEpisode.update({ where: { id: episodeId }, data: { status: "FAILED" } });
    await expect(retry()).rejects.toThrow("Invalid workspace snapshot");
    expect(await queue()).toBe(1);
    expect((await prisma.conversationEpisode.findUniqueOrThrow({ where: { id: episodeId } })).status).toBe("FAILED");
    fault.snapshotId = "";
    expect(digest(await readExecution(prisma, reference))).toBe(original);
    expect(await claimNextGenerationWorkItem()).toBeNull();
    expect((await acceptInboundConversationMessage(request)).replayed).toBe(true);
    expect(await queue()).toBe(1);
    const retried = (await retry()).run!;
    expect(retried).toMatchObject({ episodeId, workspaceSnapshotId: second.snapshotId });
    await awaitScheduledEvent(retried.id);
    expect(await claimNextGenerationWorkItem()).toMatchObject({ runId: retried.id,
      workspaceExecution: { snapshotId: second.snapshotId, prompt: expect.stringContaining("S2") } });
    const independent = await acceptInboundConversationMessage({ ...input, text: "Independent", clientMessageId: randomUUID() });
    expect(independent.run).toMatchObject({ episodeId, workspaceSnapshotId: latest.snapshotId });
  });

  it("keeps archived and failed episodes on their version until valid resolution and a new question", async () => {
    const t = await setup("[开]\n# Tone\nOld");
    const input = await newChat(t);
    const { conversationId, representativeSlug } = input;
    const original = await currentExecution(prisma, t);
    const start = await acceptInboundConversationMessage({ ...input, queueGeneration: false });
    const id = start.message.episodeId!;
    const version = await prisma.representativeVersion.create({ data: {
      representativeId: t.representativeId, versionNumber: 6, snapshot: { skills: [] }, status: "PUBLISHED",
    } });
    await edit(t, "representative", "[开]\n# Tone\nNew");
    const next = { ...t, versionId: version.id };
    await prisma.$transaction(async tx => {
      await tx.representative.update({ where: { id: t.representativeId }, data: { activeVersionId: version.id } });
      await createPublishedInstructions(tx, next);
    });
    const latest = await currentExecution(prisma, next);
    fault.snapshotId = original.snapshotId;
    const transition = (resolved: boolean) => setConversationResolution({ conversationId, representativeSlug,
      operatorId: t.ownerId, resolved });
    const send = () => acceptInboundConversationMessage({ ...input, clientMessageId: randomUUID() });
    const queue = () => prisma.generationRun.count({ where: { conversationId } });
    await prisma.conversationEpisode.update({ where: { id }, data: { status: "ARCHIVED" } });
    await expect(transition(true)).rejects.toThrow("cannot transition from archived to resolved");
    await expect(send()).rejects.toThrow("Invalid workspace snapshot");
    expect(await queue()).toBe(0);
    await transition(false);
    await prisma.conversationEpisode.update({ where: { id }, data: { status: "FAILED" } });
    await expect(send()).rejects.toThrow("Invalid workspace snapshot");
    await transition(true);
    expect(await queue()).toBe(0);
    expect(await prisma.message.count({ where: { conversationId } })).toBe(1);
    const fresh = (await send()).run!;
    expect(fresh.episodeId).not.toBe(id);
    expect(fresh).toMatchObject({ representativeVersionId: version.id, workspaceSnapshotId: latest.snapshotId });
    expect(await queue()).toBe(1);
  });
});
