import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/dashboard/representatives/[slug]/versions/route";

const {access, publish} = vi.hoisted(() => ({access:vi.fn(), publish:vi.fn()}));
vi.mock("../app/api/dashboard/auth", () => ({
  requireDashboardRepresentativeAccess:access, dashboardAuthErrorResponse:vi.fn(),
}));
vi.mock("@delegate/web-data", () => ({
  assertOwnerCanManageSkills:vi.fn(), publishRepresentativeVersion:publish,
  getRepresentativeOperationsSnapshot:vi.fn(), listWorkbenchDownloads:vi.fn(),
  WorkbenchPublicationConflict:class extends Error {},
}));

describe("workbench publication consent", () => {
  const origin = "http://localhost:13101";
  const submit = (value:unknown, from=origin) => POST(new Request(origin + "/api/dashboard/representatives/demo/versions", {
    method:"POST", headers:{origin:from,"content-type":"application/json"},
    body:JSON.stringify({expectedRevision:11,expectedLatestVersion:2,ownerId:"stranger",authorizeKnowledgeSync:value}),
  }), {params:Promise.resolve({slug:"demo"})});
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NEXT_PUBLIC_DASHBOARD_URL",origin);
    access.mockResolvedValue({ownerId:"creator"});
    publish.mockResolvedValue({versionNumber:3});
  });
  afterEach(() => vi.unstubAllEnvs());
  it("passes explicit consent with the authenticated owner and revision only", async () => {
    expect((await submit(true)).status).toBe(201);
    expect(publish).toHaveBeenCalledWith({
      ownerId:"creator",publishedBy:"creator",representativeSlug:"demo",
      expectedRevision:11,expectedLatestVersion:2,authorizeKnowledgeSync:true,
    });
  });
  it.each([false,undefined])("publishes without indexing when consent is %s", async value => {
    expect((await submit(value)).status).toBe(201);
    expect(publish.mock.calls[0]?.[0]).not.toHaveProperty("authorizeKnowledgeSync");
  });
  it("rejects malformed consent, a foreign origin, or a missing owner before writing", async () => {
    expect((await submit("true")).status).toBe(400);
    expect((await submit(true,"https://other.invalid")).status).toBe(403);
    access.mockResolvedValue(null);
    expect((await submit(true)).status).toBe(403);
    expect(publish).not.toHaveBeenCalled();
  });
});
