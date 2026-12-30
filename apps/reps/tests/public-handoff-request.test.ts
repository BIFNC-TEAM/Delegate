import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  principal: vi.fn(), revalidate: vi.fn(), runtime: vi.fn(), reserve: vi.fn(),
  network: vi.fn(), rate: vi.fn(), cookie: vi.fn(),
  ControlError: class extends Error {
    constructor(readonly code: string, message: string, readonly statusCode = 409) { super(message); }
  },
}));
vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
vi.mock("@delegate/web-data", async () => ({
  ...await import("../../../packages/web-data/src/request-workflow-body"),
  ...await import("../../../packages/web-data/src/service-request-contract"),
  getPublicRepresentativeRuntime: mocks.runtime, requestPublicAudienceHandoff: mocks.reserve,
  enforcePublicChatNetworkAdmission: mocks.network, enforcePublicChatPrincipalAdmission: mocks.rate,
  PublicAudienceHandoffControlError: mocks.ControlError, PublicChatRateLimitError: class extends Error {},
}));
vi.mock("../app/reps/[slug]/public-principal", () => ({
  resolvePublicAudienceRequestPrincipal: mocks.principal,
  publicAudiencePrincipalErrorStatus: (error: unknown) => error instanceof Error && error.message === "revoked" ? 401 : null,
  setPublicAudienceSessionCookie: mocks.cookie,
}));
vi.mock("../app/reps/[slug]/public-auth", () => ({ resolveRepresentativePublicBaseUrl: () => new URL("https://visitor.test") }));
vi.mock("../app/reps/[slug]/public-client-address", () => ({ resolvePublicChatClientAddress: () => "127.0.0.1" }));

import { publicCheckoutScope } from "../app/reps/[slug]/public-checkout-scope";
import { POST } from "../app/reps/[slug]/handoff/route";
const slug = "2345678";
const body = { action: "request", requestId: crypto.randomUUID() };
const principal = { mode: "authenticated", audienceIdentityId: "visitor", audienceId: "web", sourceIdentityLinkId: "link" };
function send(payload: unknown = body, origin = "https://visitor.test", scope = publicCheckoutScope(slug, principal.audienceIdentityId)) {
  return POST(new Request("https://visitor.test/reps/2345678/handoff", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin, ...(scope && { "X-Delegate-Checkout-Scope": scope }) },
    body: JSON.stringify(payload),
  }), { params: Promise.resolve({ slug }) });
}
describe("C018 explicit Web handoff", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.runtime.mockResolvedValue({ status: "available", setup: { id: "onboarding-test" } });
    mocks.principal.mockResolvedValue({ principal, revalidate: mocks.revalidate, sessionState: {} });
    mocks.reserve.mockResolvedValue({ status: "waiting_human", replayed: false, handoffId: "internal" });
  });
  it.each(["", publicCheckoutScope(slug, "other")])("fails closed on a missing or stale page identity %s", async scope => {
    expect((await send(body, undefined, scope)).status).toBe(409);
    expect(mocks.reserve).not.toHaveBeenCalled();
  });
  it("uses only the verified identity and request id and returns a private receipt", async () => {
    const result = await send();
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toContain("no-store");
    expect(await result.json()).toEqual({ status: "waiting_human", replayed: false, handoffId: "internal" });
    expect(mocks.revalidate).toHaveBeenCalled();
    expect(mocks.rate).toHaveBeenCalledWith(expect.objectContaining({ representativeId: "onboarding-test", audienceIdentityId: "visitor" }));
    expect(mocks.reserve).toHaveBeenCalledWith({ representativeSlug: slug, requestId: body.requestId,
      audienceIdentityId: "visitor", audienceId: "web", sourceIdentityLinkId: "link" });
  });
  it.each([{ message: "free question" }, { audienceId: "other" }, { conversationId: "other" },
    { action: "cancel_request" }, { requestId: "not-an-id" }, { queueGeneration: true }])("rejects extra or invalid input %j", async patch => {
    expect((await send({ ...body, ...patch })).status).toBe(400);
    expect(mocks.reserve).not.toHaveBeenCalled();
  });
  it("rejects cross-site requests and large bodies before reservation", async () => {
    expect((await send(body, "https://wrong.test")).status).toBe(403);
    expect((await send({ ...body, text: "a".repeat(131073) })).status).toBe(413);
    expect(mocks.reserve).not.toHaveBeenCalled();
  });
  it.each([null, { ...principal, mode: "anonymous" }, { ...principal, sourceIdentityLinkId: null }])(
    "requires a verified login and a link (%j)", async value => {
      mocks.principal.mockResolvedValue(value && { principal: value, revalidate: mocks.revalidate });
      expect((await send()).status).toBe(401);
      expect(mocks.reserve).not.toHaveBeenCalled();
    });
  it("blocks a revoked login or a paused representative", async () => {
    mocks.revalidate.mockRejectedValueOnce(new Error("revoked"));
    expect((await send()).status).toBe(401);
    mocks.runtime.mockResolvedValue({ status: "paused" });
    expect((await send()).status).toBe(423);
    expect(mocks.reserve).not.toHaveBeenCalled();
  });
  it("never falls through to AI when the handoff balance is exhausted", async () => {
    mocks.reserve.mockRejectedValue(new mocks.ControlError("handoff_entitlement_required", "private", 402));
    const result = await send();
    expect(result.status).toBe(402);
    expect(await result.json()).toEqual({ code: "handoff_entitlement_required" });
  });
});
