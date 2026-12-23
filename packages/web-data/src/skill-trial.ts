import { renderAgentsPrompt } from "./workspace/agents-merge";
import { trialAgentsPrompt } from "./workspace/editor";
import { selectedPatchLayers } from "./workspace/patches";
import { builtinTrialPacks, readBuiltinTrialRelease } from "./workspace/builtin-trial";
import { lockManagedWorkspace } from "./workspace/scope";
import { inspectDefaultInstalls } from "./workspace/default-eligibility";
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { readPlatformSystemPrompt } from "@delegate/model-runtime/v2";
import { assertOwnerCanManageSkills } from "./owner-access";
import { prisma } from "./prisma";
import { clawHubSkillMatchingRules } from "./clawhub-skill-adapter";
export { refreshSkillPublication, validateSkillPublication } from "./skill-publication";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const trialRequired = () => new Error("Skill or draft changed. Run and confirm a new skill trial.");
type Client = Prisma.TransactionClient;

export async function loadSkillTrialDraft(slug: string, ownerId: string, tx: Client = prisma, releaseId?: string) {
  await assertOwnerCanManageSkills(ownerId, id => tx.owner.findUnique({
    where: { id }, select: { organizationId: true, organizationMember: { select: {
      organizationId: true, canApproveCompute: true, canManageBilling: true, canManagePolicies: true,
    } } },
  }));
  const rep = await tx.representative.findFirst({
    where: { slug, ownerId },
    select: {
      id: true, ownerId: true, activeVersionId: true, lifecycleState: true, displayName: true, roleSummary: true, tone: true,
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
  const { prompt, instructionSources } = await trialAgentsPrompt(tx, rep);
  const link = releaseId ? rep.skillPackLinks.find(item => item.workspaceInstall?.releases.some(r => r.id === releaseId)) : null;
  const install = link?.workspaceInstall;
  if (releaseId && (!link || !install || install.ownerId !== ownerId || install.skillPackId !== link.skillPackId
      || install.status === "ARCHIVED" || install.releases.length !== 1)) throw trialRequired();
  const choice = install ? await tx.workspaceSkillPatchChoice.findUnique({
    where: { representativeId_installId: { representativeId: rep.id, installId: install.id } },
    select: { useOwner: true, useLocal: true },
  }) : null;
  const layers = install && choice
    ? await selectedPatchLayers(tx, { ownerId, installId: install.id }, rep.id, choice) : [];
  const patch = layers.length ? "\n\n" + renderAgentsPrompt([], layers) : "";
  const patchSources = layers.map(({ scope, revisionId }) => ({ scope, revisionId }));
  // Do not bind a credential to refresh timestamps or to transient UI state.
  // Store only the final hash, never raw provider credentials or request options.
  const model = Object.entries(process.env).filter(([name]) =>
    /^DELEGATE_(?:V2_(?:MODEL_(?:ID|BASE_URL)|REASONING_PROFILE|TIMEZONE|CONTEXT_BYTES|TOOL_OUTPUT_BYTES|MODEL_TURNS|TOOL_CALLS|TOTAL_TOKENS|OUTPUT_TOKENS|FINAL_RESERVE_TOKENS|ATTEMPTS|DIRECT_TOOLS|TEMPERATURE|THINKING_TOKENS|ACTIVE_MS|FINAL_RESERVE_MS|TOOL_TIMEOUT_MS|COST_USD|READ_RETRIES|CONCURRENCY)|PI_CONTEXT_WINDOW_TOKENS|MODEL_PROVIDER|MODEL_FALLBACK_PROVIDER|[A-Z0-9]+_(?:BASE_URL|MODEL))$/.test(name)
  ).sort(([a], [b]) => a.localeCompare(b));
  const platformRevision = readPlatformSystemPrompt(true).revision;
  const { displayName, roleSummary, tone, languages, handoffPrompt, ...settings } = rep;
  return { rep, builtins: builtinTrialPacks(ownerId, rep.skillPackLinks), platformRevision, prompt, instructionSources, patch, patchSources,
    fingerprint: digest([settings, prompt, patch, model, clawHubSkillMatchingRules, platformRevision]) };
}

type TrialMode = "try" | "compare" | "upgrade" | "patch";
type Operation = {
  ownerId: string; representativeId: string; slug: string; operationId: string; mode: TrialMode;
  releaseId: string; contentDigest: string; fingerprint: string; explicit: boolean; text: string;
};
type Proof = {
  operationId: string; mode: TrialMode; candidateText: string; baselineText?: string | undefined;
};
function requestDigest(op: Operation) {
  return digest(["trial", op.representativeId, op.mode, op.releaseId, op.contentDigest, op.explicit, op.text]);
}
function proofDigest(id: string, ownerId: string, representativeId: string, proof: Proof) {
  return digest([id, ownerId, representativeId, proof.operationId, proof.mode, proof.candidateText, proof.baselineText]);
}
function resultKey(ownerId: string, operationId: string) {
  return { ownerId, operationId: "skill-trial:result:" + operationId };
}

async function lockOperation(tx: Client, op: Operation) {
  await lockManagedWorkspace(tx, op.ownerId, op.representativeId);
  const lock = "workspace:edit:" + op.ownerId;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
  const key = { ownerId: op.ownerId, operationId: op.operationId };
  const prior = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: key } });
  if (prior && prior.requestDigest !== requestDigest(op)) throw trialRequired();
  return { key, prior };
}

export async function skillTrialStatus(ownerId: string, slug: string, operationId: string) {
  return prisma.$transaction(async tx => {
    const rep = await tx.representative.findFirstOrThrow({ where: { ownerId, slug }, select: { id: true } });
    await lockManagedWorkspace(tx, ownerId, rep.id);
    const prior = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: { ownerId, operationId } } });
    if (!prior || (prior.result as { representativeId?: string }).representativeId !== rep.id) return { status: "unknown" };
    return readStatus(tx, ownerId, operationId);
  });
}

