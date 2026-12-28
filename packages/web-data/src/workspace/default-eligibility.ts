import { builtinSkillCatalog, builtinFounderCoreSkill } from "@delegate/domain";
import { Prisma, type ApprovalRequest, type SkillPack, type WorkspaceSkillInstall, type WorkspaceSkillRelease } from "@prisma/client";
import { clawHubVerdictDeadline } from "../clawhub-runtime-release";
import { verifyWorkspaceClawHubTextContent, workspaceSkillApprovalDigest } from "../workspace-skill-content";
import { buildSkillReleaseDigest, parseWorkspaceSkillRuntimeRequirements } from "../skill-release-metadata";

export type DefaultInstallEligibility =
  | { ok: true; skillPackId: string; version: string; hasBody: boolean }
  | { ok: false; reason: "unavailable" | "untrusted" | "invalid" };

type InstalledRelease = Pick<WorkspaceSkillInstall, "ownerId" | "skillPackId" | "reviewStatus" | "installedVersion">
  & Pick<SkillPack, "slug" | "source">
  & Pick<WorkspaceSkillRelease,
    "installId" | "version" | "adoptedAt" | "ownerHandle" | "executesCode" | "signatureStatus"
    | "registryTrustSource" | "registryVerified" | "registryTrustEligible" | "registryTrustEvidence"
    | "instructions" | "instructionsSha256" | "resources" | "contentDigest" | "textResources" | "contentIndex"
    | "displayName" | "summary" | "capabilityTags" | "sourceUrl" | "verificationTier" | "runtimeRequirements" | "provenanceDigest">
  & {
    installStatus: WorkspaceSkillInstall["status"];
    packOwner: string | null;
    packExecutes: boolean;
    approval: Pick<ApprovalRequest, "status" | "requestPayloadHash"> | null;
  };

const unavailable = { ok: false, reason: "unavailable" } as const;
const untrusted = { ok: false, reason: "untrusted" } as const;
const invalid = { ok: false, reason: "invalid" } as const;

export function inspectBuiltin(row: Pick<InstalledRelease,
  "skillPackId" | "slug" | "version" | "registryTrustSource" | "registryTrustEvidence" | "registryTrustEligible"
  | "registryVerified" | "packExecutes" | "executesCode" | "instructions" | "instructionsSha256" | "contentDigest"
  | "textResources" | "contentIndex" | "resources" | "provenanceDigest" | "signatureStatus">): DefaultInstallEligibility {
  if (!row.registryVerified || !row.registryTrustEligible || row.signatureStatus === "INVALID") return untrusted;
  const { skillPackId, slug, version, registryTrustEvidence: evidence } = row;
  if (row.registryTrustSource !== "delegate_builtin" || row.packExecutes !== row.executesCode) return untrusted;
  if (row.contentDigest !== null || row.textResources !== null || row.contentIndex !== null) return invalid;
  if (slug === builtinFounderCoreSkill.slug && version === builtinFounderCoreSkill.version) {
    if (row.executesCode || row.instructions !== null || row.instructionsSha256 !== null
      || (row.resources !== null && (!Array.isArray(row.resources) || row.resources.length))) return invalid;
  } else {
    const standard = builtinSkillCatalog.find(item => item.slug === slug && item.version === version);
    if (!standard || row.executesCode !== standard.executesCode
      || !Array.isArray(row.resources) || row.resources.length !== standard.resources.length
      || !row.resources.every((resource, index) => resource === standard.resources[index])
      || row.instructions !== standard.instructions || row.instructionsSha256 !== standard.instructionsSha256
      || (row.provenanceDigest !== null && row.provenanceDigest !== standard.instructionsSha256)) return invalid;
    if (row.signatureStatus !== "VERIFIED") return untrusted;
  }
  // Seeded metadata-only installs can predate the structured built-in evidence.
  if (evidence !== null && (typeof evidence !== "object" || Array.isArray(evidence)
    || evidence.source !== row.registryTrustSource || evidence.version !== version
    || (evidence.instructionsSha256 ?? null) !== row.instructionsSha256)) return untrusted;
  return { ok: true, skillPackId, version, hasBody: row.instructions !== null };
}

