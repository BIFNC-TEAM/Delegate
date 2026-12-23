import { createHash, randomUUID } from "node:crypto";
import { clawHubContentDigest } from "@delegate/registry";
import { afterAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/prisma";
import { listPublicClawHubSkillCatalog } from "../src/public-skill-catalog";
import { refreshPinnedSkillPublication, refreshSkillPublication } from "../src/skill-publication";
import * as verification from "../src/workspace-skill-content";

const enabled = process.env.DELEGATE_POSTGRES_E2E === "1";
if (enabled) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname) || !url.pathname.endsWith("_test")) {
    throw new Error("Catalog fixtures require a disposable local *_test database.");
  }
}

// Use the actual Prisma client, SQL and content verifier. Count JSON bytes returned
// by Prisma, excluding protocol overhead. Never record arguments or SQL parameters.
const counters = vi.hoisted(() => ({ sql: 0, bytes: 0, versions: 0 }));
vi.mock("../src/prisma", async importOriginal => {
  const original = await importOriginal<typeof import("../src/prisma")>();
  const { PrismaClient } = await import("@prisma/client");
  const client = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
  client.$on("query", () => { counters.sql++; });
  return { ...original, prisma: client.$extends({ query: {
    $allModels: { async $allOperations({ model, args, query }) {
      const result = await query(args);
      if (model === "RepresentativeVersion") counters.versions++;
      counters.bytes += Buffer.byteLength(JSON.stringify(result));
      return result;
    } },
  } }) };
});

(enabled ? describe : describe.skip)("public skill catalog with fresh trust evidence", () => {
  afterAll(async () => prisma.$disconnect());

  it("checks at most 100 exact versions per call and retains denials despite a failed batch", async () => {
    const scope = await seed(101);
    const lengths: number[] = [];
    let partial = false;
    type Item = { ownerHandle: string; slug: string; version: string };
    const registry = vi.fn(async (_url: unknown, init: RequestInit) => {
      const request = JSON.parse(String(init.body)) as { items: Item[] };
      lengths.push(request.items.length);
      const items = request.items.map(({ ownerHandle, slug, version }) => ({
        requestedOwnerHandle: ownerHandle, requestedSlug: slug, requestedVersion: version,
        publisherHandle: ownerHandle, slug, version, ok: true, decision: "pass",
        reasons: [], checkedAt: Date.now() - 1000, security: { status: "clean", passed: true },
      }));
      if (partial && items.length === 100) {
        Object.assign(items[0]!, { ok: false, decision: "fail" });
        items[1] = items[2]!; // Both a missing release and a duplicate verdict.
        Object.assign(items[3]!, { expiresAt: Date.now() - 1 });
      }
      return Response.json({ schema: "clawhub.skill.security-verdicts.v1", items });
    });
    vi.stubGlobal("fetch", registry);
    try {
      const checked = await refreshSkillPublication(scope.representativeSlug, scope.ownerId);
      expect(checked.size).toBe(101);
      expect(lengths).toEqual([100, 1]);
      partial = true;
      await expect(refreshPinnedSkillPublication({ representativeId: scope.repId, ownerId: scope.ownerId,
        snapshot: scope.snapshot })).rejects.toThrow("Skill verification");
      expect(lengths).toEqual([100, 1, 100, 1]);
      const rows = await prisma.workspaceSkillRelease.findMany({
        where: { id: { in: scope.snapshot.skills.slice(0, 4).map(skill => skill.releaseId) } },
        orderBy: { id: "asc" }, select: { registryTrustEvidence: true },
      });
      expect(rows).toHaveLength(4);
      const denied = rows.map(row => row.registryTrustEvidence);
      expect(denied).toEqual(expect.arrayContaining([
        expect.objectContaining({ verdictInvalidatedAt: expect.any(Number), verdictUnavailable: false }),
        expect.objectContaining({ verdictInvalidatedAt: expect.any(Number), verdictUnavailable: true }),
      ]));
      expect(denied.every(e => e && typeof e === "object" && "verdictInvalidatedAt" in e
        && typeof e.verdictInvalidatedAt === "number")).toBe(true);
      const page = await listPublicClawHubSkillCatalog(scope, 0);
      expect(page.state).toBe("partial");
      expect(page.skills.map(s => s.slug)).toEqual(scope.slugs.slice(4).sort((a, b) => a.localeCompare(b)).slice(0, 24));
      expect(registry).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllGlobals();
    }
  }, 30_000);

  it.each([1, 24, 100, 500])("reads one version for %i real published skills", async count => {
    const scope = await seed(count);
    const request = vi.fn(async () => { throw new Error("unexpected registry or model call"); });
    vi.stubGlobal("fetch", request);
    const verify = vi.spyOn(verification, "verifyWorkspaceClawHubTextContent");
    try {
      const expected = [...scope.slugs].sort((a, b) => a.localeCompare(b));
      const first = await listPublicClawHubSkillCatalog(scope, 0);
      for (const offset of [0, 24]) {
        const times = [];
        for (let sample = 0; sample < 20; sample++) {
          counters.sql = counters.versions = counters.bytes = 0;
          verify.mockClear();
          const started = performance.now();
          const result = await listPublicClawHubSkillCatalog(scope, offset);
          times.push(performance.now() - started);
          expect(result.state).toBe("complete");
          expect(result.snapshotKey).toBe(first.snapshotKey);
          expect(result.skills.map(skill => skill.slug)).toEqual(expected.slice(offset, offset + 24));
          expect(result.nextOffset).toBe(offset + 24 < count ? offset + 24 : null);
          expect(counters.versions).toBe(1);
          expect(counters.sql).toBeGreaterThan(0);
          expect(counters.sql).toBeLessThanOrEqual(4 + 7 * Math.ceil(count / 100));
          expect(verify).toHaveBeenCalledTimes(count);
          expect(request).not.toHaveBeenCalled();
        }
        const p95Ms = Number(times.sort((a, b) => a - b)[18]!.toFixed(2));
        console.info("catalog", JSON.stringify({ count, offset, ...counters, verifications: verify.mock.calls.length,
          external: request.mock.calls.length, p95Ms }));
      }
      await prisma.representativeSkillPack.updateMany({
        where: { representativeId: scope.repId, skillPack: { slug: expected[0]! } }, data: { enabled: false },
      });
      const after = await listPublicClawHubSkillCatalog(scope, 0);
      expect(after.snapshotKey).not.toBe(first.snapshotKey);
      expect(after.skills.map(s => s.slug)).toEqual(expected.slice(1, 25));
    } finally {
      verify.mockRestore();
      vi.unstubAllGlobals();
    }
  }, 60_000);
});

