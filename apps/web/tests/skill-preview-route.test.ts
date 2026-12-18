import { describe, expect, it, vi } from "vitest";
import { ClawHubTextReleaseError } from "@delegate/registry";
import { GET } from "../app/api/dashboard/skills/preview/route";

const mocks = vi.hoisted(() => ({ registry: vi.fn(), access: vi.fn(), invalidate: vi.fn() }));
vi.mock("@delegate/registry", async importOriginal => ({
  ...await importOriginal<typeof import("@delegate/registry")>(),
  fetchClawHubTextRelease: mocks.registry,
}));
vi.mock("@delegate/web-data", () => ({
  assertOwnerCanManageSkills: vi.fn(),
  recordClawHubWorkspaceVerdictDenial: mocks.invalidate,
}));
vi.mock("../app/api/dashboard/auth", () => ({
  dashboardAuthErrorResponse: () => null, requireDashboardRepresentativeAccess: mocks.access,
}));
const request = (rep: string) => new Request("http://localhost/api/dashboard/skills/preview?slug=%40acme%2Fwriter&version=1.0.1&rep=" + rep);

describe("ClawHub preview trust", () => {
  it("shares a public lookup but invalidates each authorized workspace separately on a verified denial", async () => {
    mocks.access.mockResolvedValueOnce({ ownerId: "one" }).mockResolvedValueOnce({ ownerId: "two" });
    let reject!: (error: Error) => void;
    const response = new Promise((_, failure) => { reject = failure; });
    mocks.registry.mockReturnValueOnce(response);
    const checks = Promise.all([GET(request("a")), GET(request("b"))]);
    await vi.waitFor(() => expect(mocks.registry).toHaveBeenCalledTimes(1));
    const error = new ClawHubTextReleaseError("clawhub_verdict_expired");
    const denial = { ownerHandle: "acme", slug: "writer", version: "1.0.1", verdictObservedAt: 1234 };
    error.officialDenial = denial;
    reject(error);
    expect((await checks).map(r => r.status)).toEqual([422, 422]);
    expect(mocks.registry).toHaveBeenCalledTimes(1);
    for (const ownerId of ["one","two"]) expect(mocks.invalidate).toHaveBeenCalledWith({ ...denial, ownerId });
    expect(mocks.invalidate).toHaveBeenCalledTimes(2);
  });

  it("does not turn temporary failure or an unsupported file into a revocation", async () => {
    mocks.invalidate.mockClear();
    mocks.access.mockResolvedValue({ ownerId: "one" });
    mocks.registry.mockRejectedValueOnce(new Error("ClawHub request timed out"))
      .mockRejectedValueOnce(new ClawHubTextReleaseError("clawhub_unsupported_file"));
    expect((await GET(request("a"))).status).toBe(504);
    expect((await GET(request("a"))).status).toBe(422);
    expect(mocks.invalidate).not.toHaveBeenCalled();
  });
});
