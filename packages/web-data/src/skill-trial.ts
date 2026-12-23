import { patchSuffix, selectedPatchLayers } from "./workspace/patch-content";
import { trialAgentsPrompt } from "./workspace/editor";
import { builtinTrialPacks, readBuiltinTrialRelease } from "./workspace/builtin-trial";
import { lockManagedWorkspace } from "./workspace/scope";
import { inspectDefaultInstalls } from "./workspace/default-eligibility";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { createV2ModelBindingFromEnv, readPlatformSystemPrompt, resolveV2Budget, v2ModelProfile } from "@delegate/model-runtime/v2";
import { assertOwnerCanManageSkills } from "./owner-access";
import { prisma } from "./prisma";
import { clawHubSkillMatchingRules } from "./clawhub-skill-adapter";
export { refreshSkillPublication, validateSkillPublication } from "./skill-publication";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const trialRequired = () => new Error("Skill or draft changed. Run and confirm a new skill trial.");
type Client = Prisma.TransactionClient;

// A recorded public dispatch describes one observed Worker, never a guarantee
// about every running process. Missing evidence is distinct from agreement.
const safeDigest = z.string().regex(/^[a-f0-9]{64}$/);
const workerEvidence = z.object({ modelProfile: safeDigest, platformSystemRevisions: z.array(safeDigest).min(1) });

async function latestWorker(tx: Client, ownerId: string, representativeId: string) {
  const row = await tx.representativeSkillDiagnostic.findFirst({
    where: { ownerId, representativeId, mode: "public",
      // A denial before dispatch must not erase the last observed mismatch.
      AND: ["modelProfile", "platformSystemRevisions"].map(key => ({
        evidence: { path: [key], not: Prisma.AnyNull },
      })) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { evidence: true },
  });
  const parsed = workerEvidence.safeParse(row?.evidence);
  if (!parsed.success) return null;
  return { modelProfile: parsed.data.modelProfile, platformRevision: parsed.data.platformSystemRevisions.at(-1)! };
}

export async function loadSkillTrialDraft(slug: string, ownerId: string, tx: Client = prisma, releaseId?: string,
  selection: Pick<Operation, "explicit" | "mode"> = { explicit: true, mode: "try" }) {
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
        id: true, installStatus: true, skillPackId: true, installedVersion: true,
        skillPack: { select: { source: true, slug: true } },
        workspaceInstall: { select: { id: true, ownerId: true, status: true, reviewStatus: true, skillPackId: true, installedVersion: true,
          releases: { where: { status: "INSTALLED" }, select: {
            id: true, version: true, contentDigest: true, displayName: true, summary: true,
            instructionsSha256: true, registryTrustEligible: true,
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
  const patch = patchSuffix(layers);
  const patchSources = layers.map(({ scope, revisionId }) => ({ scope, revisionId }));
  // Do not bind a credential to refresh timestamps or to transient UI state.
  // Store only the final hash, never raw provider credentials or request options.
  const modelProfile = trialModelProfile();
  const platformRevision = readPlatformSystemPrompt(true).revision;
  const worker = await latestWorker(tx, ownerId, rep.id);
  const differs = worker && (worker.modelProfile !== modelProfile || worker.platformRevision !== platformRevision);
  const workerComparison = !worker ? "unknown" : differs ? "different" : "matched";
  const { displayName, roleSummary, tone, languages, handoffPrompt, activeVersionId, skillPackLinks, ...settings } = rep;
  // A disabled-skill comparison and automatic discovery both expose alternatives.
  // A pinned single-skill run has no other catalog entries on the wire.
  const catalog = selection.explicit && selection.mode !== "compare" && link ? [link] : skillPackLinks;
  const baseline = selection.mode === "upgrade" ? activeVersionId : null;
  return { rep, builtins: builtinTrialPacks(ownerId, skillPackLinks), platformRevision, modelProfile, workerComparison,
    prompt, instructionSources, patch, patchSources,
    fingerprint: digest([settings, selection.mode, selection.explicit, catalog, baseline, prompt, patch,
      modelProfile, clawHubSkillMatchingRules, platformRevision, ...(differs ? [worker] : [])]) };
}

function trialModelProfile() {
  try {
    const binding = createV2ModelBindingFromEnv();
    const budget = resolveV2Budget();
    const timezone = process.env.DELEGATE_V2_TIMEZONE ?? "Asia/Shanghai";
    return binding.ok ? v2ModelProfile(binding.binding, budget, timezone) : digest(["unavailable", budget, timezone]);
  } catch {
    throw trialRequired();
  }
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

export async function skillTrialStatus(ownerId: string, slug: string, operationId: string, verify = false) {
  return prisma.$transaction(async tx => {
    const rep = await tx.representative.findFirstOrThrow({ where: { ownerId, slug }, select: { id: true } });
    await lockManagedWorkspace(tx, ownerId, rep.id);
    const prior = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: { ownerId, operationId } } });
    if (!prior || (prior.result as { representativeId?: string }).representativeId !== rep.id) return { status: "unknown" };
    const result = await readStatus(tx, ownerId, operationId);
    if (!verify || result.status !== "completed") return result;
    // A completed trial remains a historical fact. Its relevance to this
    // editor depends on the effective inputs, not the latest save timestamp.
    const op = prior.result as Partial<Operation>;
    if (!op.releaseId || !op.contentDigest || !op.mode || typeof op.explicit !== "boolean" || !op.fingerprint) {
      return { ...result, current: false };
    }
    const draft = await loadSkillTrialDraft(slug, ownerId, tx, op.releaseId, { mode: op.mode, explicit: op.explicit });
    if (draft.rep.id !== rep.id || draft.fingerprint !== op.fingerprint) return { ...result, current: false };
    await checkRelease(tx, draft, op.releaseId, op.contentDigest);
    return { ...result, current: true };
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
      result: { fingerprint: op.fingerprint, mode: op.mode, representativeId: op.representativeId,
        releaseId: op.releaseId, contentDigest: op.contentDigest, explicit: op.explicit } } });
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
      const draft = await loadSkillTrialDraft(op.slug, op.ownerId, tx, op.releaseId, op);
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
      baselineRun: input.baselineRun ?? null, explicit: op.explicit, sources: input.sources, instructionSources: input.instructionSources,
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
    const draft = await loadSkillTrialDraft(input.slug, input.ownerId, tx, trial.releaseId, {
      explicit: (done.result as { explicit?: boolean }).explicit === true, mode: input.proof.mode,
    });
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
