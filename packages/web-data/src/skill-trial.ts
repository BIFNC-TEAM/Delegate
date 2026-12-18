import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { skillPackSchema } from "@delegate/domain";
import { assertOwnerCanManageSkills } from "./owner-access";
import { prisma } from "./prisma";
import { clawHubSkillMatchingRules } from "./clawhub-skill-adapter";
import { clawHubVerdictDeadline, resolveClawHubRuntimeRelease } from "./clawhub-runtime-release";
import { verifyWorkspaceClawHubTextContent } from "./workspace-skill-content";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const trialRequired = () => new Error("Skill or draft changed. Run and confirm a new skill trial before publishing.");
type Client = Prisma.TransactionClient;

export async function loadSkillTrialDraft(slug: string, ownerId: string, tx: Client = prisma) {
  await assertOwnerCanManageSkills(ownerId, id => tx.owner.findUnique({
    where: { id }, select: { organizationId: true, organizationMember: { select: {
      organizationId: true, canApproveCompute: true, canManageBilling: true, canManagePolicies: true,
    } } },
  }));
  const rep = await tx.representative.findFirst({
    where: { slug, ownerId },
    select: {
      id: true, ownerId: true, activeVersionId: true, displayName: true, roleSummary: true, tone: true,
      agentBehavior: true, languages: true, allowedSkills: true, actionGate: true, publicMode: true,
      humanInLoop: true, handoffPrompt: true, computeEnabled: true, computeDefaultPolicyMode: true,
      computeNetworkMode: true, computeNetworkAllowlist: true, computeFilesystemMode: true,
      capabilityProfiles: { where: { isDefault: true, isManaged: false }, orderBy: { id: "asc" },
        select: { id: true, defaultDecision: true, rules: { orderBy: { id: "asc" }, select: { capability: true, decision: true } } } },
      mcpBindings: { where: { enabled: true }, orderBy: { id: "asc" }, select: { id: true, updatedAt: true } },
      skillPackLinks: { where: { enabled: true }, orderBy: { id: "asc" }, select: {
        id: true, updatedAt: true, skillPackId: true, installedVersion: true,
        workspaceInstall: { select: { id: true, ownerId: true, status: true,
          releases: { where: { status: "INSTALLED" }, select: {
            id: true, version: true, contentDigest: true, displayName: true, summary: true,
            capabilityTags: true, executesCode: true, ownerHandle: true, signatureStatus: true,
          } },
        } },
      } },
    },
  });
  if (!rep) throw trialRequired();
  // Do not bind a credential to refresh timestamps or to transient UI state.
  // Store only the final hash, never raw provider credentials or request options.
  const model = Object.entries(process.env).filter(([name]) =>
    /^DELEGATE_(?:V2_(?:MODEL_(?:ID|BASE_URL)|REASONING_PROFILE|TIMEZONE|CONTEXT_BYTES|TOOL_OUTPUT_BYTES|MODEL_TURNS|TOOL_CALLS|TOTAL_TOKENS|OUTPUT_TOKENS|FINAL_RESERVE_TOKENS|ATTEMPTS|DIRECT_TOOLS|TEMPERATURE|THINKING_TOKENS|ACTIVE_MS|FINAL_RESERVE_MS|TOOL_TIMEOUT_MS|COST_USD|READ_RETRIES|CONCURRENCY)|PI_CONTEXT_WINDOW_TOKENS|MODEL_PROVIDER|MODEL_FALLBACK_PROVIDER|[A-Z0-9]+_(?:BASE_URL|MODEL))$/.test(name)
  ).sort(([a], [b]) => a.localeCompare(b));
  return { rep, fingerprint: digest([rep, model, clawHubSkillMatchingRules]) };
}

export async function confirmSkillTrial(input: { ownerId: string; slug: string; id: string }) {
  return prisma.$transaction(async tx => {
    const { rep, fingerprint } = await loadSkillTrialDraft(input.slug, input.ownerId, tx);
    const updated = await tx.representativeSkillTrial.updateMany({
      where: { id: input.id, representativeId: rep.id, ownerId: input.ownerId, consumedAt: null,
        configurationFingerprint: fingerprint },
      data: { confirmedAt: new Date() },
    });
    if (updated.count !== 1) throw trialRequired();
  }, { isolationLevel: "Serializable" });
}

