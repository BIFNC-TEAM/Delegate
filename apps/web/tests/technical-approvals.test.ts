import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  access: vi.fn(), list: vi.fn(), allowed: vi.fn(), resolve: vi.fn(), skill: vi.fn(),
}));
vi.mock("@delegate/web-data", () => ({
  getTechnicalApprovals: mocks.list, assertOwnerCanResolveApproval: mocks.allowed,
  resolveRepresentativeComputeApproval: mocks.resolve, resolveWorkspaceSkillApproval: mocks.skill,
}));
vi.mock("../app/api/dashboard/auth", () => ({
  requireDashboardRepresentativeAccess: mocks.access,
  dashboardAuthErrorResponse: (e: unknown) => e === "denied" ? new Response(null, { status: 403 }) : null,
}));
vi.mock("../app/api/dashboard/representatives/[slug]/compute/approvals/errors", () => ({
  computeApprovalApiErrorResponse: () => new Response(null, { status: 409 }),
}));
import { GET } from "../app/api/dashboard/representatives/[slug]/compute/technical/route";
import { PATCH } from "../app/api/dashboard/representatives/[slug]/compute/approvals/[approvalId]/route";

const context = { params: Promise.resolve({ slug: "7345109", approvalId: "test-action" }) };
const api = "http://localhost/api/dashboard/representatives/7345109/compute";
const approve = () => PATCH(new Request(api + "/approvals/test-action", {
  method: "PATCH", body: JSON.stringify({ resolution: "approved", resolvedBy: "spoof", toolArguments: { other: true } }),
}), context);
describe("technical approvals in advanced settings", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.access.mockResolvedValue({ ownerId: "owner" });
    mocks.allowed.mockResolvedValue("compute");
  });
  it("does not return approval details for missing or unauthorized owners", async () => {
    mocks.access.mockResolvedValueOnce(null).mockRejectedValueOnce("denied");
    for (const status of [401, 403]) {
      const response = await GET(new Request(api + "/technical"), context);
      expect(response.status).toBe(status);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
    expect(mocks.list).not.toHaveBeenCalled();
  });
  it("loads the current principal's private operation list", async () => {
    mocks.list.mockResolvedValue({ available: true, items: [] });
    const response = await GET(new Request(api + "/technical"), context);
    expect(await response.json()).toEqual({ available: true, items: [] });
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(mocks.list).toHaveBeenCalledWith("7345109", "owner");
  });
  it("never relays an injected identity or changed parameters to the broker", async () => {
    mocks.resolve.mockResolvedValue({ outcome: "approved" });
    expect((await approve()).status).toBe(200);
    expect(mocks.allowed).toHaveBeenCalledWith({ ownerId: "owner", representativeSlug: "7345109", approvalId: "test-action" });
    expect(mocks.resolve).toHaveBeenCalledWith({ representativeSlug: "7345109", approvalId: "test-action", resolution: "approved", resolvedBy: "owner" });
    expect(mocks.skill).not.toHaveBeenCalled();
  });
  it("denies an owner lacking the organization permission before dispatch", async () => {
    mocks.allowed.mockRejectedValue("denied");
    expect((await approve()).status).toBe(403);
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
});