async function readStatus(tx: Client, ownerId: string, operationId: string) {
  const done = await tx.workspaceReceipt.findUnique({
    where: { ownerId_operationId: resultKey(ownerId, operationId) },
  });
  return { status: (done?.result as { status: string } | undefined)?.status ?? "unknown" };
}

// Claim before dispatch. A disconnected or interrupted run cannot be executed
// again under the same key, even if neither side reported its result.
export function beginSkillTrial(op: Operation) {
  return prisma.$transaction(async tx => {
    const { key, prior } = await lockOperation(tx, op);
    if (prior) return readStatus(tx, op.ownerId, op.operationId);
    await tx.workspaceReceipt.create({ data: { ...key, requestDigest: requestDigest(op),
      result: { fingerprint: op.fingerprint, mode: op.mode, representativeId: op.representativeId } } });
    return null;
  });
}

async function checkRelease(tx: Client, draft: Awaited<ReturnType<typeof loadSkillTrialDraft>>,
  releaseId: string, contentDigest: string) {
  const { rep } = draft;
  const install = rep.skillPackLinks.find(link => link.workspaceInstall?.releases.some(r => r.id === releaseId))?.workspaceInstall;
  if (!install) throw trialRequired();
  if (draft.builtins.some(pack => pack.releaseId === releaseId)) {
    if (!await readBuiltinTrialRelease(tx, { ownerId: rep.ownerId, representativeId: rep.id, releaseId, contentDigest })) {
      throw trialRequired();
    }
  } else {
    const verified = (await inspectDefaultInstalls(tx, rep.ownerId, [install.id])).get(install.id);
    if (!verified?.ok || !verified.hasBody || install.releases[0]?.contentDigest !== contentDigest) throw trialRequired();
  }
}

type Completion = {
  instructionSources: Awaited<ReturnType<typeof trialAgentsPrompt>>["instructionSources"];
  op: Operation; success: boolean; evidence: string; candidateText: string; baselineText?: string;
  candidateRun?: string; baselineRun?: string; sources: { scope: string; revisionId: string }[];
};
export function finishSkillTrial(input: Completion) {
  const { op } = input;
  return prisma.$transaction(async tx => {
    const { prior } = await lockOperation(tx, op);
    if (!prior || (prior.result as { fingerprint: string }).fingerprint !== op.fingerprint) throw trialRequired();
    const key = resultKey(op.ownerId, op.operationId);
    if (await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: key } })) throw trialRequired();
    let id: string | null = null;
    if (input.success && input.candidateText.trim() && input.evidence && (op.mode !== "patch" || input.baselineText?.trim())) {
      const draft = await loadSkillTrialDraft(op.slug, op.ownerId, tx, op.releaseId);
      if (draft.rep.id !== op.representativeId || draft.fingerprint !== op.fingerprint) throw trialRequired();
      await checkRelease(tx, draft, op.releaseId, op.contentDigest);
      id = "trial-v2-" + randomUUID();
      await tx.representativeSkillTrial.create({ data: {
        id, ownerId: op.ownerId, representativeId: op.representativeId, releaseId: op.releaseId,
        contentDigest: op.contentDigest, configurationFingerprint: op.fingerprint, evidenceDigest: input.evidence,
      } });
    }
    // The caller must possess the original response to produce this exact
    // combination. A status lookup exposes neither output nor trial ID.
    const hash = id ? proofDigest(id, op.ownerId, op.representativeId, {
      operationId: op.operationId, mode: op.mode, candidateText: input.candidateText,
      ...(input.baselineText !== undefined ? { baselineText: input.baselineText } : {}),
    }) : digest(["incomplete", op.operationId]);
    await tx.workspaceReceipt.create({ data: { ...key, requestDigest: hash, result: {
      status: id ? "completed" : "incomplete", candidateRun: input.candidateRun ?? null,
      baselineRun: input.baselineRun ?? null, sources: input.sources, instructionSources: input.instructionSources,
    } } });
    return id ? { id } : null;
  }, { isolationLevel: "Serializable" });
}

export async function confirmSkillTrial(input: { ownerId: string; slug: string; id: string; proof: Proof }) {
  return prisma.$transaction(async tx => {
    const trial = await tx.representativeSkillTrial.findFirst({
      where: { id: input.id, ownerId: input.ownerId, consumedAt: null,
        representative: { slug: input.slug, ownerId: input.ownerId } },
    });
    if (!trial) throw trialRequired();
    if (!input.proof || !trial.id.startsWith("trial-v2-")) throw trialRequired();
    await lockManagedWorkspace(tx, input.ownerId, trial.representativeId);
    const done = await tx.workspaceReceipt.findUnique({
      where: { ownerId_operationId: resultKey(input.ownerId, input.proof.operationId) },
    });
    if (done?.requestDigest !== proofDigest(input.id, input.ownerId, trial.representativeId, input.proof)) throw trialRequired();
    if (trial.confirmedAt) return;
    const draft = await loadSkillTrialDraft(input.slug, input.ownerId, tx, trial.releaseId);
    if (draft.fingerprint !== trial.configurationFingerprint) throw trialRequired();
    await checkRelease(tx, draft, trial.releaseId, trial.contentDigest);
    const updated = await tx.representativeSkillTrial.updateMany({
      where: { id: input.id, representativeId: draft.rep.id, ownerId: input.ownerId, consumedAt: null,
        configurationFingerprint: draft.fingerprint },
      data: { confirmedAt: new Date() },
    });
    if (updated.count !== 1) throw trialRequired();
  }, { isolationLevel: "Serializable" });
}
