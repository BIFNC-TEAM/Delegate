import { randomUUID } from "node:crypto";
import { skillPackSchema, type SkillPack } from "@delegate/domain";
import { fetchClawHubVerdicts } from "@delegate/registry";
import {
  Prisma,
  SkillPackSource,
  WorkspaceSkillInstallStatus,
  WorkspaceSkillReleaseStatus,
  WorkspaceSkillReviewStatus,
  WorkspaceSkillSignatureStatus,
} from "@prisma/client";

import { prisma } from "./prisma";
import { verifyWorkspaceClawHubTextContent, workspaceSkillApprovalDigest } from "./workspace-skill-content";

const verdictValidityMs = 5 * 60 * 1000;
const rejectionRetryMs = 5_000;

type RuntimeReleaseInput = {
  representativeId: string;
  publishedVersionId?: string;
  releaseId: string;
  contentDigest: string;
  ownerId?: string;
  fresh?: boolean;
};

type RuntimeContent = NonNullable<ReturnType<typeof verifyWorkspaceClawHubTextContent>>;

export type ClawHubPin = Pick<SkillPack, "id" | "slug" | "ownerHandle"> & {
  releaseId: string;
  contentDigest: string;
  version: string;
};

type ReleaseScope = { representativeId: string; ownerId?: string; published: boolean };
const batchSize = 100;

// Never authorize a second entry through a different entry's release ID.
export function indexClawHubPins(snapshot: unknown) {
  const values = verdictEvidence(snapshot).skills;
  const pins = new Map<string, SkillPack & ClawHubPin>();
  const builtin: SkillPack[] = [];
  const livePackIds = new Set<string>();
  const seen = new Map<string, string>();
  const ambiguous = new Set<string>();
  let incomplete = !Array.isArray(values);
  for (const value of Array.isArray(values) ? values : []) {
    const parsed = skillPackSchema.safeParse(value);
    if (!parsed.success) {
      incomplete = true;
      continue;
    }
    const skill = parsed.data;
    // Legacy packs without immutable coordinates still need their live binding.
    if (skill.enabled && (skill.source !== "clawhub" || (!skill.releaseId && !skill.contentDigest))) {
      livePackIds.add(skill.id);
    }
    if (skill.enabled && skill.source === "builtin") builtin.push(skill);
    if (skill.source !== "clawhub" || !skill.enabled) continue;
    const { releaseId, version, contentDigest } = skill;
    if (!releaseId || !version || !contentDigest || skill.executesCode) {
      incomplete = true;
      continue;
    }
    const slug = skill.slug.startsWith("@") ? skill.slug : "@" + skill.ownerHandle + "/" + skill.slug;
    for (const key of ["pack:" + skill.id, "release:" + releaseId, "slug:" + slug.toLowerCase()]) {
      const prior = seen.get(key);
      if (prior) {
        ambiguous.add(prior);
        ambiguous.add(releaseId);
        incomplete = true;
      }
      seen.set(key, releaseId);
    }
    pins.set(releaseId, { ...skill, releaseId, version, contentDigest });
  }
  for (const key of ambiguous) pins.delete(key);
  return { pins, builtin, incomplete, livePackIds };
}

