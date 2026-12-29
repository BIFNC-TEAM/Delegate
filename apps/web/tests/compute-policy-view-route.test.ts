import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ read: vi.fn(), disable: vi.fn(), authorize: vi.fn(), authResponse: vi.fn() }));
vi.mock("@delegate/web-data", () => ({ getRepresentativeComputePolicyView: mocks.read, disableRepresentativeCompute: mocks.disable }));
vi.mock("../app/api/dashboard/auth", () => ({ requireDashboardRepresentativeAccess: mocks.authorize, dashboardAuthErrorResponse: mocks.authResponse }));
import { GET, POST } from "../app/api/dashboard/representatives/[slug]/compute/policy-view/route";
const request = () => GET(new Request("https://example.invalid/api/policy"), { params: Promise.resolve({ slug: "owned" }) });

describe("Owner-only compute policy route", () => {
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(() => { vi.clearAllMocks(); mocks.authorize.mockResolvedValue({ ownerId: "owner" }); mocks.authResponse.mockReturnValue(null); });
  it("checks representative access before reading and returns private no-store", async () => {
    mocks.read.mockResolvedValue({ state: "unpublished", runtimeCeiling: null });
    const result = await request();
    expect(result.status).toBe(200); expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.authorize).toHaveBeenCalledWith("owned"); expect(mocks.read).toHaveBeenCalledWith("owned");
    expect(mocks.authorize.mock.invocationCallOrder[0]).toBeLessThan(mocks.read.mock.invocationCallOrder[0]!);
  });
  it("performs no policy read for unauthorized access", async () => {
    mocks.authorize.mockRejectedValue(new Error("forbidden")); mocks.authResponse.mockReturnValue(new Response("Forbidden", { status: 403 }));
    expect((await request()).status).toBe(403); expect(mocks.read).not.toHaveBeenCalled();
  });
  it("does not expose private errors or fabricate policy after database failure", async () => {
    mocks.read.mockRejectedValue(new Error("SYNTHETIC_DATABASE_SECRET"));
    const result = await request(); expect(result.status).toBe(503);
    expect(await result.text()).not.toContain("SYNTHETIC_DATABASE_SECRET");
  });
  it("returns 404 when the representative disappeared", async () => {
    mocks.read.mockResolvedValue(null); expect((await request()).status).toBe(404);
  });
  it("keeps old disable requests valid and only permits an explicit same-origin stop", async () => {
    vi.stubEnv("NEXT_PUBLIC_DASHBOARD_URL", "https://owner.test");
    const old = { action: "disable", versionId: "version", authoritySequence: 5, operationId: crypto.randomUUID() };
    const post = (body: unknown, origin?: string) => POST(new Request("https://example.invalid/api/policy", {
      method: "POST", headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}) },
      body: JSON.stringify(body),
    }), { params: Promise.resolve({ slug: "owned" }) });
    mocks.disable.mockResolvedValue({ enabled: false });
    expect((await post(old)).status).toBe(200);
    expect(mocks.disable).toHaveBeenCalledWith("owner", "owned", old);
    const explicit = { ...old, stopRunning: true };
    expect((await post(explicit)).status).toBe(403);
    expect((await post(explicit, "https://foreign.test")).status).toBe(403);
    expect((await post(explicit, "https://owner.test")).status).toBe(200);
    expect(mocks.disable).toHaveBeenLastCalledWith("owner", "owned", explicit);
    mocks.authorize.mockResolvedValueOnce(null);
    expect((await post(explicit, "https://owner.test")).status).toBe(401);
    expect(mocks.disable).toHaveBeenCalledTimes(2);
  });
});
