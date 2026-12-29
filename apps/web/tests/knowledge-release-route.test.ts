import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../app/api/dashboard/representatives/[slug]/versions/route";

const {access, preview, publish} = vi.hoisted(() => ({access:vi.fn(), preview:vi.fn(), publish:vi.fn()}));
vi.mock("../app/api/dashboard/auth", () => ({
  requireDashboardRepresentativeAccess:access, dashboardAuthErrorResponse:vi.fn(),
}));
vi.mock("@delegate/web-data", () => ({
  assertOwnerCanManageSkills:vi.fn(), previewRepresentativeVersion:preview, publishRepresentativeVersion:publish,
  getRepresentativeOperationsSnapshot:vi.fn(), listWorkbenchDownloads:vi.fn(),
  WorkbenchPublicationConflict:class extends Error {},
}));

describe("workbench publication consent", () => {
  const origin = "http://localhost:13101";
  const guard = { mode:"full", expectedRevision:11, expectedLatestVersion:2, expectedActiveVersion:2, expectedOwnerName:"Owner" };
  const ids = { previewId:crypto.randomUUID(), operationId:crypto.randomUUID() };
  const confirm = { action:"confirm", ...ids };
  const submit = (value:unknown, from=origin, stage:object=confirm) => POST(new Request(origin + "/api/dashboard/representatives/demo/versions", {
    method:"POST", headers:{origin:from,"content-type":"application/json"},
    body:JSON.stringify({...guard, ...stage, authorizeKnowledgeSync:value}),
  }), {params:Promise.resolve({slug:"demo"})});
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NEXT_PUBLIC_DASHBOARD_URL",origin);
    access.mockResolvedValue({ownerId:"creator"});
    preview.mockResolvedValue({previewId:ids.previewId});
    publish.mockResolvedValue({versionNumber:3});
  });
  afterEach(() => vi.unstubAllEnvs());
  it("previews and confirms identical consent and revision guards with the session owner", async () => {
    const response = await submit(true,origin,{action:"preview"});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({review:{previewId:ids.previewId}});
    expect(preview).toHaveBeenCalledWith({
      ...guard, ownerId:"creator", representativeSlug:"demo", changeSummary:"", authorizeKnowledgeSync:true,
    });
    expect(publish).not.toHaveBeenCalled();
    expect((await submit(true)).status).toBe(201);
    expect(publish).toHaveBeenCalledWith({
      ownerId:"creator",publishedBy:"creator",representativeSlug:"demo",
      ...guard, ...ids, changeSummary:"", authorizeKnowledgeSync:true,
    });
  });
  it.each([false,undefined])("publishes without indexing when consent is %s", async value => {
    expect((await submit(value)).status).toBe(201);
    expect(publish.mock.calls[0]?.[0]).not.toHaveProperty("authorizeKnowledgeSync");
  });
  it("rejects direct writes and a caller-supplied owner", async () => {
    expect((await submit(true,origin,{})).status).toBe(400);
    expect((await submit(true,origin,{...confirm,ownerId:"stranger"})).status).toBe(400);
    expect(publish).not.toHaveBeenCalled();
  });
  it("rejects malformed consent, a foreign origin, or a missing owner before writing", async () => {
    expect((await submit("true")).status).toBe(400);
    expect((await submit(true,"https://other.invalid")).status).toBe(403);
    expect((await submit(true,"https://other.invalid",{action:"preview"})).status).toBe(403);
    expect(preview).not.toHaveBeenCalled();
    access.mockResolvedValue(null);
    expect((await submit(true)).status).toBe(401);
    expect(publish).not.toHaveBeenCalled();
  });
});
