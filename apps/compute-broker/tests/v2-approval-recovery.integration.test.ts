import { afterAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { reconcilableApprovals } from "../src/approved-execution-loop";

vi.mock("../src/executions", () => ({ processNextApprovedExecution: vi.fn() }));
vi.mock("@delegate/web-data", () => ({ finalizeComputeApprovalConversation: vi.fn() }));

const enabled = process.env.DELEGATE_POSTGRES_E2E === "1";
if (enabled) {
  const db = new URL(process.env.DATABASE_URL ?? "");
  if (db.hostname !== "127.0.0.1" || !db.pathname.endsWith("_test")) throw new Error("isolated_test_database_required");
}

describe.skipIf(!enabled)("V2 approval receipt recovery", () => {
  afterAll(() => prisma.$disconnect());
  it("ignores 20 in-flight jobs and already reported unknowns without hiding late receipts", async () => {
    await prisma.$transaction(async tx => {
      // Session-private tables keep this backlog isolated from other Broker fixtures.
      await tx.$executeRaw`CREATE TEMP TABLE "GenerationRun" (id text, status text, "errorCode" text, "contextSnapshot" jsonb) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE "ApprovalRequest" (
        id text, "generationRunId" text, "resolvedAt" int, status text, "toolExecutionId" text
      ) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE "ToolExecution" (
        id text, status text, "transportOutcome" text, "semanticOutcome" text
      ) ON COMMIT DROP`;
      await tx.$executeRaw`INSERT INTO pg_temp."GenerationRun"
        SELECT i::text, 'WAITING_APPROVAL', CASE i WHEN 21 THEN 'v2_stop_requested'
          WHEN 22 THEN 'v2_episode_closed' WHEN 23 THEN 'v2_receipt_unknown'
          WHEN 27 THEN 'v2_delivery_revoked' END FROM generate_series(1,27) AS i`;
      await tx.$executeRaw`INSERT INTO pg_temp."ApprovalRequest"
        SELECT i::text, i::text, i, CASE WHEN i=26 THEN 'REJECTED' ELSE 'APPROVED' END,
          i::text FROM generate_series(1,27) AS i`;
      await tx.$executeRaw`INSERT INTO pg_temp."ToolExecution"
        SELECT i::text, CASE WHEN i<=20 THEN 'RUNNING' WHEN i=25 THEN 'SUCCEEDED' ELSE 'FAILED' END,
          CASE WHEN i IN (21,23,24,27) THEN 'outcome_unknown' END,
          CASE WHEN i=22 THEN 'unknown' END FROM generate_series(1,27) AS i WHERE i <> 26`;
      // A previous Pi step is terminal but the generation is now parked on a different approval.
      await tx.$executeRaw`INSERT INTO pg_temp."GenerationRun" VALUES
        ('prior','WAITING_APPROVAL',NULL,'{"piApprovalContinuation":{"approvalId":"current"}}'::jsonb)`;
      await tx.$executeRaw`INSERT INTO pg_temp."ApprovalRequest" VALUES ('old','prior',0,'APPROVED','25')`;
      const ids = async () => (await reconcilableApprovals(tx)).map(row => row.id);
      expect(await ids()).toEqual(["24", "25", "26"]);
      await tx.$executeRaw`UPDATE pg_temp."ToolExecution" SET status='SUCCEEDED', "transportOutcome"='response_received',
        "semanticOutcome"='succeeded' WHERE id IN ('21','22','23','27')`;
      expect(await ids()).toEqual(["21", "22", "23", "24", "25", "26", "27"]);
    });
  });
});
