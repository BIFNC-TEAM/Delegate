import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceEditorError } from "@delegate/web-data/workspace-editor";
import { GET } from "../app/api/dashboard/representatives/[slug]/versions/route";
import { POST } from "../app/api/dashboard/representatives/[slug]/originals/route";

const mocks = vi.hoisted(() => ({
  access: vi.fn(), manage: vi.fn(), preview: vi.fn(), confirm: vi.fn(),
  operations: vi.fn(), list: vi.fn(), publish: vi.fn(),
}));
vi.mock("../app/api/dashboard/auth", () => ({
  requireDashboardRepresentativeAccess: mocks.access,
  dashboardAuthErrorResponse: (e: unknown) =>
    e instanceof Error && e.message === "forbidden" ? Response.json({}, {status:403}) : null,
}));
vi.mock("@delegate/web-data", () => ({
  assertOwnerCanManageSkills: mocks.manage, reviewWorkbenchOriginal: mocks.preview,
  confirmWorkbenchOriginal: mocks.confirm, listWorkbenchOriginals: mocks.list,
  getRepresentativeOperationsSnapshot: mocks.operations,
  publishRepresentativeVersion: mocks.publish,
  WorkbenchPublicationConflict: class extends Error {},
}));

const origin = "https://dashboard.test";
const base = origin + "/api/dashboard/representatives/1234567/";
const context = { params: Promise.resolve({slug: "1234567"}) };
const scope = { ownerId: "creator", representativeSlug: "1234567" };
const ids = { previewId: crypto.randomUUID(), operationId: crypto.randomUUID() };
const preview = { action:"preview", assetId:"file", allow:true, expectedVersionNumber:2 };
const confirm = { action:"confirm", assetId:"file", allow:true, ...ids };
const submit = (body: unknown, from: string | null = origin) => POST(new Request(base + "originals", {
  method:"POST", headers: { ...(from && { origin: from }), "content-type":"application/json" },
  body: JSON.stringify(body),
}), context);

describe("independent download authorization for a published original", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("NEXT_PUBLIC_DASHBOARD_URL", origin);
    mocks.access.mockResolvedValue({ ownerId: "creator" });
    mocks.preview.mockResolvedValue({ previewId: ids.previewId, title:"报告", versionNumber:2,
      processingVersion:3, fingerprint:"1234abcd", allow:true });
    mocks.confirm.mockResolvedValue({allowed:true});
    mocks.operations.mockImplementation(async () => ({
      representative: { id:"onboarding-7", activeVersion:2 }, publicWebAvailable:true,
      publishedPreview:{knowledgeSettings:{files:[{id:"file",allowDownload:false}]}},
    }));
    mocks.list.mockResolvedValue([
      {id:"file",title:"报告",allowed:true,available:true,reason:null,processingVersion:3,fingerprint:"1234abcd"},
      {id:"gone",title:"旧文件",allowed:false,available:false,reason:"原件已更换",processingVersion:2,fingerprint:null},
    ]);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("shows current grants after independent authorization, even with a disabled snapshot flag", async () => {
    const response = await GET(new Request(base + "versions?preview=1"), context);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect((await response.json()).publishedPreview).toMatchObject({
      downloadableIds:["file"], originals:[{id:"file",allowed:true}, {id:"gone",reason:"原件已更换"}],
    });
    expect(mocks.list).toHaveBeenCalledWith({...scope,expectedVersionNumber:2});
  });
  it("keeps an owner grant manageable during a pause without advertising a public download", async () => {
    mocks.operations.mockResolvedValueOnce({representative:{id:"onboarding-7",activeVersion:2},
      publicWebAvailable:false, publishedPreview:{knowledgeSettings:{files:[]}}});
    const response = await GET(new Request(base + "versions?preview=1"),context);
    const {publishedPreview} = await response.json();
    expect(publishedPreview.originals[0].allowed).toBe(true);
    expect(publishedPreview.downloadableIds).toEqual([]);
  });
  it("does not resolve original metadata for the operations summary or an anonymous preview", async () => {
    await GET(new Request(base + "versions"),context);
    mocks.access.mockResolvedValue(null);
    await GET(new Request(base + "versions?preview=1"),context);
    expect(mocks.list).not.toHaveBeenCalled();
  });
  it.each([true,false])("reviews and confirms allow=%s without publishing a draft", async allow => {
    const response = await submit({...preview,allow});
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect((await response.json()).review).toMatchObject({previewId:ids.previewId,versionNumber:2});
    expect(mocks.preview).toHaveBeenCalledWith({...scope,assetId:"file",allow,expectedVersionNumber:2});
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect((await submit({...confirm,allow})).status).toBe(200);
    expect(mocks.confirm).toHaveBeenCalledWith({...scope,assetId:"file",allow,...ids});
    expect(mocks.manage).toHaveBeenCalledWith(scope.ownerId);
    expect(mocks.publish).not.toHaveBeenCalled();
  });
  it("rejects unexpected fields, incomplete confirmations and requests from other sites", async () => {
    for (const invalid of [{...confirm,ownerId:"other"}, {...preview,publicMode:true},
      {...confirm,operationId:undefined}, {...confirm,previewId:"stale"}, {...preview,allow:"true"}]) {
      expect((await submit(invalid)).status).toBe(400);
    }
    expect((await submit(confirm,null)).status).toBe(403);
    expect((await submit(preview,"https://other.test")).status).toBe(403);
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
  });
  it("requires current management permission and rejects stale confirmations", async () => {
    mocks.access.mockResolvedValueOnce(null);
    expect((await submit(confirm)).status).toBe(401);
    mocks.manage.mockRejectedValueOnce(new Error("forbidden"));
    expect((await submit(confirm)).status).toBe(403);
    expect(mocks.confirm).not.toHaveBeenCalled();
    mocks.confirm.mockRejectedValueOnce(new WorkspaceEditorError("WORKSPACE_CONFLICT"));
    const response = await submit(confirm);
    expect(response.status).toBe(409);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
});
