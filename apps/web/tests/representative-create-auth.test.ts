import { beforeEach, describe, expect, it, vi } from "vitest";
import { RepresentativeCreationConflictError } from "../../../packages/web-data/src/workspace/creation-receipt";
import { POST } from "../app/api/dashboard/representatives/route";

const mock = vi.hoisted(() => ({ auth: vi.fn(), create: vi.fn(), transaction: vi.fn() }));
vi.mock("../../../packages/web-data/src/prisma", () => ({ prisma: { $transaction: mock.transaction } }));
vi.mock("../app/api/dashboard/auth", () => ({
  requireDashboardApiOwnerSession: mock.auth,
  dashboardAuthErrorResponse: () => null,
}));
vi.mock("@delegate/web-data", async () => ({
  createRepresentative: mock.create,
  ...(await import("../../../packages/web-data/src/workspace/creation-receipt")),
}));
const operationId = "53e54945-a110-4af0-b4ed-279b6e627bad";
const input = { ownerName: "Owner A", representativeName: "Support" };
const request = (key: unknown = operationId) => new Request("http://localhost/api/dashboard/representatives", {
  method: "POST", body: JSON.stringify({ ...input, ownerId: "owner-a", operationId: key }),
});

describe("creating representatives requires an Owner even with optional Dashboard authentication", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mock.create.mockResolvedValue({ id: "test" });
  });

  it.each([null, {}, { ownerId: " " }])("rejects a missing principal before parsing the body (%j)", async session => {
    mock.auth.mockResolvedValue(session);
    const req = request();
    const response = await POST(req);
    expect(response.status).toBe(401);
    expect(req.bodyUsed).toBe(false);
    expect(mock.create).not.toHaveBeenCalled();
  });

  it("uses only the session principal, regardless of the claimed Owner", async () => {
    mock.auth.mockResolvedValue({ ownerId: "owner-b" });
    expect((await POST(request())).status).toBe(201);
    expect(mock.create).toHaveBeenCalledExactlyOnceWith(input, { ownerId: "owner-b", operationId });
  });

  it("binds the onboarding draft to a single operation and the authenticated owner", async () => {
    mock.auth.mockResolvedValue({ ownerId: "owner-b" });
    const onboarding = {
      requestId: operationId, version: 1, step: 3, fields: ["互联网"], customField: "",
      name: input.representativeName, services: "介绍产品", tone: 0, avatarUrl: "",
    };
    const submit = (key?: string) => POST(new Request(request().url, {
      method: "POST", body: JSON.stringify({ ...input, onboarding, operationId: key, ownerId: "wrong" }),
    }));
    expect((await submit(crypto.randomUUID())).status).toBe(400);
    expect(mock.create).not.toHaveBeenCalled();
    expect((await submit()).status).toBe(201);
    expect((await submit(operationId)).status).toBe(201);
    expect(mock.create).toHaveBeenCalledTimes(2);
    for (const args of mock.create.mock.calls) {
      expect(args).toEqual([{ ...input, onboarding }, { ownerId: "owner-b", operationId }]);
    }
  });

  it.each([
    { existingOwner: "owner-a", avatarUrl: "", status: 409 },
    { existingOwner: "owner-b", avatarUrl: "", status: 409 },
    { existingOwner: null, avatarUrl: "https://invalid.example/avatar.jpg", status: 400 },
  ])("rejects unverified creation IDs and unmanaged avatars without writing ($existingOwner, $status)",
    async ({ existingOwner, avatarUrl, status }) => {
      vi.stubEnv("DATABASE_URL", "postgresql://localhost/unused_test");
      try {
        const { createRepresentative } = await import("../../../packages/web-data/src/representative-setup");
        mock.auth.mockResolvedValue({ ownerId: "owner-b" });
        mock.create.mockImplementationOnce(createRepresentative);
        const write = vi.fn();
        const existing = existingOwner ? { id: "onboarding-" + operationId, ownerId: existingOwner } : null;
        mock.transaction.mockImplementationOnce(work => work({
          $queryRaw: async () => [{ id: "owner-b", displayName: "Owner B", organizationId: null }],
          $executeRaw: async () => 1,
          workspaceReceipt: { findUnique: async () => null, create: write },
          representative: { findFirst: async () => existing, create: write },
        }));
        const onboarding = { version: 1, requestId: operationId, step: 3, fields: ["产品"], customField: "",
          name: input.representativeName, services: "产品评审", tone: 2, avatarUrl };
        const response = await POST(new Request(request().url, {
          method: "POST", body: JSON.stringify({ ...input, onboarding }),
        }));
        expect(response.status).toBe(status);
        expect(response.headers.get("Cache-Control")).toBe("private, no-store");
        if (status === 409) expect(await response.json()).toMatchObject({ code: "WORKSPACE_CONFLICT" });
        expect(mock.transaction).toHaveBeenCalledOnce();
        expect(write).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });

  it.each([null, false, "", "not-a-uuid", {}])("rejects missing or invalid operation IDs (%j)", async key => {
    mock.auth.mockResolvedValue({ ownerId: "owner-b" });
    const response = await POST(request(key));
    expect(response.status).toBe(400);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(mock.create).not.toHaveBeenCalled();
  });

  it("rejects legacy requests, reports key conflicts and hides storage errors", async () => {
    mock.auth.mockResolvedValue({ ownerId: "owner-b" });
    const legacy = new Request(request().url, { method: "POST", body: JSON.stringify(input) });
    expect((await POST(legacy)).status).toBe(400);
    expect(mock.create).not.toHaveBeenCalled();
    mock.create.mockRejectedValueOnce(new RepresentativeCreationConflictError());
    const conflict = await POST(request());
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get("Cache-Control")).toBe("private, no-store");
    mock.create.mockRejectedValueOnce(new Error("Private input"));
    const failed = await POST(request());
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain("Private input");
  });
});
