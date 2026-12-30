import type { ToolExecution } from "@prisma/client";
import { prisma } from "./prisma";

// The Python watchdog and the approved execution loop can see the same job.
// Only an unchanged, explicit pre-dispatch marker proves nothing went out.
export async function recoverInterruptedExecution(
  execution: Pick<ToolExecution, "id" | "executionLeaseToken" | "transportOutcome">,
  now: Date,
  approvedSessionId: string | null,
) {
  const notSent = execution.transportOutcome === "confirmed_not_sent";
  const failed = await prisma.toolExecution.updateMany({
    where: {
      id: execution.id,
      status: "RUNNING",
      executionLeaseToken: execution.executionLeaseToken,
      transportOutcome: execution.transportOutcome,
    },
    data: {
      status: "FAILED",
      transportOutcome: notSent ? "confirmed_not_sent" : "outcome_unknown",
      semanticOutcome: notSent ? "failed" : "unknown",
      finishedAt: now,
      executionLeaseToken: null,
    },
  });
  if (failed.count === 1 && approvedSessionId) {
    await prisma.computeSession.updateMany({
      where: { id: approvedSessionId },
      data: {
        status: "IDLE",
        failureReason: notSent ? "approved_execution_not_sent" : "approved_execution_result_unknown",
        lastHeartbeatAt: now,
      },
    });
  }
}
