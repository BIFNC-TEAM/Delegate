import { createHash } from "node:crypto";
import { clawHubContentDigest } from "@delegate/registry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkPublicClawHubSkillSelection, listPublicClawHubSkillCatalog } from "../src/public-skill-catalog";
import { resolveClawHubRuntimeRelease } from "../src/clawhub-runtime-release";

const mocks = vi.hoisted(() => ({
  version: vi.fn(), batch: vi.fn(), find: vi.fn(), update: vi.fn(), request: vi.fn(),
}));
vi.mock("../src/conversation-platform", () => ({ resolveWebConversationSkillVersion: async () => "v1" }));
vi.mock("../src/prisma", () => ({ prisma: {
  representativeVersion: { findFirst: mocks.version },
  workspaceSkillRelease: { findMany: mocks.batch, findUnique: mocks.find, updateMany: mocks.update },
} }));

const scope = { audienceIdentityId: "visitor", audienceId: "audience", representativeSlug: "rep" };
const content = { instructions: "Rewrite.", textResources: [], contentIndex: { required: [], scenes: {}, evidence: {} } };
const contentDigest = clawHubContentDigest(content);
function entry(n: number) {
  const ownerHandle = "author-" + n;
  const skill = {
    id: "pack-" + n, slug: "@" + ownerHandle + "/same-name", ownerHandle, source: "clawhub",
    releaseId: "release-" + n, version: "1.0.0", displayName: "Writing", summary: "Polish",
    executesCode: false, contentDigest, capabilityTags: [], enabled: true, installStatus: "installed",
  };
  const release = {
    ...content, contentDigest, id: skill.releaseId, version: skill.version, ownerHandle,
    instructionsSha256: createHash("sha256").update(content.instructions).digest("hex"),
    registryTrustEvidence: { verdictObservedAt: Date.now() - 1 } as Record<string, unknown>,
    installId: "install-" + n, status: "INSTALLED", updatedAt: new Date(),
    install: {
      ownerId: "owner", skillPack: { id: skill.id, slug: skill.slug, ownerHandle },
      representativeBindings: [{ skillPackId: skill.id, representative: { ownerId: "owner" } }],
    },
  };
  return { skill, release };
}
function arrange(count: number) {
  const rows = Array.from({ length: count }, (_, i) => entry(i));
  mocks.version.mockResolvedValue({ representativeId: "rep", snapshot: { skills: rows.map(row => row.skill) } });
  mocks.batch.mockImplementation(({ where }) => rows.map(row => row.release).filter(row => where.id.in.includes(row.id)));
  return rows;
}

