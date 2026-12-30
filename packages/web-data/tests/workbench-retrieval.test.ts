import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localVersionSyncAllowed, workbenchRetrieval } from "../src/workbench-retrieval";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(), updateMany: vi.fn(), update: vi.fn(), create: vi.fn(),
  env: vi.fn(), completedJob: vi.fn(), lockWorkspace: vi.fn(),
}));
vi.mock("../src/workspace/scope", () => ({lockManagedWorkspace: mocks.lockWorkspace}));
vi.mock("../src/prisma", () => ({prisma: {
  $transaction: (callback: (db: unknown) => Promise<unknown>) => callback({
    representative: mocks,
    representativeContextSync: {create: mocks.create, findFirst: mocks.completedJob},
  }),
}}));
vi.mock("@delegate/openviking", () => ({resolveOpenVikingEnv: mocks.env}));

describe("owner-confirmed local version indexing", () => {
  const rep = {
    id:"onboarding-example", owner: { organizationId: null }, activeVersion:{id:"version", status:"PUBLISHED", versionNumber:3},
    openvikingEnabled:true, openvikingAutoRecall:false, openvikingLastSyncStatus:"disabled",
    openvikingLastSyncJobId:"previous", openvikingLastSyncItemCount:0,
  };
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("NODE_ENV","development");
    vi.stubEnv("DATABASE_URL","postgresql://localhost/delegate_post_test");
    vi.stubEnv("LOCAL_WORKBENCH_VERSION_SYNC","1");
    mocks.env.mockReturnValue({enabled:true, hasModelCredentials:true, baseUrl:"http://127.0.0.1:22933"});
    mocks.findFirst.mockResolvedValue(rep);
    mocks.create.mockResolvedValue({id:"new"});
    mocks.completedJob.mockResolvedValue({id:"previous"});
    mocks.updateMany.mockResolvedValue({count:1});
  });
  afterEach(() => vi.unstubAllEnvs());
  it("allows explicit recovery on a configured server without the local bypass", async () => {
    vi.stubEnv("NODE_ENV", "production");
    mocks.env.mockReturnValue({enabled:true, resourceSyncEnabled:true, hasModelCredentials:true});
    expect(await workbenchRetrieval("sample","owner",3)).toMatchObject({busy:true});
    expect(mocks.create).toHaveBeenCalledWith({data:expect.objectContaining({
      trigger:"owner_published_version", requestedVersionId:"version", requestedByOwnerId:"owner",
    })});
  });
  it.each(["enabled", "resourceSyncEnabled", "hasModelCredentials"])("does not bypass a server setting: %s", async key => {
    vi.stubEnv("NODE_ENV", "production");
    mocks.env.mockReturnValue({enabled:true, resourceSyncEnabled:true, hasModelCredentials:true, [key]:false});
    expect(await workbenchRetrieval("sample","owner",3)).toBeNull();
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it.each([
    ["NODE_ENV","production"], ["LOCAL_WORKBENCH_VERSION_SYNC",""],
    ["DATABASE_URL","postgresql://localhost/delegate_local"],
    ["DATABASE_URL","postgresql://db.invalid/delegate_post_test"],
  ])("fails closed on a mismatched %s", (key, value) => {
    vi.stubEnv(key, value);
    expect(localVersionSyncAllowed()).toBe(false);
  });
  it("does not enqueue on a read, stale confirmation or a race with another publication", async () => {
    expect(await workbenchRetrieval("sample","owner")).toMatchObject({canSync:true, indexed:false, recall:false});
    expect(await workbenchRetrieval("sample","owner",2)).toBeNull();
    expect(mocks.lockWorkspace).not.toHaveBeenCalled();
    expect(mocks.updateMany).not.toHaveBeenCalled();
    mocks.updateMany.mockResolvedValue({count:0});
    expect(await workbenchRetrieval("sample","owner",3)).toBeNull();
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it("binds a job to the owner, current published version and previous job", async () => {
    expect(await workbenchRetrieval("sample","owner",3)).toMatchObject({busy:true, indexed:false, canSync:false});
    expect(mocks.lockWorkspace).toHaveBeenCalledWith(expect.objectContaining({representative: mocks}), "owner", rep.id);
    expect(mocks.lockWorkspace).toHaveBeenCalledBefore(mocks.updateMany);
    expect(mocks.updateMany).toHaveBeenCalledBefore(mocks.create);
    expect(mocks.updateMany).toHaveBeenCalledWith(expect.objectContaining({where: expect.objectContaining({
      ownerId:"owner", activeVersionId:"version", openvikingLastSyncJobId:"previous",
    })}));
    expect(mocks.create).toHaveBeenCalledWith({data:expect.objectContaining({
      requestedVersionId:"version", requestedByOwnerId:"owner", trigger:"local_owner_version",
    })});
    expect(mocks.update).toHaveBeenCalledWith({where:{id:rep.id}, data:{openvikingLastSyncJobId:"new"}});
  });
  it.each(["pending","running","queued","succeeded"])("does not duplicate %s jobs", async status => {
    mocks.findFirst.mockResolvedValue({...rep, openvikingLastSyncStatus:status, openvikingLastSyncItemCount:1});
    expect(await workbenchRetrieval("sample","owner",3)).toBeNull();
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it("does not mistake an old generic sync for owner-approved retrieval", async () => {
    mocks.findFirst.mockResolvedValue({...rep, openvikingLastSyncStatus:"succeeded", openvikingLastSyncItemCount:4});
    mocks.completedJob.mockResolvedValue(null);
    expect(await workbenchRetrieval("sample","owner")).toMatchObject({canSync:true, indexed:false});
    expect(mocks.completedJob).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({
      id:"previous", representativeId:rep.id, requestedVersionId:"version", requestedByOwnerId:"owner",
      trigger:{in:["local_owner_version","owner_published_version"]},
    })}));
  });
});