export async function refreshSkillPublication(slug: string, ownerId?: string) {
  if (!ownerId) return new Set<string>();
  const links = await prisma.representativeSkillPack.findMany({
    where: { enabled: true, representative: { slug, ownerId }, skillPack: { source: "CLAWHUB" } },
    select: { representativeId: true, workspaceInstall: { select: {
      releases: { where: { status: "INSTALLED", contentDigest: { not: null } },
        select: { id: true, contentDigest: true } },
    } } },
  });
  const checked = new Set<string>();
  for (const link of links) {
    for (const release of link.workspaceInstall?.releases ?? []) {
      if (!release.contentDigest) continue;
      const content = await resolveClawHubRuntimeRelease({ representativeId: link.representativeId,
        ownerId, releaseId: release.id, contentDigest: release.contentDigest, fresh: true });
      if (!content) throw new Error("Skill verification is unavailable. Recheck the skill before publishing.");
      checked.add(release.id + ":" + release.contentDigest);
    }
  }
  return checked;
}

export async function validateSkillPublication(tx: Client, input: {
  representativeSlug: string; ownerId?: string | undefined; checked: Set<string>;
  snapshot: Prisma.InputJsonObject; activeVersionId: string | null; representativeId: string;
}) {
  const pins = (Array.isArray(input.snapshot.skills) ? input.snapshot.skills : []).flatMap(value => {
    const parsed = skillPackSchema.safeParse(value);
    if (!parsed.success || parsed.data.source !== "clawhub") return [];
    const { id, releaseId, contentDigest, version } = parsed.data;
    return releaseId && contentDigest ? [{ id, releaseId, contentDigest, version }] : [];
  });
  let earliestDeadline = Infinity;
  const assertStillFresh = () => {
    if (Date.now() >= earliestDeadline) throw trialRequired();
  };
  if (!pins.length && !input.checked.size) return assertStillFresh;
  if (!input.ownerId || pins.length !== input.checked.size) throw trialRequired();
  const { rep, fingerprint } = await loadSkillTrialDraft(input.representativeSlug, input.ownerId, tx);
  if (rep.id !== input.representativeId || rep.activeVersionId !== input.activeVersionId) throw trialRequired();
  const prior = rep.activeVersionId ? await tx.representativeVersion.findFirst({
    where: { id: rep.activeVersionId, representativeId: rep.id }, select: { snapshot: true },
  }) : null;
  const old = prior?.snapshot as { skills?: unknown[] } | null;
  for (const pin of pins) {
    if (!input.checked.has(pin.releaseId + ":" + pin.contentDigest)) throw trialRequired();
    const release = await tx.workspaceSkillRelease.findFirst({
      where: { id: pin.releaseId, status: "INSTALLED", contentDigest: pin.contentDigest,
        registryTrustEligible: true, executesCode: false, adoptedAt: { not: null },
        install: { ownerId: input.ownerId, skillPackId: pin.id, status: { not: "ARCHIVED" },
          representativeBindings: { some: { representativeId: rep.id, enabled: true } } } },
    });
    const deadline = clawHubVerdictDeadline(release?.registryTrustEvidence);
    if (!release || !verifyWorkspaceClawHubTextContent(release) || deadline === null) throw trialRequired();
    earliestDeadline = Math.min(earliestDeadline, deadline);
    assertStillFresh();
    if (Array.isArray(old?.skills) && old.skills.some(s => {
      const item = skillPackSchema.safeParse(s);
      return item.success && item.data.enabled && item.data.id === pin.id && item.data.releaseId === pin.releaseId &&
        item.data.version === pin.version && item.data.contentDigest === pin.contentDigest;
    })) continue;
    const confirmation = await tx.representativeSkillTrial.updateMany({
      where: { ownerId: input.ownerId, representativeId: rep.id, releaseId: pin.releaseId,
        configurationFingerprint: fingerprint, contentDigest: pin.contentDigest, confirmedAt: { not: null }, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (!confirmation.count) throw trialRequired();
  }
  assertStillFresh();
  return assertStillFresh;
}
