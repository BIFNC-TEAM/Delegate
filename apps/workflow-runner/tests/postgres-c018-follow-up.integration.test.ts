import { afterAll, describe, expect, it } from "vitest";
import { c008Fixture, serviceRequestPostgresEnabled } from "../../../packages/web-data/tests/c008-postgres-fixture";
import { prisma as data } from "../../../packages/web-data/src/prisma";
import { schedulePublishedWebHandoffReview } from "../../../packages/web-data/src/service-request-preparations";
import { prisma } from "../src/prisma";
import { processWorkflowRunById, runWorkflowTick } from "../src/runner";

// The local runner claims a global queue. Use its own freshly migrated database.
const enabled = serviceRequestPostgresEnabled() && new URL(process.env.DATABASE_URL!).pathname === "/c018_reminders_test";
afterAll(async () => { if (enabled) await Promise.all([prisma.$disconnect(), data.$disconnect()]); });

describe.skipIf(!enabled)("C018 published handoff reminders", () => {
  it("records only one audit when a due timer and a retry overlap", async () => {
    const jobs = [];
    const conversationIds: string[] = [];
    for (const state of ["due", "withdrawn", "handled", "canceled"] as const) {
      const { rep, context } = await c008Fixture();
      const conversationId = context.conversationId;
      conversationIds.push(conversationId);
      const conversation = await prisma.conversation.findUniqueOrThrow({
        where: { id: conversationId }, include: { representative: { select: { slug: true } } },
      });
      const createdAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
      const request = await prisma.handoffRequest.create({ data: {
        representativeId: rep.id, contactId: conversation.contactId, conversationId, episodeId: conversation.activeEpisodeId,
        reason: state, summary: "等待接待", recommendedOwnerAction: "联系", createdAt,
      } });
      await prisma.$transaction(tx => schedulePublishedWebHandoffReview(tx, conversation, request, {
        conversation: { handoffWindowHours: 1 },
      }));
      const job = await prisma.workflowRun.findUniqueOrThrow({ where: { dedupeKey: "handoff_follow_up:" + request.id } });
      if (state === "withdrawn") await prisma.handoffRequest.update({ where: { id: request.id }, data: { status: "CLOSED" } });
      if (state === "handled") await prisma.handoffRequest.update({ where: { id: request.id }, data: { inboxCompleted: true } });
      if (state === "canceled") await prisma.workflowRun.update({ where: { id: job.id }, data: { status: "CANCELED", cancelRequestedAt: new Date() } });
      jobs.push(job);
    }
    await Promise.all([runWorkflowTick(), ...jobs.map(job => processWorkflowRunById(job.id))]);
    for (const job of jobs) await processWorkflowRunById(job.id);
    const reminders = await prisma.eventAudit.findMany({
      where: { conversationId: { in: conversationIds }, payload: { path: ["action"], equals: "owner_follow_up_due" } },
      select: { payload: true },
    });
    expect(reminders).toMatchObject([{ payload: {
      workflowRunId: jobs[0]!.id, handoffId: jobs[0]!.handoffRequestId, action: "owner_follow_up_due",
    } }]);
    expect(await prisma.message.count({ where: { conversationId: { in: conversationIds }, senderType: "SYSTEM" } })).toBe(0);
  });
});
