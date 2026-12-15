import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
const transaction = vi.hoisted(() => vi.fn());
vi.mock("../src/prisma", () => ({ prisma: { $transaction: transaction } }));
import { runServiceRequestTransaction } from "../src/service-request-transaction";
const rolledBack = () => new Prisma.PrismaClientKnownRequestError("aborted", { code: "P2034", clientVersion: "test" });
beforeEach(() => { transaction.mockReset(); });
describe("service request bounded transaction retry", () => {
  it("reuses the same operation after a proven rollback", async () => {
    const operation = vi.fn();
    transaction.mockRejectedValueOnce(rolledBack()).mockRejectedValueOnce(rolledBack()).mockResolvedValueOnce({ id: "committed" });
    expect(await runServiceRequestTransaction(operation)).toEqual({ id: "committed" });
    expect(transaction.mock.calls).toEqual([[operation], [operation], [operation]]);
  });
  it("ends after two retries with an explicit known-rollback reason", async () => {
    transaction.mockRejectedValue(rolledBack());
    await expect(runServiceRequestTransaction(vi.fn())).rejects.toMatchObject({ code: "transaction_retry_exhausted", status: 409 });
    expect(transaction).toHaveBeenCalledTimes(3);
  });
  it("never replays an unknown commit outcome or permanent business rejection", async () => {
    const error = new Error("connection lost after commit may have happened");
    transaction.mockRejectedValue(error);
    await expect(runServiceRequestTransaction(vi.fn())).rejects.toBe(error);
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
