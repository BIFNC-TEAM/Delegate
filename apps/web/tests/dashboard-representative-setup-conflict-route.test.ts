import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class RepresentativeSetupConflictError extends Error {
    readonly statusCode = 409;

    constructor(readonly code = "KNOWLEDGE_PACK_CONFLICT") {
      super(code === "WORKSPACE_CONFLICT" ? "请重新打开语气编辑器。" : "The representative knowledge draft changed.");
    }
  }

  return {
    RepresentativeSetupConflictError,
    assertOwnerCanManageSkills: vi.fn(),
    applyOwnerDialogChange: vi.fn(),
    saveRepresentativeChannelDraft: vi.fn(),
    requireDashboardRepresentativeAccess: vi.fn(),
    dashboardAuthErrorResponse: vi.fn(),
    updateRepresentativeSetup: vi.fn(),
  };
});

vi.mock("@delegate/web-data", () => ({
  applyOwnerDialogChange: mocks.applyOwnerDialogChange,
  saveRepresentativeChannelDraft: mocks.saveRepresentativeChannelDraft,
  RepresentativeSetupConflictError: mocks.RepresentativeSetupConflictError,
  assertOwnerCanManageSkills: mocks.assertOwnerCanManageSkills,
  getRepresentativeSetupSnapshot: vi.fn(),
  maybeSyncRepresentativeOpenVikingResources: vi.fn(),
  updateRepresentativeSetup: mocks.updateRepresentativeSetup,
}));

vi.mock("../app/api/dashboard/auth", () => ({
  authorizeDashboardRepresentativeAccess: vi.fn(),
  dashboardAuthErrorResponse: mocks.dashboardAuthErrorResponse,
  requireDashboardRepresentativeAccess:
    mocks.requireDashboardRepresentativeAccess,
}));

import { PATCH } from "../app/api/dashboard/representatives/[slug]/setup/route";

describe("representative setup optimistic concurrency route", () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it("C018 rejects old dialog tone confirmations without saving a knowledge draft", async () => {
    mocks.requireDashboardRepresentativeAccess.mockResolvedValue({ ownerId: "creator" });
    mocks.applyOwnerDialogChange.mockResolvedValue({ tone: "更正式", knowledgePackRevision: 8 });
    const response = await PATCH(new Request("http://localhost/api/dashboard/representatives/1234567/setup", {
      method: "PATCH", body: JSON.stringify({
        section: "owner-dialog", change: { kind: "tone", value: "更正式" }, knowledgePackRevision: 7, activeVersion: 1,
      }),
    }), { params: Promise.resolve({ slug: "1234567" }) });
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toMatchObject({ code: "WORKSPACE_CONFLICT", error: expect.stringContaining("重新打开") });
    expect(mocks.applyOwnerDialogChange).not.toHaveBeenCalled();
    expect(mocks.updateRepresentativeSetup).not.toHaveBeenCalled();
  });

  it("rejects a form belonging to another representative before writing", async () => {
    mocks.requireDashboardRepresentativeAccess.mockResolvedValue({ ownerId: "owner" });
    const response = await PATCH(new Request("http://localhost/api/dashboard/representatives/lin/setup", {
      method: "PATCH", body: JSON.stringify({ slug: "other", operationId: crypto.randomUUID(),
        knowledgePackRevision: 7, publicMode: true, compute: { enabled: false } }),
    }), { params: Promise.resolve({ slug: "lin" }) });
    expect(response.status).toBe(400);
    expect(mocks.updateRepresentativeSetup).not.toHaveBeenCalled();
  });

  it("saves channel changes under the session owner and the reviewed revision", async () => {
    mocks.requireDashboardRepresentativeAccess.mockResolvedValue({ ownerId: "creator" });
    mocks.saveRepresentativeChannelDraft.mockResolvedValue({ knowledgePackRevision: 8 });
    const channels = { publicMode: true, groupActivation: "always" };
    const response = await PATCH(new Request("http://localhost/api/dashboard/representatives/lin/setup", {
      method: "PATCH", body: JSON.stringify({
        section: "publication", knowledgePackRevision: 7, channels, ownerId: "wrong",
      }),
    }), { params: Promise.resolve({ slug: "lin" }) });
    expect(response.status).toBe(200);
    expect(mocks.saveRepresentativeChannelDraft).toHaveBeenCalledExactlyOnceWith("lin", 7, channels, "creator");
    expect(mocks.updateRepresentativeSetup).not.toHaveBeenCalled();
  });

  it("forwards the client baseline and maps a stale KnowledgePack to 409", async () => {
    mocks.requireDashboardRepresentativeAccess.mockResolvedValue({
      ownerId: "owner-1",
    });
    mocks.dashboardAuthErrorResponse.mockReturnValue(null);
    mocks.updateRepresentativeSetup.mockRejectedValue(
      new mocks.RepresentativeSetupConflictError(),
    );

    const response = await PATCH(
      new Request("http://localhost/api/dashboard/representatives/lin/setup", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operationId: crypto.randomUUID(), publicMode: true, compute: { enabled: false },
          knowledgePackRevision: 7,
        }),
      }),
      { params: Promise.resolve({ slug: "lin" }) },
    );

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "The representative knowledge draft changed.",
      code: "KNOWLEDGE_PACK_CONFLICT",
    });
    expect(mocks.updateRepresentativeSetup).toHaveBeenCalledWith(
      expect.objectContaining({
        representativeSlug: "lin",
        input: expect.objectContaining({
          knowledgePackRevision: 7,
        }),
      }),
    );
  });
  it("requires the creator identity even in local mode, and takes it from the session", async () => {
    const context = { params: Promise.resolve({ slug: "1234567" }) };
    const change = { kind: "intro", value: "产品咨询" };
    const send = () =>
      PATCH(
        new Request(
          "http://localhost/api/dashboard/representatives/1234567/setup",
          {
            method: "PATCH",
            body: JSON.stringify({
              ownerId: "wrong",
              section: "owner-dialog",
              change,
              knowledgePackRevision: 8,
              activeVersion: 3,
            }),
          },
        ),
        context,
      );
    mocks.requireDashboardRepresentativeAccess.mockResolvedValue(null);
    expect((await send()).status).toBe(401);
    expect(mocks.applyOwnerDialogChange).not.toHaveBeenCalled();
    mocks.requireDashboardRepresentativeAccess.mockResolvedValue({
      ownerId: "creator",
    });
    mocks.applyOwnerDialogChange.mockResolvedValue({ tagline: "产品咨询" });
    expect((await send()).status).toBe(200);
    expect(mocks.applyOwnerDialogChange).toHaveBeenCalledWith({
      ownerId: "creator",
      slug: "1234567",
      change,
      revision: 8,
      activeVersion: 3,
    });
    mocks.applyOwnerDialogChange.mockRejectedValue(
      new mocks.RepresentativeSetupConflictError(),
    );
    expect((await send()).status).toBe(409);
  });
});
