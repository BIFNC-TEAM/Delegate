import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runtime: vi.fn(), file: vi.fn(), revalidate: vi.fn(), principal: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
vi.mock("@delegate/web-data", () => ({
  getPublicRepresentativeRuntime: mocks.runtime, getPublicReplyFile: mocks.file,
}));
vi.mock("../app/reps/[slug]/public-principal", () => ({
  resolvePublicAudienceRequestPrincipal: mocks.principal,
  publicAudiencePrincipalErrorStatus: () => 401,
  setPublicAudienceSessionCookie: vi.fn(),
}));
import { GET } from "../app/reps/[slug]/chat/runs/[runId]/download/route";

const download = () => GET(new Request("http://localhost/reps/rep/chat/runs/run/download?inline=1"), {
  params: Promise.resolve({ slug: "rep", runId: "run" }),
});

describe("private reply file", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.runtime.mockResolvedValue({ status: "available" });
    mocks.principal.mockResolvedValue({
      principal: { audienceIdentityId: "identity", audienceId: "visitor" },
      sessionState: {}, revalidate: mocks.revalidate,
    });
    mocks.file.mockResolvedValue({ text: "你好", fileName: "result.md" });
  });

  it("binds the file to this visitor and returns a private download", async () => {
    const response = await download();
    expect(mocks.file).toHaveBeenCalledWith({
      representativeSlug: "rep", runId: "run", audienceIdentityId: "identity", audienceId: "visitor",
    });
    expect(mocks.revalidate).toHaveBeenCalledOnce();
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("Content-Disposition")).toBe('attachment; filename="result.md"');
    expect(response.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(await response.text()).toBe("你好");
  });

  it("denies paused representatives before reading any content", async () => {
    mocks.runtime.mockResolvedValue({ status: "paused" });
    expect((await download()).status).toBe(423);
    expect(mocks.file).not.toHaveBeenCalled();
  });

  it("does not return bytes after a session change or removal", async () => {
    mocks.revalidate.mockRejectedValueOnce(new Error("expired"));
    const response = await download();
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("");
    mocks.file.mockResolvedValue(null);
    expect((await download()).status).toBe(404);
  });
});