export async function readAuthorizedClawHubReleases(
  client: Prisma.TransactionClient, scope: ReleaseScope, ids: string[],
) {
  const rows = await client.workspaceSkillRelease.findMany({
    where: {
      id: { in: ids },
      executesCode: false, registryTrustEligible: true,
      signatureStatus: { not: WorkspaceSkillSignatureStatus.INVALID },
      adoptedAt: { not: null },
      status: scope.published
        ? { in: [WorkspaceSkillReleaseStatus.INSTALLED, WorkspaceSkillReleaseStatus.SUPERSEDED] }
        : WorkspaceSkillReleaseStatus.INSTALLED,
      install: {
        ...(scope.ownerId ? { ownerId: scope.ownerId } : {}),
        status: { not: WorkspaceSkillInstallStatus.ARCHIVED },
        OR: [
          { reviewStatus: WorkspaceSkillReviewStatus.APPROVED },
          {
            reviewStatus: WorkspaceSkillReviewStatus.NEEDS_REVIEW,
            status: WorkspaceSkillInstallStatus.UPDATE_AVAILABLE,
          },
        ],
        skillPack: { source: SkillPackSource.CLAWHUB },
        representativeBindings: { some: { representativeId: scope.representativeId, enabled: true } },
      },
    },
    select: {
      id: true, installId: true, version: true, ownerHandle: true, status: true,
      instructions: true, instructionsSha256: true, contentDigest: true, textResources: true,
      contentIndex: true, registryTrustEvidence: true, provenanceDigest: true,
      approvalRequest: { select: { status: true, requestPayloadHash: true } },
      install: {
        select: {
          ownerId: true, installedVersion: true,
          skillPack: { select: { id: true, slug: true, ownerHandle: true } },
          representativeBindings: {
            where: { representativeId: scope.representativeId, enabled: true },
            select: { id: true, skillPackId: true, installedVersion: true, representative: { select: { ownerId: true } } },
          },
        },
      },
    },
  });
  return new Map(rows.flatMap(release => {
    const { install } = release;
    const binding = install.representativeBindings[0];
    const publisher = release.ownerHandle ?? install.skillPack.ownerHandle;
    if (!binding || install.representativeBindings.length !== 1
      || binding.representative.ownerId !== install.ownerId || binding.skillPackId !== install.skillPack.id
      || (install.skillPack.ownerHandle && publisher !== install.skillPack.ownerHandle)
      || !publisher || (install.skillPack.slug.startsWith("@") && !install.skillPack.slug.startsWith("@" + publisher + "/"))
    ) return [];
    const content = verifyWorkspaceClawHubTextContent(release);
    if (!content) return [];
    // A previously published package may lose its approval independently of
    // the registry verdict. Use the same evidence for menus, intake and use.
    const approval = release.approvalRequest;
    if (approval) {
      const legacy = verdictEvidence(release.registryTrustEvidence).legacyCompletion === true;
      if (approval.status !== "APPROVED" || !release.provenanceDigest ||
        approval.requestPayloadHash !== workspaceSkillApprovalDigest(release.provenanceDigest, legacy ? null : content.contentDigest)) {
        return [];
      }
    }
    return [[release.id, { release, content }] as const];
  }));
}

type AuthorizedRow = NonNullable<ReturnType<Awaited<ReturnType<typeof readAuthorizedClawHubReleases>>["get"]>>;
type AuthorizedRelease = AuthorizedRow["release"];

export function matchesClawHubPin(release: AuthorizedRelease, pin: ClawHubPin) {
  const { skillPack } = release.install;
  return pin.id === skillPack.id && pin.slug === skillPack.slug
    && (!pin.ownerHandle || pin.ownerHandle === (release.ownerHandle ?? skillPack.ownerHandle))
    && pin.version === release.version && pin.releaseId === release.id && pin.contentDigest === release.contentDigest;
}

export async function resolveClawHubRuntimeRelease(input: RuntimeReleaseInput): Promise<RuntimeContent | null> {
  const result = await inspectClawHubRuntimeRelease(input);
  return result.status === "available" ? result.content : null;
}

export async function inspectClawHubRuntimeRelease(input: RuntimeReleaseInput): Promise<
  { status: "available"; content: RuntimeContent } | { status: "blocked" | "unavailable" }
> {
  if (!input.publishedVersionId && !input.ownerId) return { status: "blocked" };
  let pin: ClawHubPin | undefined;
  if (input.publishedVersionId) {
    const published = await prisma.representativeVersion.findFirst({
      where: { id: input.publishedVersionId, representativeId: input.representativeId, status: "PUBLISHED" },
      select: { snapshot: true },
    });
    pin = indexClawHubPins(published?.snapshot).pins.get(input.releaseId);
    if (!pin || pin.contentDigest !== input.contentDigest) return { status: "blocked" };
  }
  const scope = { ...input, published: !!input.publishedVersionId };
  const { authorized, unavailable } = await inspectClawHubBatch(scope, [pin ?? input], !!input.fresh);
  const result = authorized.get(input.releaseId);
  return result ? { status: "available", content: result.content }
    : { status: unavailable ? "unavailable" : "blocked" };
}

type Requested = Pick<ClawHubPin, "releaseId" | "contentDigest"> | ClawHubPin;

