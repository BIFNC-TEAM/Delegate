import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { ServiceRequestError } from "./service-request-contract";

/** P2034 proves the transaction rolled back. Never retry a transport failure
 * whose commit outcome is unknown. Nested operations reuse the caller's tx. */
export async function runServiceRequestTransaction<T>(write: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await prisma.$transaction(write); }
    catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2034") throw error;
      if (attempt >= 2) throw new ServiceRequestError("transaction_retry_exhausted", 409);
    }
  }
}
