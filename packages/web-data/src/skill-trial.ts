import { builtinTrialPacks, readBuiltinTrialRelease } from "./workspace/builtin-trial";
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { readPlatformSystemPrompt } from "@delegate/model-runtime/v2";
import { assertOwnerCanManageSkills } from "./owner-access";
import { prisma } from "./prisma";
import { clawHubSkillMatchingRules } from "./clawhub-skill-adapter";
export { refreshSkillPublication, validateSkillPublication } from "./skill-publication";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const trialRequired = () => new Error("Skill or draft changed. Run and confirm a new skill trial.");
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
        skillPack: { select: { source: true, slug: true } },
        workspaceInstall: { select: { id: true, ownerId: true, status: true, skillPackId: true, installedVersion: true,
          releases: { where: { status: "INSTALLED" }, select: {
            id: true, version: true, contentDigest: true, displayName: true, summary: true,
            instructionsSha256: true,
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
  const platformRevision = readPlatformSystemPrompt(true).revision;
  return { rep, builtins: builtinTrialPacks(ownerId, rep.skillPackLinks), platformRevision, fingerprint: digest([rep, model, clawHubSkillMatchingRules, platformRevision]) };
}

export async function confirmSkillTrial(input: { ownerId: string; slug: string; id: string }) {
  return prisma.$transaction(async tx => {
    const { rep, fingerprint } = await loadSkillTrialDraft(input.slug, input.ownerId, tx);
    const trial = await tx.representativeSkillTrial.findFirst({
      where: { id: input.id, representativeId: rep.id, ownerId: input.ownerId, consumedAt: null, configurationFingerprint: fingerprint },
      select: { releaseId: true, contentDigest: true, release: { select: {
        install: { select: { skillPack: { select: { source: true } } } },
      } } },
    });
    if (!trial) throw trialRequired();
    const source = trial.release.install.skillPack.source;
    if (source !== "CLAWHUB" && (source !== "BUILTIN" || !await readBuiltinTrialRelease(tx, {
      ownerId: input.ownerId, representativeId: rep.id, releaseId: trial.releaseId, contentDigest: trial.contentDigest,
    }))) throw trialRequired();
    const updated = await tx.representativeSkillTrial.updateMany({
      where: { id: input.id, representativeId: rep.id, ownerId: input.ownerId, consumedAt: null,
        configurationFingerprint: fingerprint },
      data: { confirmedAt: new Date() },
    });
    if (updated.count !== 1) throw trialRequired();
  }, { isolationLevel: "Serializable" });
}
