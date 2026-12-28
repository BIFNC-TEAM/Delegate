import { builtinSpreadsheetAnalysisSkill as sheet } from "@delegate/domain";
import { claw } from "./workspace-skill-fixture";
import type { Prisma } from "@prisma/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildBuiltinWorkspaceSkillReleaseData } from "../src/builtin-skill-releases";
import { workspaceSkillApprovalDigest, workspaceSkillInstructionsDigest as hash } from "../src/workspace-skill-content";
import { inspectDefaultInstalls } from "../src/workspace/default-eligibility";

const base = {
  ownerId: "owner", installStatus: "INSTALLED", reviewStatus: "APPROVED", installedVersion: "1.0.0",
  version: "1.0.0", adoptedAt: new Date(), ownerHandle: null, packOwner: null, approval: null,
  contentDigest: null, textResources: null, contentIndex: null,
};
const founder = {
  ...base, installId: "founder", skillPackId: "pack-core", source: "BUILTIN", slug: "founder-core",
  executesCode: false, packExecutes: false,
  ...buildBuiltinWorkspaceSkillReleaseData({ version: base.version, executesCode: false }),
};
const spreadsheet = {
  ...base, installId: "sheet", skillPackId: sheet.id, source: "BUILTIN", slug: sheet.slug,
  executesCode: true, packExecutes: true, ...buildBuiltinWorkspaceSkillReleaseData(sheet),
};

function transaction(rows: unknown[]) {
  const $queryRaw = vi.fn().mockResolvedValue(rows);
  return { $queryRaw, tx: { $queryRaw } as unknown as Prisma.TransactionClient };
}
async function inspect<T extends { installId: string }>(row: T) {
  return (await inspectDefaultInstalls(transaction([row]).tx, "owner", [row.installId])).get(row.installId);
}
const unavailable = { ok: false, reason: "unavailable" };
const untrusted = { ok: false, reason: "untrusted" };
const invalid = { ok: false, reason: "invalid" };

describe("default install checks before a representative exists", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("batches only the requested Owner's IDs, locks the source rows and returns no private text", async () => {
    const { tx, $queryRaw } = transaction([founder, spreadsheet, { ...claw(), ownerId: "other" }]);
    expect(await inspectDefaultInstalls(tx, "owner", [])).toEqual(new Map());
    const result = await inspectDefaultInstalls(tx, "owner", ["sheet", "edit", "founder", "sheet", "missing"]);
    expect($queryRaw).toHaveBeenCalledTimes(1);
    const [query, release, owner, ids] = $queryRaw.mock.calls[0]!;
    expect(release.sql).toBe("r.status = 'INSTALLED'");
    expect(query.join(" ")).toMatch(/i\."ownerId" = .*i\.id IN .*FOR SHARE/s);
    expect(owner).toBe("owner");
    expect(ids.values.sort()).toEqual(["edit", "founder", "missing", "sheet"]);
    expect(Object.fromEntries(result)).toEqual({
      founder: { ok: true, skillPackId: founder.skillPackId, version: "1.0.0", hasBody: false },
      sheet: { ok: true, skillPackId: sheet.id, version: "1.0.0", hasBody: true },
      edit: unavailable, missing: unavailable,
    });
  });

  it("never falls back to a summary or a different built-in", async () => {
    const tampered = "Replaced instructions";
    for (const row of [
      { ...spreadsheet, instructions: null, instructionsSha256: null },
      { ...spreadsheet, instructions: tampered, instructionsSha256: hash(tampered), provenanceDigest: hash(tampered) },
      { ...founder, instructions: "Injected", instructionsSha256: hash("Injected") },
      { ...founder, textResources: [{ path: "hidden.txt" }] },
      { ...spreadsheet, resources: ["skill://other"] },
      { ...founder, slug: "other" }, { ...founder, version: "2", installedVersion: "2" },
    ]) expect(await inspect(row)).toEqual(invalid);
  });

  it("accepts seeded built-ins but rejects conflicting trust records", async () => {
    expect(await inspect({ ...founder, registryTrustEvidence: null, signatureStatus: "UNAVAILABLE" })).toMatchObject({
      ok: true, hasBody: false,
    });
    expect(await inspect({ ...spreadsheet, registryTrustEvidence: {
      ...spreadsheet.registryTrustEvidence, version: "2.0.0",
    } })).toEqual(untrusted);
    expect(await inspect({ ...spreadsheet, approval: { status: "REJECTED" } })).toEqual(untrusted);
  });

  it("isolates missing, withdrawn, rejected and mismatched versions", async () => {
    for (const change of [
      { installStatus: "ARCHIVED" }, { reviewStatus: "REJECTED" }, { reviewStatus: "NEEDS_REVIEW" },
      { adoptedAt: null }, { installedVersion: "2.0.0" },
    ]) expect(await inspect({ ...spreadsheet, ...change })).toEqual(unavailable);
    for (const change of [{ registryVerified: false }, { registryTrustEligible: false }, { signatureStatus: "INVALID" }]) {
      expect(await inspect({ ...spreadsheet, ...change })).toEqual(untrusted);
    }
  });

  it("checks the installed version during update review, including approval if present", async () => {
    const row = claw();
    const approval = { status: "APPROVED", requestPayloadHash: workspaceSkillApprovalDigest(row.provenanceDigest, row.contentDigest) };
    const expected = { ok: true, skillPackId: "pack-edit", version: "1.0.0", hasBody: true };
    expect(await inspect(row)).toEqual(expected);
    expect(await inspect({ ...row, approval, reviewStatus: "NEEDS_REVIEW", installStatus: "UPDATE_AVAILABLE" })).toEqual(expected);
    expect(await inspect({ ...row, approval: { ...approval, status: "PENDING" } })).toEqual(untrusted);
    expect(await inspect({ ...row, approval: { ...approval, requestPayloadHash: "wrong" } })).toEqual(untrusted);
    expect(await inspect({ ...row, registryTrustEvidence: { ...row.registryTrustEvidence, legacyCompletion: true },
      approval: { ...approval, requestPayloadHash: row.provenanceDigest } })).toEqual(expected);
  });

  it("rejects corrupt records independently without ever refreshing a verdict", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const row = claw();
    for (const evidence of [
      null, [], { verdictObservedAt: Date.now() - 300_001 }, { verdictExpiresAt: Date.now() },
      { verdictObservedAt: Date.now() + 100_000 }, { verdictInvalidatedAt: Date.now() },
      { exactPublisherMatch: false }, { securityStatus: "malicious" }, { version: "2.0.0" }, { reasons: {} },
    ]) {
      const registryTrustEvidence = !evidence || Array.isArray(evidence) ? evidence : { ...row.registryTrustEvidence, ...evidence };
      expect(await inspect({ ...row, registryTrustEvidence })).toEqual(untrusted);
    }
    for (const change of [{ packOwner: "other" }, { executesCode: true }, { registryTrustSource: null },
      { signatureStatus: "INVALID" }, { registryTrustEligible: false, signatureStatus: "VERIFIED" }]) {
      expect(await inspect({ ...row, ...change })).toEqual(untrusted);
    }
    for (const change of [{ textResources: [] }, { instructions: null }, { contentIndex: {} },
      { instructionsSha256: "broken" }, { summary: "swapped" }, { contentDigest: "wrong" }]) {
      const result = await inspectDefaultInstalls(transaction([{ ...row, ...change }, founder]).tx, "owner", ["edit", "founder"]);
      expect(result.get("edit")).toEqual(invalid);
      expect(result.get("founder")?.ok).toBe(true);
    }
    expect(request).not.toHaveBeenCalled();
  });
});
