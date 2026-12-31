import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  remove: vi.fn(),
  resolveOpenVikingEnv: vi.fn(() => ({
    enabled: true,
    apiKey: undefined,
    baseUrl: "http://openviking.test",
    timeoutMs: 1000,
  })),
  publicKnowledgeRevocation: {
    findMany: vi.fn(),
    updateMany: vi.fn(),
  },
}));

vi.mock("@delegate/openviking", () => ({
  OpenVikingClient: class {
    remove = mocks.remove;
  },
  OpenVikingRequestError: class extends Error {
    status: number;

    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  },
  buildRepresentativeVersionResourceRootUri: (slug: string, versionId: string) =>
    `viking://resources/delegate/reps/${slug}/versions/${versionId}/`,
  resolveOpenVikingEnv: mocks.resolveOpenVikingEnv,
}));

vi.mock("../src/prisma", () => ({
  prisma: {
    publicKnowledgeRevocation: mocks.publicKnowledgeRevocation,
  },
}));

import { OpenVikingRequestError } from "@delegate/openviking";
import { runPublicKnowledgeRevocationCleanupTick } from "../src/openviking";

const expectedUri =
  "viking://resources/delegate/reps/demo/versions/version-1/knowledge/asset-1.md";

function row(remoteUri = expectedUri) {
  return {
    publishedVersionId: "version-1",
    resourceKey: "knowledge/asset-1.md",
    resource: {
      publishedVersionId: "version-1",
      resourceKey: "knowledge/asset-1.md",
      projections: [{ remoteUri }],
      representative: { slug: "demo", openvikingAgentId: "agent-demo" },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.publicKnowledgeRevocation.findMany.mockResolvedValue([row()]);
  mocks.publicKnowledgeRevocation.updateMany.mockResolvedValue({ count: 1 });
});

describe("public knowledge revocation cleanup", () => {
  it("deletes only the pinned leaf URI without recursive parent removal", async () => {
    const summary = await runPublicKnowledgeRevocationCleanupTick({
      now: new Date("2026-12-30T00:00:00.000Z"),
    });

    expect(mocks.remove).toHaveBeenCalledOnce();
    expect(mocks.remove).toHaveBeenCalledWith(expectedUri, false);
    expect(summary).toEqual({ processed: 1, cleaned: 1, failed: 0, pending: 0 });
  });

  it("treats a missing remote leaf as idempotently cleaned", async () => {
    mocks.remove.mockRejectedValueOnce(new OpenVikingRequestError("gone", 404));

    const summary = await runPublicKnowledgeRevocationCleanupTick();

    expect(summary).toEqual({ processed: 1, cleaned: 1, failed: 0, pending: 0 });
    expect(mocks.publicKnowledgeRevocation.updateMany).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the projection URI is outside the pinned version root", async () => {
    mocks.publicKnowledgeRevocation.findMany.mockResolvedValueOnce([
      row("viking://resources/delegate/reps/other/versions/version-1/knowledge/asset-1.md"),
    ]);

    const summary = await runPublicKnowledgeRevocationCleanupTick({
      now: new Date("2026-12-30T00:00:00.000Z"),
    });

    expect(mocks.remove).not.toHaveBeenCalled();
    expect(summary).toEqual({ processed: 1, cleaned: 0, failed: 1, pending: 1 });
    expect(mocks.publicKnowledgeRevocation.updateMany).toHaveBeenCalledTimes(2);
  });
});
