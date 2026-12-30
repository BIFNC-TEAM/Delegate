import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ session: vi.fn(), owner: vi.fn(), store: vi.fn(), put: vi.fn() }));
vi.mock("../../../packages/web-data/src/prisma", () => ({
  prisma: { owner: { findUnique: mocks.owner } },
}));
vi.mock("@delegate/web-data", async () => import("../../../packages/web-data/src/owner-access"));
vi.mock("../app/api/dashboard/auth", async original => ({
  ...await original<typeof import("../app/api/dashboard/auth")>(),
  requireDashboardApiOwnerSession: mocks.session,
}));
vi.mock("@delegate/web-data/owner-avatar-storage", () => ({
  storeOwnerAvatar: mocks.store,
  MAX_AVATAR_FILE_BYTES: 5 * 1024 * 1024,
  AvatarUploadError: class extends Error {
    constructor(readonly status: number, message: string) {
      super(message);
    }
  },
}));
import { AvatarUploadError } from "@delegate/web-data/owner-avatar-storage";
import { POST } from "../app/api/dashboard/representatives/avatar/route";
beforeEach(() => {
  vi.resetAllMocks();
  mocks.session.mockResolvedValue({ ownerId: "owner-test" });
  mocks.owner.mockResolvedValue({ organizationId: null, organizationMember: null });
  mocks.store.mockImplementation(async (ownerId, _bytes, beforeWrite) => {
    await beforeWrite?.();
    mocks.put(ownerId);
    return { url: "https://dashboard.test/api/avatars/test" };
  });
});
const member = (canManagePolicies: boolean, organizationId = "team") => ({
  organizationId: "team",
  organizationMember: { organizationId, canManagePolicies, canManageBilling: false, canApproveCompute: false },
});

it.each([member(false), member(true, "elsewhere"), null])(
  "C018 rejects missing management authority before reading the avatar (%j)",
  async owner => {
    mocks.owner.mockResolvedValue(owner);
    const request = new Request("http://test", { method: "POST", body: "not-read" });
    const result = await POST(request);
    expect(result.status).toBe(403);
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(request.bodyUsed).toBe(false);
    expect(mocks.store).not.toHaveBeenCalled();
  },
);
it("C018 fails closed if the organization revokes management before storage", async () => {
  mocks.owner.mockResolvedValueOnce(member(true)).mockResolvedValueOnce(member(false));
  const result = await POST(new Request("http://test", { method: "POST", body: "image" }));
  expect(result.status).toBe(403);
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(mocks.owner).toHaveBeenCalledTimes(2);
  expect(mocks.put).not.toHaveBeenCalled();
});
it.each([[null, 401], [{ ownerId: "another-owner" }, 403]] as const)(
  "C018 rejects a lost or changed upload session (%j)",
  async (next, status) => {
    mocks.session.mockResolvedValueOnce({ ownerId: "owner-test" }).mockResolvedValueOnce(next);
    const result = await POST(new Request("http://test", { method: "POST", body: "image" }));
    expect(result.status).toBe(status);
    expect(mocks.put).not.toHaveBeenCalled();
  },
);
it("C018 requires only policy management from a matching organization", async () => {
  mocks.owner.mockResolvedValue(member(true));
  const result = await POST(new Request("http://test", { method: "POST", body: "image" }));
  expect(result.status).toBe(200);
  expect(mocks.owner.mock.calls.map(([input]) => input.where.id)).toEqual(["owner-test", "owner-test"]);
  expect(mocks.put).toHaveBeenCalledExactlyOnceWith("owner-test");
});
it("requires owner authentication", async () => {
  mocks.session.mockResolvedValue(null);
  expect(
    (await POST(new Request("http://test", { method: "POST", body: "x" })))
      .status,
  ).toBe(401);
  expect(mocks.store).not.toHaveBeenCalled();
});
it("limits actual bytes even when content-length is missing", async () => {
  expect(
    (
      await POST(
        new Request("http://test", {
          method: "POST",
          body: new Uint8Array(5 * 1024 * 1024 + 1),
        }),
      )
    ).status,
  ).toBe(413);
  expect(mocks.store).not.toHaveBeenCalled();
});
it("explains unavailable avatar storage without exposing provider details", async () => {
  mocks.store.mockRejectedValueOnce(
    new AvatarUploadError(503, "Tencent COS is not configured for avatars."),
  );
  const result = await POST(
    new Request("http://test", { method: "POST", body: "x" }),
  );
  expect(result.status).toBe(503);
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(await result.json()).toEqual({
    error: "头像存储服务尚未配置，请联系管理员后重试。",
  });
});
it("stores under the authenticated owner without altering the account profile", async () => {
  const result = await POST(
    new Request("http://test", {
      method: "POST",
      body: new Uint8Array([1, 2, 3]),
    }),
  );
  expect(result.status).toBe(200);
  expect(mocks.store).toHaveBeenCalledWith(
    "owner-test",
    Buffer.from([1, 2, 3]),
    expect.any(Function),
  );
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(await result.json()).toEqual({
    url: "https://dashboard.test/api/avatars/test",
  });
});
