import { skillPackSchema } from "@delegate/domain";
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
import { verifyWorkspaceClawHubTextContent } from "./workspace-skill-content";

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

const verdictRefreshes = new Map<string, Promise<void>>();

export async function resolveClawHubRuntimeRelease(input: RuntimeReleaseInput): Promise<RuntimeContent | null> {
  const result = await inspectClawHubRuntimeRelease(input);
  return result.status === "available" ? result.content : null;
}

export async function inspectClawHubRuntimeRelease(input: RuntimeReleaseInput): Promise<
  { status: "available"; content: RuntimeContent } | { status: "blocked" | "unavailable" }
> {
  if (!input.publishedVersionId && !input.ownerId) return { status: "blocked" };
  const initial = await readAuthorizedClawHubRelease(input);
  if (!initial) return { status: "blocked" };
  const evidence = verdictEvidence(initial.release.registryTrustEvidence);
  const now = Date.now();
  if (!input.fresh && hasFreshVerdict(evidence, now)) {
    return { status: "available", content: initial.content };
  }
  if (
    !input.fresh
    && typeof evidence.verdictInvalidatedAt === "number"
    && now - evidence.verdictInvalidatedAt < rejectionRetryMs
  ) {
    return { status: evidence.verdictUnavailable === true ? "unavailable" : "blocked" };
  }

  try {
    await refreshRuntimeVerdict(initial.release);
  } catch {
    return { status: "unavailable" };
  }
  const current = await readAuthorizedClawHubRelease(input);
  if (!current) return { status: "blocked" };
  const currentEvidence = verdictEvidence(current.release.registryTrustEvidence);
  if (hasFreshVerdict(currentEvidence, Date.now())) {
    return { status: "available", content: current.content };
  }
  return { status: currentEvidence.verdictUnavailable === true ? "unavailable" : "blocked" };
}

async function readAuthorizedClawHubRelease(input: RuntimeReleaseInput) {
  const release = await prisma.workspaceSkillRelease.findFirst({
    where: {
      id: input.releaseId,
      contentDigest: input.contentDigest,
      executesCode: false,
      registryTrustEligible: true,
      signatureStatus: { not: WorkspaceSkillSignatureStatus.INVALID },
      adoptedAt: { not: null },
      status: input.publishedVersionId
        ? { in: [WorkspaceSkillReleaseStatus.INSTALLED, WorkspaceSkillReleaseStatus.SUPERSEDED] }
        : WorkspaceSkillReleaseStatus.INSTALLED,
      install: {
        ...(input.ownerId ? { ownerId: input.ownerId } : {}),
        status: { not: WorkspaceSkillInstallStatus.ARCHIVED },
        OR: [
          { reviewStatus: WorkspaceSkillReviewStatus.APPROVED },
          {
            reviewStatus: WorkspaceSkillReviewStatus.NEEDS_REVIEW,
            status: WorkspaceSkillInstallStatus.UPDATE_AVAILABLE,
          },
        ],
        skillPack: { source: SkillPackSource.CLAWHUB },
        representativeBindings: {
          some: { representativeId: input.representativeId, enabled: true },
        },
      },
    },
    include: {
      install: {
        select: {
          ownerId: true,
          skillPack: { select: { id: true, slug: true, ownerHandle: true } },
          representativeBindings: {
            where: { representativeId: input.representativeId, enabled: true },
            select: { skillPackId: true, representative: { select: { ownerId: true } } },
          },
        },
      },
    },
  });
  if (
    !release
    || !release.install.representativeBindings.some(({ representative, skillPackId }) =>
      representative.ownerId === release.install.ownerId && skillPackId === release.install.skillPack.id)
  ) {
    return null;
  }
  if (input.publishedVersionId) {
    const published = await prisma.representativeVersion.findFirst({
      where: {
        id: input.publishedVersionId,
        representativeId: input.representativeId,
        status: "PUBLISHED",
      },
      select: { snapshot: true },
    });
    const publishedSnapshot = verdictEvidence(published?.snapshot);
    const snapshotSkills = Array.isArray(publishedSnapshot.skills) ? publishedSnapshot.skills : [];
    const isPinned = snapshotSkills.some((value) => {
      const parsed = skillPackSchema.safeParse(value);
      if (!parsed.success) return false;
      const skill = parsed.data;
      return skill.enabled
        && skill.source === "clawhub"
        && skill.id === release.install.skillPack.id
        && skill.slug === release.install.skillPack.slug
        && (!skill.ownerHandle || skill.ownerHandle === (release.ownerHandle ?? release.install.skillPack.ownerHandle))
        && skill.version === release.version
        && skill.releaseId === release.id
        && skill.contentDigest === release.contentDigest;
    });
    if (!isPinned) return null;
  }
  const content = verifyWorkspaceClawHubTextContent(release);
  return content ? { release, content } : null;
}

