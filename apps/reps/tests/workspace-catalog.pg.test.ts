import { appendFileSync } from "node:fs";
import { describe, expect, it, vi, afterAll } from "vitest";
import { prisma } from "../../../packages/web-data/src/prisma";
import * as verification from "../../../packages/web-data/src/workspace-skill-content";
import { seedCatalog } from "../../../packages/web-data/tests/workspace-catalog-fixture";
import { GET as runEvents } from "../app/reps/[slug]/chat/runs/[runId]/events/route";
import { GET as chatEvents } from "../app/reps/[slug]/chat/events/route";
import { GET } from "../app/reps/[slug]/chat/skills/route";
import { getPublicRepresentativeRuntime } from "@delegate/web-data";

// Use the same route and fixtures on both revisions. Only the visitor cookie
// is synthetic for catalog requests. Measure Prisma result bytes, excluding PG protocol overhead.
const report = process.env.DELEGATE_CATALOG_REPORT;
const enabled = !!report && process.env.DELEGATE_WORKSPACE_PG_TEST === "1";
const baseline = process.env.DELEGATE_CATALOG_BASELINE === "1f809e0";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL!);
  if (url.hostname !== "127.0.0.1" || url.pathname !== "/workspace_test") throw Error("Expected isolated catalog database");
}
// Streams isolate admission from the unrelated wallet and message contents.
const streams = vi.hoisted(() => ({
  full: vi.fn(async () => ({ status: "completed" })),
  control: vi.fn(async () => ({ status: "canceled" })),
  history: vi.fn(async () => ({ freeRepliesUsed: 0, messages: [] })),
}));
vi.mock("@delegate/web-data", async importOriginal => ({
  ...await importOriginal<typeof import("@delegate/web-data")>(),
  getPublicGenerationRunSnapshot: streams.full,
  getPublicGenerationRunControlSnapshot: streams.control,
  getPublicConversationHistory: streams.history,
  resolvePublicAudienceWalletExternalUserId: async () => "fixture",
  getUserAgentWalletBalance: async () => null,
}));
vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
vi.mock("../app/reps/[slug]/public-principal", () => ({
  resolvePublicAudienceRequestPrincipal: async () => ({
    principal: { audienceId: "web", audienceIdentityId: "visitor" }, revalidate: async () => {},
  }),
  setPublicAudienceSessionCookie: () => {},
  publicAudiencePrincipalErrorStatus: () => undefined,
}));
const counts = vi.hoisted(() => ({ sql: 0, bytes: 0, versions: 0, releases: 0 }));
vi.mock("../../../packages/web-data/src/prisma", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../packages/web-data/src/prisma")>();
  const { PrismaClient } = await import("@prisma/client");
  const client = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
  client.$on("query", () => counts.sql++);
  return { ...actual, prisma: client.$extends({ query: {
    $allModels: { async $allOperations({ model, args, query }) {
      const result = await query(args);
      if (model === "WorkspaceSkillRelease") counts.releases++;
      counts.bytes += Buffer.byteLength(JSON.stringify(result));
      if (model === "RepresentativeVersion" && result && "snapshot" in Object(result)) counts.versions++;
      if (model === "Representative" && result && "activeVersion" in Object(result)
        && (result as { activeVersion?: { snapshot?: unknown } }).activeVersion?.snapshot) counts.versions++;
      return result;
    } },
  } }) };
});

describe.runIf(enabled)("published catalog GET from admission through paging", () => {
  afterAll(async () => prisma.$disconnect());
  it.skipIf(baseline)("never reads a release or snapshot to admit an event stream", async () => {
    const { representativeSlug: slug, repId } = await seedCatalog(24);
    const verify = vi.spyOn(verification, "verifyWorkspaceClawHubTextContent");
    const external = vi.fn(async () => { throw Error("Unexpected network request"); });
    vi.stubGlobal("fetch", external);
    const controller = new AbortController();
    try {
      counts.versions = counts.releases = 0;
      const context = { params: Promise.resolve({ slug, runId: "run" }) };
      const request = new Request("http://localhost/events");
      expect(await (await runEvents(request, context)).text()).toContain("completed");
      const stream = await chatEvents(new Request(request, { signal: controller.signal }), context);
      const reader = stream.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("event: conversation");
      controller.abort();
      await reader.closed;
      await prisma.representativeChannelBinding.updateMany({ where: { representativeId: repId },
        data: { desiredState: "PAUSED" } });
      expect(await (await runEvents(request, context)).text()).toContain("canceled");
      expect((await chatEvents(request, context)).status).toBe(423);
      expect(streams.full).toHaveBeenCalledTimes(1);
      expect(streams.control).toHaveBeenCalledTimes(1);
      expect(streams.history).toHaveBeenCalledTimes(1);
      expect(counts.versions).toBe(0);
      expect(counts.releases).toBe(0);
      expect(verify).not.toHaveBeenCalled();
      expect(external).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      verify.mockRestore();
      vi.unstubAllGlobals();
    }
  });
  it.each([1, 24, 100, 500])("%i same-name, distinct authorized publishers", async count => {
    const { representativeSlug: slug, slugs } = await seedCatalog(count);
    const expected = slugs.sort((a,b) => a.localeCompare(b));
    const verify = vi.spyOn(verification, "verifyWorkspaceClawHubTextContent");
    const external = vi.fn(async () => { throw Error("Unexpected network request"); });
    vi.stubGlobal("fetch", external);
    try {
      let snapshotKey: string | undefined;
      for (const offset of [0, 24]) {
        const times: number[] = [];
        for (let i = 0; i < 20; i++) {
          verify.mockClear();
          counts.sql = counts.bytes = counts.versions = counts.releases = 0;
          const start = performance.now();
          const response = await GET(new Request("http://localhost/reps/" + slug + "/chat/skills?offset=" + offset),
            { params: Promise.resolve({ slug }) });
          const result = await response.json();
          times.push(performance.now() - start);
          expect(response.status).toBe(200);
          expect(result.state).toBe("complete");
          expect(result.skills.map((s: { slug: string }) => s.slug)).toEqual(expected.slice(offset, offset + 24));
          expect(result.nextOffset).toBe(offset + 24 < count ? offset + 24 : null);
          snapshotKey ??= result.snapshotKey;
          expect(snapshotKey).toBeTruthy();
          expect(result.snapshotKey).toBe(snapshotKey);
          expect(external).not.toHaveBeenCalled();
          expect(counts.versions).toBe(baseline ? 2 * (count + 2) : 1);
          expect(verify).toHaveBeenCalledTimes(baseline ? count * 4 : count);
          if (!baseline) expect(counts.sql).toBeLessThanOrEqual(9 + 7 * Math.ceil(count / 100));
        }
        const p95Ms = Number(times.sort((a, b) => a - b)[18]!.toFixed(2));
        appendFileSync(report!, "catalog " + JSON.stringify({ count, offset, ...counts, checks: verify.mock.calls.length,
          external: external.mock.calls.length, p95Ms }) + "\n");
      }
      if (!baseline) {
        for (const includePublishedFaq of [true, false]) {
          counts.versions = 0;
          verify.mockClear();
          const result = await getPublicRepresentativeRuntime(slug, { includePublishedFaq });
          expect(result.status).toBe("available");
          if (result.status === "available") expect(result.setup.skillPacks).toHaveLength(count);
          expect(counts.versions).toBe(1);
          expect(verify).toHaveBeenCalledTimes(count);
          expect(external).not.toHaveBeenCalled();
        }
      }
    } finally {
      verify.mockRestore();
      vi.unstubAllGlobals();
    }
  }, 600_000);
});
