import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/dashboard/representatives/route";

const mock = vi.hoisted(() => ({ auth: vi.fn(), create: vi.fn() }));
vi.mock("../app/api/dashboard/auth", () => ({
  requireDashboardApiOwnerSession: mock.auth,
  dashboardAuthErrorResponse: () => null,
}));
vi.mock("@delegate/web-data", () => ({ createRepresentative: mock.create }));
const input = { ownerName: "Owner A", representativeName: "Support" };
const request = () => new Request("http://localhost/api/dashboard/representatives", {
  method: "POST", body: JSON.stringify({ ...input, ownerId: "owner-a" }),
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
    expect(mock.create).toHaveBeenCalledExactlyOnceWith(input, { ownerId: "owner-b" });
  });
});
