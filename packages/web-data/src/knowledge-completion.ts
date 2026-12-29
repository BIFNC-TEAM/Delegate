import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { POSTGRES_LOCK_NOT_AVAILABLE, runWithPrismaWriteConflictRetry } from "./prisma-write-conflict-retry";

function expiredQuery(error: unknown): error is Prisma.PrismaClientKnownRequestError {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2028") return false;
  const reason = error.meta?.error;
  // Prisma 6 can report NotFound between removing an expired transaction
  // from its active map and recording its rollback in the closed cache.
  return typeof reason === "string" && (
    reason.startsWith("Transaction not found.")
    || reason.includes("A query cannot be executed on an expired transaction.")
  );
}

/** The callback contains database work only. It must acquire the generation
 * fence and verify the stored channel again on every invocation. */
export async function commitKnowledgeAnswer<T>(
  write: (tx: Prisma.TransactionClient, markWebAnswer: () => void) => Promise<T>,
): Promise<T> {
  let attempt = 0;
  let retryable: Prisma.PrismaClientKnownRequestError | undefined;
  async function execute() {
    attempt++;
    retryable = undefined;
    let web = false;
    let operations = 0;
    const started = performance.now();
    // Per-attempt client extension counts Prisma calls, not SQL statements.
    // A join may issue multiple statements. Never collect arguments or SQL.
    const measured = prisma.$extends({
      query: { $allOperations({ args, query }) { operations++; return query(args); } },
    });
    let result = "failed";
    try {
      const value = await measured.$transaction(async tx => {
        try {
          // A query-only extension changes Prisma's generic delegate types,
          // but neither the models nor the arguments/results at runtime.
          return await write(tx as unknown as Prisma.TransactionClient, () => { web = true; });
        } catch (error) {
          // Only a rejected callback is known not to have sent COMMIT.
          if (web && expiredQuery(error)) retryable = error;
          throw error;
        }
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      result = "committed";
      return value;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && /^P\d{4}$/.test(error.code)) result = error.code;
      throw error;
    } finally {
      const durationMs = Math.round(performance.now() - started);
      const stats = { attempt, durationMs, operations, result };
      // Local traces may be disabled or redacted. Emit only fixed counters
      // and outcome codes, never request data, error messages or identifiers.
      if (durationMs >= 1000 || result !== "committed") console.warn("knowledge.completion", stats);
      else console.info("knowledge.completion", stats);
    }
  }
  try {
    return await runWithPrismaWriteConflictRetry(execute, {
      additionalRetryableCodes: ["P2002"],
      additionalRetryableDatabaseCodes: [POSTGRES_LOCK_NOT_AVAILABLE],
    });
  } catch (error) {
    // The transaction has unwound. Retry once outside the conflict loop so
    // neither a second expiry nor an ambiguous commit can replenish the budget.
    if (retryable && retryable === error) return execute();
    throw error;
  }
}
