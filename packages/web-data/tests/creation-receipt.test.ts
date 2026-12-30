import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { beginRepresentativeCreation } from "../src/workspace/creation-receipt";

const ownerId = "owner-a";
const operationId = randomUUID();
const input = { representativeName: "Support", slug: "my-support", tagline: "Private tagline" };

function fixture() {
  const lock = vi.fn().mockResolvedValue(1);
  const findUnique = vi.fn().mockResolvedValue(null);
  const create = vi.fn();
  const tx = { $executeRaw: lock, workspaceReceipt: { findUnique, create } } as unknown as Prisma.TransactionClient;
  return { tx, lock, findUnique, create };
}

describe("representative creation receipts", () => {
  it("serializes first writers with other workspace operations and records only IDs and a digest at completion", async () => {
    const { tx, lock, findUnique, create } = fixture();
    const first = await beginRepresentativeCreation(tx, ownerId, operationId, input);
    expect(lock).toHaveBeenCalledBefore(findUnique);
    expect(lock.mock.calls[0]?.[0].join("")).toContain("pg_advisory_xact_lock");
    expect(lock.mock.calls[0]?.[1]).toBe("workspace:edit:" + ownerId);
    expect(findUnique).toHaveBeenCalledWith({ where: { ownerId_operationId: { ownerId, operationId } } });
    expect(first.previousId).toBeNull();
    expect(create).not.toHaveBeenCalled();
    await first.complete("rep");
    expect(create).toHaveBeenCalledExactlyOnceWith({ data: {
      ownerId, operationId, requestDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      result: { representativeId: "rep" },
    } });
    findUnique.mockResolvedValue(create.mock.calls[0]![0].data);
    const renamed = {
      tagline: input.tagline, slug: input.slug, representativeName: input.representativeName, ownerName: "Updated display name",
    };
    const replay = await beginRepresentativeCreation(tx, ownerId, operationId.toUpperCase(), renamed);
    expect(findUnique).toHaveBeenLastCalledWith({ where: { ownerId_operationId: { ownerId, operationId } } });
    expect(replay.previousId).toBe("rep");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("only looks up the authenticated Owner's receipt and refuses invalid operation IDs", async () => {
    const { tx, lock, findUnique } = fixture();
    await expect(beginRepresentativeCreation(tx, ownerId, "not-a-uuid", input)).rejects.toThrow();
    expect(lock).not.toHaveBeenCalled();
    await beginRepresentativeCreation(tx, "owner-b", operationId, input);
    expect(findUnique).toHaveBeenCalledExactlyOnceWith({
      where: { ownerId_operationId: { ownerId: "owner-b", operationId } },
    });
  });

  it("rejects a reused key with changed content or an incompatible result without creating another receipt", async () => {
    const { tx, findUnique, create } = fixture();
    const first = await beginRepresentativeCreation(tx, ownerId, operationId, input);
    await first.complete("rep");
    const stored = create.mock.calls[0]![0].data;
    findUnique.mockResolvedValue(stored);
    for (const key of Object.keys(input)) {
      await expect(beginRepresentativeCreation(tx, ownerId, operationId, { ...input, [key]: "different" }))
        .rejects.toMatchObject({ statusCode: 409 });
    }
    findUnique.mockResolvedValue({ ...stored, result: { revisionId: "editor-receipt" } });
    await expect(beginRepresentativeCreation(tx, ownerId, operationId, input)).rejects.toMatchObject({ statusCode: 409 });
    expect(create).toHaveBeenCalledTimes(1);
  });
});