async function seed(count: number) {
  const prefix = randomUUID().slice(0, 12);
  const representativeSlug = "catalog-" + prefix;
  const owner = await prisma.owner.create({ data: { displayName: "Synthetic catalog owner" } });
  const rep = await prisma.representative.create({ data: {
    ownerId: owner.id, slug: representativeSlug, displayName: "Catalog", roleSummary: "Writing", tone: "Neutral",
    languages: ["en"], freeScope: [], paywalledIntents: [], handoffPrompt: "", allowedSkills: [], actionGate: {},
  } });
  const content = { instructions: "Rewrite without changing meaning.", textResources: [],
    contentIndex: { required: [], scenes: {}, evidence: {} } };
  const contentDigest = clawHubContentDigest(content);
  const instructionsSha256 = createHash("sha256").update(content.instructions).digest("hex");
  const items = Array.from({ length: count }, (_, i) => {
    const ownerHandle = prefix + "-" + (count - i);
    return { id: "pack-" + ownerHandle, slug: "@" + ownerHandle + "/writing", displayName: "Writing", ownerHandle,
      summary: "Polish", version: "1.0.0", source: "clawhub", releaseId: "release-" + ownerHandle,
      contentDigest, capabilityTags: [], enabled: true, executesCode: false, installStatus: "installed" };
  });
  await prisma.skillPack.createMany({ data: items.map(skill => ({
    id: skill.id, source: "CLAWHUB", slug: skill.slug, ownerHandle: skill.ownerHandle, displayName: skill.displayName,
    summary: skill.summary, capabilityTags: [],
  })) });
  await prisma.workspaceSkillInstall.createMany({ data: items.map(skill => ({
    id: "install-" + skill.id, ownerId: owner.id, skillPackId: skill.id, installedVersion: skill.version,
  })) });
  await prisma.workspaceSkillRelease.createMany({ data: items.map(skill => ({
    ...content, contentDigest, instructionsSha256, id: skill.releaseId, installId: "install-" + skill.id,
    version: skill.version, status: "INSTALLED", displayName: skill.displayName, summary: skill.summary,
    ownerHandle: skill.ownerHandle, capabilityTags: [], adoptedAt: new Date(), registryTrustEligible: true,
    registryVerified: true, registryTrustEvidence: { verdictObservedAt: Date.now() },
  })) });
  await prisma.representativeSkillPack.createMany({ data: items.map(skill => ({
    representativeId: rep.id, skillPackId: skill.id, workspaceInstallId: "install-" + skill.id,
    enabled: true, installStatus: "installed", installedVersion: skill.version, installedAt: new Date(),
  })) });
  const version = await prisma.representativeVersion.create({
    data: { representativeId: rep.id, versionNumber: 1, snapshot: { skills: items } },
  });
  await prisma.representative.update({ where: { id: rep.id }, data: { activeVersionId: version.id } });
  return { representativeSlug, repId: rep.id, ownerId: owner.id, snapshot: { skills: items }, audienceIdentityId: "visitor", audienceId: "web", slugs: items.map(i => i.slug) };
}
