import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ access: vi.fn(), owner: vi.fn(), run: vi.fn() }));
vi.mock("../../../packages/web-data/src/prisma", () => ({
  prisma: { owner: { findUnique: mocks.owner } },
}));
vi.mock("@delegate/web-data", async () => import("../../../packages/web-data/src/owner-access"));
vi.mock("../app/api/dashboard/auth", async original => ({
  ...await original<typeof import("../app/api/dashboard/auth")>(),
  requireDashboardRepresentativeAccess: mocks.access,
}));
vi.mock("@delegate/model-runtime", async () => ({
  ownerDialogInput: (await import("../../../packages/model-runtime/src/owner-dialog")).ownerDialogInput,
  runOwnerDialog: mocks.run,
}));
import { POST } from "../app/api/dashboard/representatives/[slug]/owner-dialog/route";

const draft = { name: "顾问", ownerName: "林", intro: "", tone: "亲切", identity: "", faq: [], boundaries: [] };
const input = { question: "请更正式一些", history: [], draft };
const request = () => new Request("https://example.test/owner-dialog", {
  method: "POST", body: JSON.stringify({ ...input, ownerId: "forged" }),
});
const send = (body = request()) => POST(body, { params: Promise.resolve({ slug: "1234567" }) });
const member = (canManagePolicies: boolean, organizationId = "team") => ({
  organizationId: "team",
  organizationMember: { organizationId, canManagePolicies, canApproveCompute: false, canManageBilling: false },
});

describe("C018 owner dialog candidate generation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.access.mockResolvedValue({ ownerId: "creator" });
    mocks.owner.mockResolvedValue(member(true));
    mocks.run.mockResolvedValue({ type: "suggest", change: { kind: "tone", value: "正式" } });
  });

  it.each([member(false), member(true, "other")])("requires current management permission before reading the draft (%j)", async owner => {
    mocks.owner.mockResolvedValue(owner);
    const body = request();
    const response = await send(body);
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(body.bodyUsed).toBe(false);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("never forwards a draft after revocation or a change of owner during upload", async () => {
    mocks.owner.mockResolvedValueOnce(member(true)).mockResolvedValueOnce(member(false));
    expect((await send()).status).toBe(403);
    mocks.access.mockResolvedValueOnce({ ownerId: "creator" }).mockResolvedValueOnce({ ownerId: "another" });
    expect((await send()).status).toBe(403);
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("returns a suggestion only for the authenticated manager", async () => {
    mocks.access.mockResolvedValueOnce(null);
    expect((await send()).status).toBe(401);
    expect(mocks.run).not.toHaveBeenCalled();
    const response = await send();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ type: "suggest", change: { kind: "tone", value: "正式" } });
    expect(mocks.access).toHaveBeenCalledWith("1234567");
    expect(mocks.owner.mock.calls.map(([query]) => query.where.id)).toEqual(["creator", "creator"]);
    expect(mocks.run).toHaveBeenCalledExactlyOnceWith(input, expect.anything());
  });
});
