import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WorkbenchPublicationConflict } from "@delegate/web-data";
import { SkillDeliveryBudgetError } from "@delegate/web-data/workspace-live";
import { PublicationReviewError } from "@delegate/web-data/workspace-publication";
import { POST as publish } from "../app/api/dashboard/representatives/[slug]/versions/route";
import { POST as restore } from "../app/api/dashboard/representatives/[slug]/versions/[versionId]/activate/route";

const run = vi.hoisted(() => vi.fn());
vi.mock("../app/api/dashboard/auth", () => ({
  requireDashboardRepresentativeAccess: async () => ({ ownerId: "owner" }),
  dashboardAuthErrorResponse: () => null,
}));
vi.mock("@delegate/web-data", () => ({
  assertOwnerCanManageSkills: async () => {},
  WorkbenchPublicationConflict: class extends Error {},
  previewRepresentativeVersion: run, publishRepresentativeVersion: run,
  previewRepresentativeRestore: run, activateRepresentativeVersion: run,
}));

const params = Promise.resolve({ slug: "support", versionId: "v1" });
const request = (body: object) => new Request("http://localhost/versions", { method: "POST", body: JSON.stringify(body) });
describe.each(["preview", "confirm"])("capacity at %s", action => {
  const body = action === "preview" ? { action } : { action, previewId: randomUUID(), operationId: randomUUID() };
  beforeEach(() => { run.mockReset(); });

  it("returns a correctable conflict for unsupported answer policies", async () => {
    run.mockRejectedValue(new PublicationReviewError("answer_policy_unsupported"));
    const response = await publish(request({ ...body, mode: "full" }), { params });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "answer_policy_unsupported" });
    expect(response.headers.get("Cache-Control")).toContain("no-store");
  });

  it.each([undefined, "@example/refund"])("identifies only the blocked source %s", async source => {
    run.mockRejectedValue(new SkillDeliveryBudgetError("Skill delivery exceeds the model budget. PRIVATE", source));
    for (const response of [await publish(request({ ...body, mode: "full" }), { params }), await restore(request(body), { params })]) {
      expect(response.status).toBe(409);
      const result = await response.json();
      expect(result).toMatchObject({ code: "skill_delivery_budget_exceeded", source: source ?? "AGENTS.md" });
      expect(JSON.stringify(result)).not.toContain("PRIVATE");
      expect(result).not.toHaveProperty("review");
      expect(response.headers.get("Cache-Control")).toContain("no-store");
    }
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("does not mistake unrelated exception text for a trusted source", async () => {
    run.mockRejectedValue(new Error("Skill delivery exceeds PRIVATE"));
    for (const response of [await publish(request({ ...body, mode: "full" }), { params }), await restore(request(body), { params })]) {
      expect(response.ok).toBe(false);
      expect(await response.text()).not.toMatch(/PRIVATE|skill_delivery_budget_exceeded/);
    }
  });
});


describe.each(["preview", "confirm"])("pricing conflicts at %s", action => {
  it("identifies an actionable conflict on publication and restoration without caching details", async () => {
    const body = action === "preview" ? { action } : { action, previewId: randomUUID(), operationId: randomUUID() };
    const failure = { code: "publication_price_conflict", error: "价格或人工权益校验未通过，请联系账务管理员。" };
    run.mockRejectedValue(Object.assign(new WorkbenchPublicationConflict(failure.error), { code: failure.code }));
    for (const response of [await publish(request({ ...body, mode: "full" }), { params }), await restore(request(body), { params })]) {
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual(failure);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
    }
  });
});
