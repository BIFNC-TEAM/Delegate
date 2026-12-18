import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "../app/reps/[slug]/chat/skills/route";

const mocks = vi.hoisted(() => ({
  runtime: vi.fn(),
  principal: vi.fn(),
  revalidate: vi.fn(),
  list: vi.fn(),
  setCookie: vi.fn(),
}));

vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
vi.mock("@delegate/web-data", () => ({
  getPublicRepresentativeRuntime: mocks.runtime,
  listPublicClawHubSkillCatalog: mocks.list,
}));
vi.mock("../app/reps/[slug]/public-principal", () => ({
  resolvePublicAudienceRequestPrincipal: mocks.principal,
  publicAudiencePrincipalErrorStatus: (error: unknown) => error instanceof Error && error.message === "denied" ? 401 : null,
  setPublicAudienceSessionCookie: mocks.setCookie,
}));

const context = { params: Promise.resolve({ slug: "rep" }) };
function request(query = "") {
  return new Request("http://localhost/reps/rep/chat/skills" + query);
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.runtime.mockResolvedValue({ status: "available" });
  mocks.principal.mockResolvedValue({
    principal: { audienceIdentityId: "identity-from-session", audienceId: "audience-from-session" },
    sessionState: {},
    revalidate: mocks.revalidate,
  });
  mocks.list.mockResolvedValue({ skills: [], state: "complete", nextOffset: null, snapshotKey: "scope" });
});

describe("public ClawHub skill picker catalog", () => {
  it("takes conversation identity only from the resolved and revalidated principal", async () => {
    const response = await GET(request("?offset=24&audienceIdentityId=hidden&representativeVersionId=draft"), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(mocks.revalidate.mock.invocationCallOrder[0]!).toBeLessThan(mocks.list.mock.invocationCallOrder[0]!);
    expect(mocks.list).toHaveBeenCalledExactlyOnceWith({
      representativeSlug: "rep", audienceIdentityId: "identity-from-session", audienceId: "audience-from-session",
    }, 24);
    expect(await response.json()).toEqual({ skills: [], state: "complete", nextOffset: null, snapshotKey: "scope" });
  });

  it("leaves the workspace catalog untouched for an unpublished representative or invalid identity", async () => {
    mocks.runtime.mockResolvedValueOnce({ status: "unpublished" });
    expect((await GET(request(), context)).status).toBe(404);
    mocks.revalidate.mockRejectedValueOnce(new Error("denied"));
    const rejected = await GET(request(), context);
    expect(rejected.status).toBe(401);
    expect(mocks.list).not.toHaveBeenCalled();
    expect(await rejected.json()).toEqual({ error: "skill_catalog_unavailable" });
  });

  it("rejects malformed pagination before the catalog lookup", async () => {
    expect((await GET(request("?offset=-1"), context)).status).toBe(400);
    expect(mocks.runtime).not.toHaveBeenCalled();
  });
});
