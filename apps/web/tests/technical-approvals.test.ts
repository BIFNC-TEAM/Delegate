import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  access: vi.fn(), list: vi.fn(), allowed: vi.fn(), resolve: vi.fn(), skill: vi.fn(), stop: vi.fn(),
}));
vi.mock("@delegate/web-data", () => ({
  getTechnicalApprovals: mocks.list, assertOwnerCanResolveApproval: mocks.allowed,
  resolveRepresentativeComputeApproval: mocks.resolve, resolveWorkspaceSkillApproval: mocks.skill,
  stopTechnicalApproval: mocks.stop,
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
const stop = (extra = {}, origin = "http://localhost", query = "") => PATCH(new Request(api + "/approvals/test-action" + query, {
  method: "PATCH", headers: { Origin: origin, "Content-Type": "application/json" },
  body: JSON.stringify({ resolution: "stop", ...extra }),
}), context);
describe("technical approvals in advanced settings", () => {
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("NEXT_PUBLIC_DASHBOARD_URL", "http://localhost");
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
  it.each(["stop_requested", "unchanged"])("stops only the identified owner's original approval (%s)", async outcome => {
    mocks.stop.mockResolvedValue({ outcome });
    const response = await stop();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome });
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(mocks.stop).toHaveBeenCalledWith({ ownerId: "owner", representativeSlug: "7345109", approvalId: "test-action" });
    expect(mocks.skill).not.toHaveBeenCalled();
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
  it("requires a real owner, compute permission, original domain and same origin to stop", async () => {
    mocks.access.mockResolvedValueOnce(null);
    expect((await stop()).status).toBe(401);
    mocks.allowed.mockRejectedValueOnce("denied").mockResolvedValueOnce("skill_update");
    expect((await stop()).status).toBe(403);
    expect((await stop()).status).toBe(403);
    expect((await stop({}, "https://elsewhere.invalid")).status).toBe(403);
    expect(mocks.stop).not.toHaveBeenCalled();
    expect(mocks.skill).not.toHaveBeenCalled();
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
  it("rejects substituted stop targets, extra parameters and oversized requests", async () => {
    expect((await stop({ ownerId: "other" })).status).toBe(400);
    expect((await stop({ approvalId: "other" })).status).toBe(400);
    expect((await stop({}, "http://localhost", "?runId=other")).status).toBe(400);
    expect((await stop({ reason: "x".repeat(130 * 1024) })).status).toBe(413);
    expect(mocks.stop).not.toHaveBeenCalled();
  });
  it("handles an obsolete or non-V2 stop target without exposing the operation or falling back to approval", async () => {
    mocks.stop.mockRejectedValueOnce(Object.assign(new Error("private details"), { code: "P2025" }))
      .mockRejectedValueOnce(new Error("v2_approval_scope_changed"));
    for (let i = 0; i < 2; i++) {
      const response = await stop();
      expect(response.status).toBe(409);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.json()).toEqual({ error: "Task changed. Refresh the approval list." });
    }
    expect(mocks.skill).not.toHaveBeenCalled();
    expect(mocks.resolve).not.toHaveBeenCalled();
  });
});
