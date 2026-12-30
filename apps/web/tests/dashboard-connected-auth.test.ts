import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { proxy } from "../proxy";
import { GET, POST } from "../app/api/dashboard/knowledge-assets/route";
import { requireDashboardRepresentativeAccess } from "../app/api/dashboard/auth";

const auth = vi.hoisted(() => ({
  session: vi.fn(),
  assertAccess: vi.fn(),
  resolveOwner: vi.fn(),
  RepresentativeAccessError: class extends Error {
    constructor(message: string, public statusCode: number) { super(message); }
  },
}));
vi.mock("../app/auth/owner-session", () => ({ getOwnerAuthSession: auth.session }));
vi.mock("@delegate/web-data", () => ({
  RepresentativeAccessError: auth.RepresentativeAccessError,
  assertOwnerCanAccessRepresentative: auth.assertAccess,
  resolveKnowledgeLibraryOwnerId: auth.resolveOwner,
  KnowledgeLibraryError: class extends Error {},
}));

describe("database-backed dashboard authentication", () => {
  beforeEach(() => {
    vi.stubEnv("DATABASE_URL", "postgresql://localhost/dashboard_test");
    vi.stubEnv("DELEGATE_DASHBOARD_AUTH_MODE", "optional");
    auth.session.mockResolvedValue(null);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

  it("redirects anonymous pages and rejects anonymous APIs in the proxy", () => {
    const page = proxy(new NextRequest("http://localhost/dashboard?view=overview"));
    expect(page.headers.get("location")).toBe(
      "http://localhost/auth/login?actor=owner&returnTo=%2Fdashboard%3Fview%3Doverview",
    );
    expect(proxy(new NextRequest("http://localhost/api/dashboard/representatives")).status).toBe(401);
  });

  it("defers a v2-only cookie to the session authority, which rejects an invalid token", async () => {
    vi.stubEnv("DELEGATE_DASHBOARD_AUTH_MODE", "required");
    vi.stubEnv("DELEGATE_ACCOUNT_SESSION_MODE", "enforce");
    const response = proxy(new NextRequest("http://localhost/dashboard", {
      headers: { Cookie: "delegate_dashboard_session_v2=opaque" },
    }));
    expect(response.headers.get("x-middleware-next")).toBe("1");
    await expect(requireDashboardRepresentativeAccess("rep")).rejects.toMatchObject({ statusCode: 401 });
    expect(auth.assertAccess).not.toHaveBeenCalled();
  });

  it.each(["GET", "POST"])("rejects unauthenticated %s on uploads excluded from the proxy", async (method) => {
    const request = new Request("http://localhost/api/dashboard/knowledge-assets", {
      method,
      headers: { "x-delegate-representative": "rep", Cookie: "delegate_auth_session=invalid" },
    });
    const response = await (method === "GET" ? GET : POST)(request);
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(auth.resolveOwner).not.toHaveBeenCalled();
  });

  it("still checks representative access for an authenticated Owner", async () => {
    auth.session.mockResolvedValue({ actor: "owner", ownerId: "other" });
    auth.assertAccess.mockRejectedValueOnce(new auth.RepresentativeAccessError("Forbidden", 403));
    await expect(requireDashboardRepresentativeAccess("rep")).rejects.toMatchObject({ statusCode: 403 });
    expect(auth.assertAccess).toHaveBeenCalledWith({ ownerId: "other", representativeSlug: "rep" });
  });
});
