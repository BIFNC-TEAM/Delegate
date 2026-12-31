import { Prisma } from "@prisma/client";

const MAX_WRITE_CONFLICT_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 10;
const RETRYABLE_RAW_DATABASE_CODES = new Set(["40001", "40P01"]);
const RETRYABLE_PRISMA_CODES = new Set(["P2034"]);
export const POSTGRES_LOCK_NOT_AVAILABLE = "55P03";

export function isPrismaWriteConflict(error: unknown, additionalDatabaseCodes: readonly string[] = []): boolean {
  return isRetryablePrismaWriteError(error, RETRYABLE_PRISMA_CODES, additionalDatabaseCodes);
}

export async function runWithPrismaWriteConflictRetry<T>(
  operation: () => Promise<T>,
  options: {
    retryDelayMs?: number;
    sleep?: (delayMs: number) => Promise<void>;
    isAdditionalRetryableError?: (error: unknown) => boolean;
    additionalRetryableCodes?: readonly string[];
    additionalRetryableDatabaseCodes?: readonly string[];
  } = {},
): Promise<T> {
  const retryDelayMs = Math.max(
    0,
    Math.trunc(options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS),
  );
  const sleep = options.sleep ?? wait;
  const retryableCodes = new Set([
    ...RETRYABLE_PRISMA_CODES,
    ...(options.additionalRetryableCodes ?? []),
  ]);

  for (let attempt = 1; attempt <= MAX_WRITE_CONFLICT_ATTEMPTS; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (
        attempt === MAX_WRITE_CONFLICT_ATTEMPTS ||
        (!isRetryablePrismaWriteError(error, retryableCodes, options.additionalRetryableDatabaseCodes ?? [])
          && !options.isAdditionalRetryableError?.(error))
      ) {
        throw error;
      }
      await sleep(retryDelayMs * attempt);
    }
  }

  throw new Error("Prisma write-conflict retry loop exhausted unexpectedly.");
}

function isRetryablePrismaWriteError(
  error: unknown,
  retryableCodes: ReadonlySet<string>,
  additionalDatabaseCodes: readonly string[],
): boolean {
  const matches = (code: string) => RETRYABLE_RAW_DATABASE_CODES.has(code) || additionalDatabaseCodes.includes(code);
  // Prisma 6 can wrap PostgreSQL deadlocks/serialization aborts from model
  // updates as UnknownRequestError. These SQLSTATEs guarantee transaction
  // rollback, so the same bounded whole-transaction retry remains safe.
  // Do not retry connection errors or match arbitrary "deadlock" wording.
  if (error instanceof Prisma.PrismaClientUnknownRequestError) {
    const code = /PostgresError \{ code: "([0-9A-Z]{5})"[,}]/u.exec(error.message)?.[1];
    return code !== undefined && matches(code);
  }
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (retryableCodes.has(error.code)) return true;

  // Prisma wraps serialization failures and deadlocks raised by raw SQL as
  // P2010. Preserve the same retry semantics as P2034 without relying on a
  // localized error-message string.
  return error.code === "P2010"
    && typeof error.meta?.code === "string"
    && matches(error.meta.code);
}

function wait(delayMs: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, delayMs);
  });
}
