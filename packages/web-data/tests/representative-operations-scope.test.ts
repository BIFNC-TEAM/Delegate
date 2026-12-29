import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findConversationDetail: vi.fn(),
  findDirectoryItems: vi.fn(),
  findLocalOwner: vi.fn(),
  findRepresentativeOperations: vi.fn(),
  findRepresentativeSetup: vi.fn(),
  findVersion: vi.fn(),
}));

vi.mock("../src/prisma", () => ({
  prisma: {
    owner: {
      findFirst: mocks.findLocalOwner,
    },
    representativeVersion: { findFirst: mocks.findVersion },
    representative: {
      findFirst: mocks.findRepresentativeOperations,
      findUnique: mocks.findRepresentativeSetup,
      findMany: mocks.findDirectoryItems,
    },
    conversation: {
      findFirst: mocks.findConversationDetail,
    },
  },
}));

import {
  getConversationDetailSnapshot,
  getRepresentativeOperationsSnapshot,
  publishedCreatorMatches,
  listConversationInboxSnapshot,
} from "../src/conversation-platform";
import {
  getRepresentativeRuntimeSetupSnapshot,
  listRepresentativeDirectoryItems,
} from "../src/representative-setup";

const originalDatabaseUrl = process.env.DATABASE_URL;

describe("owner-scoped representative dashboard reads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DATABASE_URL = "postgresql://delegate.invalid/delegate";
  });

  afterAll(() => {
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  it("distinguishes a new nickname from a published one and preserves legacy creator names", () => {
    const owner = {displayName:"previous", accountDisplayName:"current"};
    expect(publishedCreatorMatches({identity:{}}, owner)).toBe(false);
    expect(publishedCreatorMatches({identity:{ownerName:"current"}}, owner)).toBe(true);
    expect(publishedCreatorMatches({identity:{}}, {...owner, accountDisplayName:null})).toBe(true);
  });

  it("scopes operations to the owner and reads the published revision even without preview", async () => {
    mocks.findRepresentativeOperations.mockResolvedValueOnce(null);

    await expect(
      getRepresentativeOperationsSnapshot({
        representativeSlug: "owner-a-representative",
        ownerId: "owner-a",
      }),
    ).resolves.toBeNull();

    expect(mocks.findRepresentativeOperations).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          slug: "owner-a-representative",
          ownerId: "owner-a",
        },
        include: expect.objectContaining({
          activeVersion: { select: { id: true, versionNumber: true, snapshot: true } },
          owner: {
            select: {
              timezone: true,
              displayName: true,
              accountDisplayName: true,
              organizationId: true,
              organizationMember: { select: {
                organizationId: true,
                canApproveCompute: true,
                canManageBilling: true,
                canManagePolicies: true,
              } },
            },
          },
        }),
      }),
    );
  });

  it("keeps inbox and conversation-detail lookups constrained to the explicit owner", async () => {
    mocks.findRepresentativeOperations.mockResolvedValueOnce(null);
    mocks.findConversationDetail.mockResolvedValueOnce(null);

    await expect(
      listConversationInboxSnapshot(
        "owner-a-representative",
        "owner-a",
        "owner-a",
      ),
    ).resolves.toBeNull();
    await expect(
      getConversationDetailSnapshot(
        "owner-a-representative",
        "conversation-1",
        "owner-a",
      ),
    ).resolves.toBeNull();

    expect(mocks.findRepresentativeOperations).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          slug: "owner-a-representative",
          ownerId: "owner-a",
        },
      }),
    );
    expect(mocks.findConversationDetail).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "conversation-1",
          representative: {
            slug: "owner-a-representative",
            ownerId: "owner-a",
          },
        },
      }),
    );
  });

  it("keeps the representative directory constrained to the explicit owner", async () => {
    mocks.findDirectoryItems.mockResolvedValueOnce([]);

    await expect(
      listRepresentativeDirectoryItems("owner-a"),
    ).resolves.toEqual([]);

    expect(mocks.findDirectoryItems).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ownerId: "owner-a" },
        include: expect.objectContaining({
          owner: {
            select: {
              displayName: true,
              accountDisplayName: true,
            },
          },
        }),
      }),
    );
    expect(mocks.findLocalOwner).not.toHaveBeenCalled();
  });

  it("selects only the Owner field used by public representative runtime reads", async () => {
    mocks.findVersion.mockResolvedValueOnce({
      representativeId: "rep-a", snapshot: { identity: { displayName: "Support" }, skills: [] },
    });
    mocks.findRepresentativeSetup.mockResolvedValueOnce(null);

    await expect(
      getRepresentativeRuntimeSetupSnapshot("owner-a-representative"),
    ).resolves.toBeNull();

    expect(mocks.findVersion).toHaveBeenCalledWith({
      where: { representative: { slug: "owner-a-representative" }, status: "PUBLISHED",
        activeForRepresentatives: { some: { slug: "owner-a-representative" } } },
      select: { representativeId: true, snapshot: true },
    });
    expect(mocks.findRepresentativeSetup).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "rep-a", slug: "owner-a-representative" },
        include: expect.objectContaining({
          owner: {
            select: {
              displayName: true,
            },
          },
        }),
      }),
    );
  });

  it("fails closed instead of serving demo data to an authenticated owner", async () => {
    delete process.env.DATABASE_URL;

    await expect(
      getRepresentativeOperationsSnapshot({
        representativeSlug: "lin-founder-rep",
        ownerId: "owner-a",
      }),
    ).rejects.toThrow("Representative operations are temporarily unavailable.");
    await expect(
      listRepresentativeDirectoryItems("owner-a"),
    ).rejects.toThrow("Representative directory is temporarily unavailable.");
    await expect(
      listConversationInboxSnapshot("lin-founder-rep", "owner-a", "owner-a"),
    ).rejects.toThrow("Conversation inbox is temporarily unavailable.");
    await expect(
      getConversationDetailSnapshot(
        "lin-founder-rep",
        "conversation-1",
        "owner-a",
      ),
    ).rejects.toThrow("Conversation detail is temporarily unavailable.");
  });

  it("does not fall back to demo operations when the scoped database lookup fails", async () => {
    mocks.findRepresentativeOperations.mockRejectedValueOnce(
      new Error("P1001: Can't reach database server"),
    );

    await expect(
      getRepresentativeOperationsSnapshot({
        representativeSlug: "owner-a-representative",
        ownerId: "owner-a",
      }),
    ).rejects.toThrow("Representative operations are temporarily unavailable.");
  });
});