// The caller owns the immutable version. This function only reads mutable grants,
// release bytes and trust evidence. Refreshes never run inside a publishing transaction.
export async function inspectClawHubBatch(scope: ReleaseScope, requests: Requested[], fresh: boolean) {
  const authorized = new Map<string, { release: AuthorizedRelease; content: RuntimeContent }>();
  let unavailable = false;
  for (let i = 0; i < requests.length; i += batchSize) {
    const batch = requests.slice(i, i + batchSize);
    const ids = batch.map(pin => pin.releaseId);
    const read = () => readAuthorizedClawHubReleases(prisma, scope, ids).catch(error => {
      if (fresh) throw error;
      unavailable = true;
      return new Map<string, AuthorizedRow>();
    });
    let rows = await read();
    const pending: AuthorizedRelease[] = [];
    const now = Date.now();
    for (const pin of batch) {
      const row = rows.get(pin.releaseId);
      if (!row || row.content.contentDigest !== pin.contentDigest || ("slug" in pin && !matchesClawHubPin(row.release, pin))) continue;
      const evidence = verdictEvidence(row.release.registryTrustEvidence);
      if (!fresh && hasFreshVerdict(evidence, now)) continue;
      if (!fresh && typeof evidence.verdictInvalidatedAt === "number" && now - evidence.verdictInvalidatedAt < rejectionRetryMs) {
        if (evidence.verdictUnavailable === true) unavailable = true;
        continue;
      }
      pending.push(row.release);
    }
    const rejected = new Set<string>();
    if (pending.length) {
      const outcomes = await refreshRuntimeVerdicts(pending);
      for (const release of pending) {
        const outcome = outcomes.get(release.id);
        if (outcome !== "available") rejected.add(release.id);
        if (outcome === "unavailable") unavailable = true;
      }
      rows = await read();
      for (const before of pending) {
        const current = rows.get(before.id)?.release;
        if (!current || clawHubRevocationKey(before.registryTrustEvidence) !== clawHubRevocationKey(current.registryTrustEvidence)) {
          rejected.add(before.id);
        }
      }
    }
    for (const pin of batch) {
      const row = rows.get(pin.releaseId);
      if (!row || rejected.has(pin.releaseId) || row.content.contentDigest !== pin.contentDigest
        || ("slug" in pin && !matchesClawHubPin(row.release, pin))) continue;
      if (hasFreshVerdict(verdictEvidence(row.release.registryTrustEvidence), Date.now())) authorized.set(pin.releaseId, row);
    }
  }
  for (const [id, row] of authorized) {
    if (!hasFreshVerdict(verdictEvidence(row.release.registryTrustEvidence), Date.now())) {
      authorized.delete(id);
      unavailable = true;
    }
  }
  return { authorized, unavailable };
}

function verdictEvidence(value: unknown): Record<string, Prisma.InputJsonValue | undefined> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, Prisma.InputJsonValue | undefined>
    : {};
}

export function clawHubVerdictDeadline(value: unknown, now = Date.now()): number | null {
  const { verdictObservedAt, verdictInvalidatedAt, verdictExpiresAt } = verdictEvidence(value);
  if (
    typeof verdictObservedAt !== "number"
    || !Number.isSafeInteger(verdictObservedAt)
    || verdictObservedAt <= 0
    || verdictObservedAt > now
    || (verdictInvalidatedAt != null && (
      typeof verdictInvalidatedAt !== "number"
      || !Number.isSafeInteger(verdictInvalidatedAt)
      || verdictObservedAt <= verdictInvalidatedAt
    ))
    || (verdictExpiresAt != null && (
      typeof verdictExpiresAt !== "number"
      || !Number.isSafeInteger(verdictExpiresAt)
      || verdictExpiresAt <= verdictObservedAt
    ))
  ) return null;

  const maxAgeDeadline = verdictObservedAt + verdictValidityMs;
  return typeof verdictExpiresAt === "number" ? Math.min(verdictExpiresAt, maxAgeDeadline) : maxAgeDeadline;
}

function hasFreshVerdict(evidence: Record<string, unknown>, now: number) {
  return (clawHubVerdictDeadline(evidence, now) ?? 0) > now;
}

export function clawHubRevocationKey(value: unknown) {
  const evidence = verdictEvidence(value);
  return JSON.stringify([evidence.verdictInvalidatedAt, evidence.verdictInvalidationId]);
}

async function refreshRuntimeVerdicts(releases: AuthorizedRelease[]) {
  const outcomes = new Map<string, "available" | "unavailable" | "blocked">();
  const items = releases.map(release => {
    const { slug, ownerHandle } = release.install.skillPack;
    return { slug: slug.startsWith("@") ? slug : "@" + (release.ownerHandle ?? ownerHandle) + "/" + slug,
      version: release.version };
  });
  // The registry adapter authenticates each requested triple and returns one result
  // per request in order. Failure of one row must not discard a sibling's denial.
  const verdicts = await fetchClawHubVerdicts({ items }).catch(() => []);
  await Promise.all(releases.map(async (release, index) => {
    const verdict = verdicts[index];
    const item = items[index]!;
    if (!verdict || verdict.version !== item.version || "@" + verdict.ownerHandle + "/" + verdict.slug !== item.slug) {
      outcomes.set(release.id, "unavailable");
      return;
    }
    const positive = verdict.trusted && hasFreshVerdict(verdict, Date.now());
    const applied = await updateRegistryVerdictEvidence(release.id, evidence => {
      if (positive && verdict.trusted) {
        if (clawHubRevocationKey(evidence) !== clawHubRevocationKey(release.registryTrustEvidence)) return null;
        return mergeClawHubPositiveVerdict(evidence, {
          scanCheckedAt: verdict.scanCheckedAt, verdictObservedAt: verdict.verdictObservedAt,
          verdictExpiresAt: verdict.verdictExpiresAt ?? null,
        });
      }
      return mergeClawHubVerdictInvalidation(evidence, verdict.verdictObservedAt, verdict.trusted || verdict.knownBlocked);
    });
    outcomes.set(release.id, positive && applied ? "available"
      : !verdict.trusted && !verdict.knownBlocked ? "unavailable" : "blocked");
  }));
  return outcomes;
}

