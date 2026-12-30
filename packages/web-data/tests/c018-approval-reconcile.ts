// One real recovery pass in a fresh process. Never start the dispatch loop.
import { reconcileApprovalConversationResults, reconcilableApprovals } from "../../../apps/compute-broker/src/approved-execution-loop";
import { prisma as brokerDb } from "../../../apps/compute-broker/src/prisma";
import { prisma } from "../src/prisma";

const db = new URL(process.env.DATABASE_URL ?? "");
const approvalId = process.argv[2];
if (process.env.DELEGATE_V2_APPROVAL_POSTGRES_E2E !== "1" || db.hostname !== "127.0.0.1" ||
    !db.pathname.endsWith("_test") || !approvalId) {
  throw Error("C018 recovery requires a disposable local approval test database and approval ID");
}
try {
  const eligible = (await reconcilableApprovals()).some(row => row.id === approvalId);
  await reconcileApprovalConversationResults();
  console.log(JSON.stringify({ pid: process.pid, eligible }));
} finally {
  await Promise.all([prisma.$disconnect(), brokerDb.$disconnect()]);
}