type AuthorizedRelease = NonNullable<Awaited<ReturnType<typeof readAuthorizedClawHubRelease>>>["release"];

function verdictEvidence(value: unknown): Record<string, Prisma.InputJsonValue | undefined> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, Prisma.InputJsonValue | undefined>
    : {};
}

function hasFreshVerdict(evidence: Record<string, unknown>, now: number) {
  const observedAt = evidence.verdictObservedAt;
  const invalidatedAt = evidence.verdictInvalidatedAt;
  return typeof observedAt === "number"
    && Number.isSafeInteger(observedAt)
    && observedAt <= now
    && now - observedAt < verdictValidityMs
    && (typeof invalidatedAt !== "number" || observedAt > invalidatedAt);
}

async function refreshRuntimeVerdict(release: AuthorizedRelease): Promise<void> {
  const existing = verdictRefreshes.get(release.id);
  if (existing) return existing;
  const refresh = writeRuntimeVerdict(release);
  verdictRefreshes.set(release.id, refresh);
  try {
    await refresh;
  } finally {
    verdictRefreshes.delete(release.id);
  }
}

async function writeRuntimeVerdict(release: AuthorizedRelease) {
  const storedSlug = release.install.skillPack.slug;
  const publisher = release.ownerHandle ?? release.install.skillPack.ownerHandle;
  if (!publisher) throw new Error("clawhub_runtime_publisher_missing");
  const slug = storedSlug.startsWith("@") ? storedSlug : `@${publisher}/${storedSlug}`;
  const [verdict] = await fetchClawHubVerdicts({ items: [{ slug, version: release.version }] });
  const attemptAt = Date.now();
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await prisma.workspaceSkillRelease.findFirst({
      where: { id: release.id, contentDigest: release.contentDigest },
      select: { updatedAt: true, registryTrustEvidence: true },
    });
    if (!current) return;
    const evidence = verdictEvidence(current.registryTrustEvidence);
    const lastInvalidatedAt = typeof evidence.verdictInvalidatedAt === "number" ? evidence.verdictInvalidatedAt : 0;
    const lastObservedAt = typeof evidence.verdictObservedAt === "number" ? evidence.verdictObservedAt : 0;
    const trusted = verdict?.trusted ? verdict : null;
    if (trusted && (
      trusted.verdictObservedAt <= lastInvalidatedAt
      || trusted.verdictObservedAt <= lastObservedAt
    )) {
      return;
    }
    const patch = trusted ? {
      scanCheckedAt: trusted.scanCheckedAt,
      verdictObservedAt: trusted.verdictObservedAt,
      verdictUnavailable: false,
    } : {
      verdictInvalidatedAt: Math.max(attemptAt, lastInvalidatedAt, lastObservedAt),
      verdictUnavailable: verdict?.trusted !== false || !verdict.knownBlocked,
    };
    const result = await prisma.workspaceSkillRelease.updateMany({
      where: { id: release.id, contentDigest: release.contentDigest, updatedAt: current.updatedAt },
      data: { registryTrustEvidence: { ...evidence, ...patch } },
    });
    if (result.count === 1) return;
  }
  throw new Error("clawhub_runtime_verdict_write_conflict");
}