function inspectClawHub(row: InstalledRelease): DefaultInstallEligibility {
  const { registryTrustEvidence: evidence, version, approval, provenanceDigest } = row;
  const publisher = row.ownerHandle ?? row.packOwner;
  if (row.executesCode || row.packExecutes || !publisher?.trim() || (row.packOwner && publisher !== row.packOwner)
    || (row.slug.startsWith("@") && !row.slug.startsWith("@" + publisher + "/"))
    || row.registryTrustSource !== "clawhub-verify-v1"
    || !evidence || typeof evidence !== "object" || Array.isArray(evidence)
    || evidence.source !== row.registryTrustSource || evidence.version !== version
    || evidence.verified !== true || evidence.exactVersionMatch !== true || evidence.exactPublisherMatch !== true
    || evidence.decision !== "pass" || evidence.securityStatus !== "clean" || evidence.verdictUnavailable === true
    || evidence.skillManifestFetched !== true || evidence.skillManifestParsed !== true
    || evidence.metadataOnlyAutoUpdateEligible !== true || !Array.isArray(evidence.reasons) || evidence.reasons.length) {
    return untrusted;
  }
  if (!row.instructions?.trim() || evidence.skillManifestDigest !== "sha256:" + row.instructionsSha256
    || !verifyWorkspaceClawHubTextContent(row)
    || !Array.isArray(row.capabilityTags) || !row.capabilityTags.every(tag => typeof tag === "string")) return invalid;

  // An old metadata-only release retains its original approval when its text is completed.
  const legacy = evidence.legacyCompletion === true;
  if (!legacy && provenanceDigest !== buildSkillReleaseDigest({
    slug: row.slug.startsWith("@") ? row.slug : "@" + publisher + "/" + row.slug,
    version, summary: row.summary, displayName: row.displayName, executesCode: row.executesCode,
    sourceUrl: row.sourceUrl ?? undefined, ownerHandle: row.ownerHandle ?? undefined,
    verificationTier: row.verificationTier ?? undefined, capabilityTags: row.capabilityTags,
    runtimeRequirements: parseWorkspaceSkillRuntimeRequirements(row.runtimeRequirements),
    manifestDigest: evidence.skillManifestDigest,
  })) return invalid;
  if (approval && (!provenanceDigest
    || approval.requestPayloadHash !== workspaceSkillApprovalDigest(provenanceDigest, legacy ? null : row.contentDigest))) {
    return untrusted;
  }
  return { ok: true, skillPackId: row.skillPackId, version, hasBody: true };
}

function inspect(row: InstalledRelease, pinned: boolean): DefaultInstallEligibility {
  if (row.installStatus === "ARCHIVED" || !row.adoptedAt || !row.version.trim() || (!pinned && row.version !== row.installedVersion)
    || (row.reviewStatus !== "APPROVED" && !(row.reviewStatus === "NEEDS_REVIEW" && row.installStatus === "UPDATE_AVAILABLE"))) {
    return unavailable;
  }
  if (!row.registryVerified || !row.registryTrustEligible || row.signatureStatus === "INVALID"
    || (row.approval && row.approval.status !== "APPROVED")) return untrusted;
  if (row.source === "BUILTIN") return inspectBuiltin(row);
  if (row.source === "CLAWHUB") return inspectClawHub(row);
  return invalid;
}

// Before creation there is no representative binding. Hold shared locks through the caller's
// writes, including on any update approval. The database allows one installed release per install.
export async function inspectDefaultInstalls(tx: Prisma.TransactionClient, ownerId: string, installIds: string[]) {
  return inspectReleases(tx, ownerId, installIds);
}

// Only the already-published pin may address a superseded release. This
// inspection never grants a new installation or replaces final live checks.
export async function inspectPinnedPatch(tx: Prisma.TransactionClient, ownerId: string,
  pin: { installId: string; releaseId: string; sourceDigest: string; version: string }) {
  const rows = await inspectReleases(tx, ownerId, [pin.installId], pin);
  return rows.get(pin.installId);
}

async function inspectReleases(tx: Prisma.TransactionClient, ownerId: string, installIds: string[],
  pin?: { releaseId: string; sourceDigest: string; version: string }) {
  const results = new Map<string, DefaultInstallEligibility>(installIds.map(id => [id, unavailable]));
  if (!results.size) return results;
  const rows = await tx.$queryRaw<InstalledRelease[]>`
    SELECT i."ownerId", i."skillPackId", i.status AS "installStatus", i."reviewStatus", i."installedVersion",
           p.source, p.slug, p."ownerHandle" AS "packOwner", p."executesCode" AS "packExecutes",
           r."installId", r.version, r."adoptedAt", r."ownerHandle", r."executesCode", r."signatureStatus",
           r."registryTrustSource", r."registryVerified", r."registryTrustEligible", r."registryTrustEvidence",
           r.instructions, r."instructionsSha256", r.resources, r."contentDigest", r."textResources", r."contentIndex",
           r."displayName", r.summary, r."capabilityTags", r."sourceUrl", r."verificationTier",
           r."runtimeRequirements", r."provenanceDigest",
           (SELECT jsonb_build_object('status', a.status, 'requestPayloadHash', a."requestPayloadHash")
              FROM "ApprovalRequest" a WHERE a."workspaceSkillReleaseId" = r.id FOR SHARE) AS approval
      FROM "WorkspaceSkillInstall" i
      JOIN "SkillPack" p ON p.id = i."skillPackId"
      JOIN "WorkspaceSkillRelease" r ON r."installId" = i.id AND ${pin
        ? Prisma.sql`r.status = 'SUPERSEDED' AND r.id = ${pin.releaseId} AND r.version = ${pin.version}
            AND r."contentDigest" = ${pin.sourceDigest} AND p.source = 'CLAWHUB'`
        : Prisma.sql`r.status = 'INSTALLED'`}
     WHERE i."ownerId" = ${ownerId} AND i.id IN (${Prisma.join([...results.keys()])})
     ORDER BY i.id FOR SHARE OF i, p, r`;
  for (const row of rows) {
    if (row.ownerId !== ownerId || !results.has(row.installId)) continue;
    results.set(row.installId, inspect(row, !!pin));
  }
  // Expiry can advance during verification. Never call the registry inside this transaction.
  const now = Date.now();
  for (const row of rows) {
    if (row.ownerId === ownerId && row.source === "CLAWHUB" && results.get(row.installId)?.ok
      && (clawHubVerdictDeadline(row.registryTrustEvidence, now) ?? 0) <= now) results.set(row.installId, untrusted);
  }
  return results;
}
