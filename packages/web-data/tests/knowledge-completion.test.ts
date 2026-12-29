import { Prisma } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commitKnowledgeAnswer } from "../src/knowledge-completion";

const db = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock("../src/prisma", () => ({ prisma: {
  $extends: () => ({ $transaction: db.transaction }),
} }));

function failure(reason = "Transaction not found. Transaction ID is invalid", code = "P2028") {
  return new Prisma.PrismaClientKnownRequestError("sensitive detail", {
    code, clientVersion: "6.19.2", meta: { error: reason },
  });
}

describe("Web knowledge answer commit boundary", () => {
  beforeEach(() => {
    db.transaction.mockReset().mockImplementation(async callback => callback({}));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    "Transaction not found. Transaction ID is invalid",
    "Transaction already closed: A query cannot be executed on an expired transaction.",
  ])("restarts a rejected callback with a new serializable transaction for %s", async reason => {
    const seen = new Set<Prisma.TransactionClient>();
    const answer = await commitKnowledgeAnswer(async (tx, markWeb) => {
      seen.add(tx);
      markWeb();
      if (seen.size === 1) throw failure(reason);
      return "saved";
    });
    expect(answer).toBe("saved");
    expect(seen.size).toBe(2);
    expect(db.transaction).toHaveBeenCalledTimes(2);
    for (const [, options] of db.transaction.mock.calls) expect(options.isolationLevel).toBe("Serializable");
    expect(console.warn).toHaveBeenCalledWith("knowledge.completion", {
      attempt: 1, operations: 0, durationMs: expect.any(Number), result: "P2028",
    });
    expect(console.info).toHaveBeenCalledWith("knowledge.completion", {
      attempt: 2, operations: 0, durationMs: expect.any(Number), result: "committed",
    });
  });

  it("does not replay a commit error, even for the same Prisma code and message", async () => {
    const error = failure();
    db.transaction.mockImplementationOnce(async cb => { await cb({}); throw error; });
    await expect(commitKnowledgeAnswer(async (_, markWeb) => markWeb())).rejects.toBe(error);
    expect(db.transaction).toHaveBeenCalledTimes(1);
  });

  it("does not replay an expiry before the Web answer boundary", async () => {
    const error = failure();
    await expect(commitKnowledgeAnswer(async () => { throw error; })).rejects.toBe(error);
    expect(db.transaction).toHaveBeenCalledTimes(1);
  });

  it.each([failure("Connection closed", "P1017"), failure("Transaction has already been committed"),
    Object.assign(new Error("Transaction not found."), { code: "P2028" })])("fails closed on other errors", async error => {
    await expect(commitKnowledgeAnswer(async (_, markWeb) => { markWeb(); throw error; })).rejects.toBe(error);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith("knowledge.completion", {
      attempt: 1, operations: 0, durationMs: expect.any(Number),
      result: error instanceof Prisma.PrismaClientKnownRequestError ? error.code : "failed",
    });
  });

  it("uses only one expiry retry even after a serialization conflict", async () => {
    db.transaction.mockRejectedValueOnce(failure("write conflict", "P2034"));
    await expect(commitKnowledgeAnswer(async (_, markWeb) => { markWeb(); throw failure(); })).rejects.toMatchObject({ code: "P2028" });
    expect(db.transaction).toHaveBeenCalledTimes(3);
  });
});