describe("scoped published skill catalog", () => {
  beforeEach(() => {
    vi.stubEnv("DATABASE_URL", "mock");
    vi.stubGlobal("fetch", mocks.request);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetAllMocks(); });

  it.each([1, 24, 100, 500])("reads the pinned version once and checks all %i entries before pagination", async count => {
    const rows = arrange(count);
    const expected = rows.map(r => r.skill.slug).sort((a, b) => a.localeCompare(b));
    for (const offset of [0, 24]) {
      vi.clearAllMocks();
      const page = await listPublicClawHubSkillCatalog(scope, offset);
      expect(page.skills.map(s => s.slug)).toEqual(expected.slice(offset, offset + 24));
      expect(page.state).toBe("complete");
      expect(page.nextOffset).toBe(count > offset + 24 ? offset + 24 : null);
      expect(mocks.version).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        where: { id: "v1", status: "PUBLISHED", representative: { slug: "rep" } },
      }));
      expect(mocks.batch).toHaveBeenCalledTimes(Math.ceil(count / 100));
      expect(mocks.request).not.toHaveBeenCalled();
      expect(JSON.stringify(page)).not.toContain(content.instructions);
    }
  });

  it("rejects mismatched or ambiguous coordinates, corrupt text and cross-owner bindings", async () => {
    const rows = arrange(6);
    rows[0]!.skill.version = "2.0.0";
    rows[1]!.skill.ownerHandle = "another";
    rows[2]!.release.instructions += " changed";
    rows[3]!.release.install.ownerId = "other";
    rows[4]!.skill.releaseId = rows[5]!.skill.releaseId;
    expect((await listPublicClawHubSkillCatalog(scope, 0)).skills).toEqual([]);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("binds a public choice to the effective revision without exposing its content", async () => {
    const { skill } = arrange(1)[0]!;
    const first = await listPublicClawHubSkillCatalog(scope, 0);
    const map = (id: string, format: number | string, confirmation = 0) => mocks.version.mockResolvedValue({
      representativeId: "rep", snapshot: { skills: [skill] },
      workspaceVersion: { confirmation, current: { id, content: { format, privateText: "never share" } } },
    });
    map("backfill", "legacy");
    expect(await listPublicClawHubSkillCatalog(scope, 0)).toEqual(first);
    map("backfill", "legacy", 2);
    const restored = await listPublicClawHubSkillCatalog(scope, 0);
    expect(restored.snapshotKey).not.toBe(first.snapshotKey);
    expect(JSON.stringify(restored)).not.toMatch(/backfill|never share/);
    map("private-first", 1);
    const current = await listPublicClawHubSkillCatalog(scope, 0);
    expect(current.snapshotKey).not.toBe(first.snapshotKey);
    expect(JSON.stringify(current)).not.toMatch(/private-first|never share/);
    const message = "$" + current.skills[0]!.choice + " rewrite";
    expect(await checkPublicClawHubSkillSelection(scope, message)).toBe(true);
    map("private-second", 1);
    expect(await checkPublicClawHubSkillSelection(scope, message)).toBe(false);
    expect((await listPublicClawHubSkillCatalog(scope, 0)).snapshotKey).not.toBe(current.snapshotKey);
  });

  it("rechecks authorization on explicit selection and each subsequent page", async () => {
    arrange(26);
    const first = await listPublicClawHubSkillCatalog(scope, 0);
    const message = "$" + first.skills[0]!.choice + " rewrite";
    expect(await checkPublicClawHubSkillSelection(scope, message)).toBe(true);
    mocks.batch.mockResolvedValue([]);
    expect(await checkPublicClawHubSkillSelection(scope, message)).toBe(false);
    expect((await listPublicClawHubSkillCatalog(scope, 24)).snapshotKey).not.toBe(first.snapshotKey);
  });

  it("keeps verified entries visible when another batch cannot be read", async () => {
    const rows = arrange(101);
    mocks.batch.mockRejectedValueOnce(new Error("batch unavailable"));
    const catalog = await listPublicClawHubSkillCatalog(scope, 0);
    expect(catalog.state).toBe("partial");
    expect(catalog.skills.map(skill => skill.slug)).toEqual([rows[100]!.skill.slug]);
    expect(mocks.version).toHaveBeenCalledTimes(1);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("refreshes expired verdicts in batches and marks a failed lookup partial", async () => {
    const rows = arrange(101);
    for (const { release } of rows) release.registryTrustEvidence = {};
    mocks.request.mockRejectedValue(new Error("offline"));
    expect(await listPublicClawHubSkillCatalog(scope, 0)).toMatchObject({ state: "partial", skills: [] });
    expect(mocks.version).toHaveBeenCalledTimes(1);
    expect(mocks.request.mock.calls.map(([, init]) => JSON.parse(init.body).items.length)).toEqual([100, 1]);
  });

  it("does not let a late clean reply overwrite revocation observed during the request", async () => {
    const [{ release, skill }] = arrange(1) as [ReturnType<typeof entry>];
    mocks.request.mockImplementation(async () => {
      mocks.find.mockResolvedValue({ ...release, registryTrustEvidence: { verdictInvalidatedAt: Date.now() - 1 } });
      return Response.json({ schema: "clawhub.skill.security-verdicts.v1", items: [{
        requestedOwnerHandle: skill.ownerHandle, requestedSlug: "same-name", requestedVersion: skill.version,
        publisherHandle: skill.ownerHandle, slug: "same-name", version: skill.version,
        ok: true, decision: "pass", reasons: [], checkedAt: Date.now() - 10,
        security: { status: "clean", passed: true },
      }] });
    });
    expect(await resolveClawHubRuntimeRelease({
      ownerId: "owner", representativeId: "rep", releaseId: release.id, contentDigest, fresh: true,
    })).toBeNull();
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.update).not.toHaveBeenCalled();
  });
});

describe("empty conversation publication budget", () => {
  it("checks required bytes, the selected patch and instructions separately from optional resources", async () => {
    const { assertSkillDeliveryFits } = await import("../src/skill-publication");
    const { skill } = entry(0);
    const text = '退回"39元"\n'.repeat(12000);
    const file = { path: "guide.md", text, size: Buffer.byteLength(text) };
    const optional = { ...content, textResources: [file] };
    const required = { ...optional, contentIndex: { ...content.contentIndex, required: [file.path] } };
    expect(() => assertSkillDeliveryFits(skill, optional, "", "")).not.toThrow();
    expect(() => assertSkillDeliveryFits(skill, required, "", "")).toThrow("Skill delivery exceeds");
    expect(() => assertSkillDeliveryFits(skill, optional, "", text)).toThrow("Skill delivery exceeds");
    expect(() => assertSkillDeliveryFits(skill, optional, text, "")).toThrow("Skill delivery exceeds");
  });
});