export async function recordClawHubWorkspaceVerdictDenial(input: {
  ownerId: string;
  ownerHandle: string;
  slug: string;
  version: string;
  verdictObservedAt: number;
}) {
  const qualified = `@${input.ownerHandle}/${input.slug}`;
  const targets = await prisma.workspaceSkillRelease.findMany({
    where: {
      version: input.version,
      OR: [{ ownerHandle: null }, { ownerHandle: input.ownerHandle }],
      install: {
        ownerId: input.ownerId,
        skillPack: {
          source: SkillPackSource.CLAWHUB,
          OR: [
            { slug: qualified },
            { slug: input.slug, ownerHandle: input.ownerHandle },
          ],
        },
      },
    },
    select: { id: true },
  });
  for (const target of targets) {
    await updateRegistryVerdictEvidence(target.id, (evidence) => (
      mergeClawHubVerdictInvalidation(evidence, input.verdictObservedAt, true)
    ));
  }
}

export function mergeClawHubPositiveVerdict(
  previous: unknown,
  incoming: Prisma.InputJsonObject,
): Prisma.InputJsonObject | null {
  const current = verdictEvidence(previous);
  const observedAt = typeof incoming.verdictObservedAt === "number" ? incoming.verdictObservedAt : 0;
  const invalidatedAt = typeof current.verdictInvalidatedAt === "number" ? current.verdictInvalidatedAt : 0;
  if (observedAt <= invalidatedAt) return null;

  const lastObservedAt = typeof current.verdictObservedAt === "number" ? current.verdictObservedAt : 0;
  const incomingExpiry = typeof incoming.verdictExpiresAt === "number" ? incoming.verdictExpiresAt : null;
  const currentExpiry = typeof current.verdictExpiresAt === "number" ? current.verdictExpiresAt : null;
  const merged = {
    ...current, ...incoming,
    verdictInvalidatedAt: invalidatedAt || null,
    verdictUnavailable: false,
  };
  if (observedAt < lastObservedAt) {
    return {
      ...merged,
      scanCheckedAt: current.scanCheckedAt ?? null,
      verdictObservedAt: lastObservedAt,
      verdictExpiresAt: currentExpiry,
    };
  }
  return {
    ...merged,
    verdictExpiresAt: observedAt === lastObservedAt && currentExpiry !== null
      ? Math.min(currentExpiry, incomingExpiry ?? currentExpiry)
      : incomingExpiry,
  };
}

function mergeClawHubVerdictInvalidation(
  current: Record<string, Prisma.InputJsonValue | undefined>,
  observedAt: number,
  knownBlocked: boolean,
): Prisma.InputJsonObject | null {
  const lastInvalidatedAt = typeof current.verdictInvalidatedAt === "number" ? current.verdictInvalidatedAt : 0;
  const lastObservedAt = typeof current.verdictObservedAt === "number" ? current.verdictObservedAt : 0;
  // A denial can be observed before a racing clean reply but commit after it.
  // That reply did not start after this denial and cannot supersede it.
  if (knownBlocked) observedAt = Math.max(observedAt, lastInvalidatedAt, lastObservedAt);
  else if (observedAt < Math.max(lastInvalidatedAt, lastObservedAt)) return null;
  if (!knownBlocked && observedAt === lastInvalidatedAt && current.verdictUnavailable === false) return null;
  return {
    ...current,
    verdictInvalidatedAt: observedAt,
    verdictInvalidationId: randomUUID(),
    verdictUnavailable: !knownBlocked,
  };
}

async function updateRegistryVerdictEvidence(
  releaseId: string,
  apply: (evidence: Record<string, Prisma.InputJsonValue | undefined>) => Prisma.InputJsonObject | null,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await prisma.workspaceSkillRelease.findUnique({
      where: { id: releaseId },
      select: { updatedAt: true, registryTrustEvidence: true },
    });
    if (!current) return;
    const evidence = apply(verdictEvidence(current.registryTrustEvidence));
    if (!evidence) return;
    const result = await prisma.workspaceSkillRelease.updateMany({
      where: {
        id: releaseId,
        updatedAt: current.updatedAt,
        registryTrustEvidence: { equals: current.registryTrustEvidence ?? Prisma.AnyNull },
      },
      data: { registryTrustEvidence: evidence },
    });
    if (result.count === 1) return true;
  }
  throw new Error("clawhub_runtime_verdict_write_conflict");
}
