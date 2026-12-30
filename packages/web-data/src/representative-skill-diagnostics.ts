import { patchSuffix, type FrozenPatch } from "./workspace/patch-content";
import type { SkillPack } from "@delegate/domain";
import { resolveClawHubRuntimeRelease } from "./clawhub-runtime-release";
import { clawHubSkillResourceId } from "./clawhub-skill-adapter";
import { hasCompleteDelivery, requiredForSample } from "./skill-delivery";
import { Prisma } from "@prisma/client";
import { prisma } from "./prisma";
import { runWithPrismaWriteConflictRetry } from "./prisma-write-conflict-retry";

type SkillDiagnosticMode = "public" | "trial" | "comparison_baseline" | "comparison_target";
type Selection = "explicit" | "automatic";
type SkillIdentity = { id: string; version: string; contentDigest: string };
type SkillDelivery = SkillIdentity & {
  kind: "instructions" | "directory" | "resource";
  resourceId?: string;
  startByte: number;
  endByte: number;
  totalBytes: number;
  complete: boolean;
};

type SkillRunEvidence = {
  modelProfile?: string;
  platformSystemRevisions?: string[];
  status: string;
  skillDiscovery?: "matched" | "no_match" | "partial";
  requiredDeliveryIncomplete?: boolean;
  skillDeliveryIssue?: "permission_denied" | "budget_exhausted";
  deliveredSkillContent?: SkillDelivery[];
  calls: Array<{ toolName: string; status: string; error?: string }>;
  usage: { inputTokens: number; outputTokens: number };
  totalDurationMs: number;
};

function safeIdentity(identity: SkillIdentity) {
  if (!/^[a-zA-Z0-9@._/-]{1,256}$/u.test(identity.id)
    || !/^[a-zA-Z0-9.+-]{1,128}$/u.test(identity.version)
    || !/^(?:sha256:)?[0-9a-f]{64}$/u.test(identity.contentDigest)) return null;
  return { id: identity.id, version: identity.version, contentDigest: identity.contentDigest };
}

function safeDelivery(delivery: SkillDelivery) {
  const identity = safeIdentity(delivery);
  if (!identity || !["instructions", "directory", "resource"].includes(delivery.kind)
    || ![delivery.startByte, delivery.endByte, delivery.totalBytes].every(Number.isSafeInteger)
    || delivery.startByte < 0 || delivery.endByte <= delivery.startByte || delivery.endByte > delivery.totalBytes
    || delivery.complete !== (delivery.endByte === delivery.totalBytes)
    || delivery.kind === "resource" && (!delivery.resourceId || !/^[0-9a-f]{64}$/u.test(delivery.resourceId))) return [];
  return [{
    ...identity, kind: delivery.kind,
    ...(delivery.kind === "resource" ? { resourceId: delivery.resourceId! } : {}),
    startByte: delivery.startByte, endByte: delivery.endByte, totalBytes: delivery.totalBytes, complete: delivery.complete,
  }];
}

function safeCount(value: number) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function summarizeRepresentativeSkillDiagnostic(input: {
  selection: Selection;
  target?: SkillIdentity;
  result: SkillRunEvidence;
}) {
  const { result } = input;
  const target = input.target ? safeIdentity(input.target) : null;
  const delivered = (result.deliveredSkillContent ?? []).slice(0, 100).flatMap(safeDelivery);
  const skillReadAttempts = result.calls.filter(call => call.toolName === "load_skill" || call.toolName === "read_skill_resource");
  const hadReadError = skillReadAttempts.some(call => call.status !== "ok");
  const targetDeliveries = target ? delivered.filter(delivery =>
    delivery.id === target.id && delivery.version === target.version && delivery.contentDigest === target.contentDigest)
    : delivered;
  const partiallyReadResource = targetDeliveries.some(item => item.kind === "resource" && !targetDeliveries.some(other =>
    other.kind === "resource" && other.resourceId === item.resourceId && other.id === item.id
      && other.contentDigest === item.contentDigest && other.complete));
  const stage = result.skillDeliveryIssue === "permission_denied" ? "denied"
    : result.skillDeliveryIssue === "budget_exhausted" || result.requiredDeliveryIncomplete || hadReadError || partiallyReadResource || result.status === "failed" ? "incomplete"
    : targetDeliveries.some(delivery => delivery.kind === "instructions" && delivery.complete) ? "loaded"
    : targetDeliveries.length ? "incomplete"
    : result.skillDiscovery === "no_match" ? "no_match"
    : result.skillDiscovery === "matched" || result.skillDiscovery === "partial" ? "candidate_only" : "not_searched";
  return {
    selection: input.selection,
    ...(result.modelProfile && /^[a-f0-9]{64}$/.test(result.modelProfile) ? { modelProfile: result.modelProfile } : {}),
    ...(result.platformSystemRevisions?.length && result.platformSystemRevisions.every(id => /^[a-f0-9]{64}$/.test(id))
      ? { platformSystemRevisions: result.platformSystemRevisions } : {}),
    ...(target ? { target } : {}),
    stage,
    ...(result.skillDiscovery ? { discovery: result.skillDiscovery } : {}),
    ...(result.skillDeliveryIssue ? { issue: result.skillDeliveryIssue } : {}),
    delivered,
    usage: { inputTokens: safeCount(result.usage.inputTokens), outputTokens: safeCount(result.usage.outputTokens) },
    durationMs: Number.isFinite(result.totalDurationMs) && result.totalDurationMs >= 0 ? Math.round(result.totalDurationMs) : 0,
  };
}

type PublishedRead = {
  versionId: string;
  skills: SkillPack[];
  query: string;
  workspace?: { snapshotId: string; patches: FrozenPatch[] };
};

/** A public run can finish with a reply even if the model skipped a required guide. */
async function checkPublicDelivery(
  representativeId: string,
  scope: PublishedRead,
  evidence: ReturnType<typeof summarizeRepresentativeSkillDiagnostic>,
  verified: Array<{ id: string; digest: string; layers: { scope: string; revisionId: string; digest: string }[] }>,
) {
  if (evidence.stage !== "loaded") return;
  const used = new Set(evidence.delivered.filter(part => part.kind === "instructions").map(part => part.id));
  for (const id of used) {
    const matches = scope.skills.filter(item => item.slug === id && item.enabled);
    const pack = matches[0];
    if (!pack || matches.length !== 1) return "denied";
    const workspace = scope.workspace;
    const pin = workspace?.patches.find(p => p.skillPackId === pack.id);
    const digest = pin?.sourceDigest ?? pack.contentDigest;
    if (!digest) return "denied";
    if (pin && workspace) {
      const { verifyPinnedSkill } = await import("./workspace/runtime-patches");
      const skill = pack.source === "builtin" ? { ...pack, contentDigest: digest, releaseId: pin.releaseId } : pack;
      if (!await verifyPinnedSkill({ representativeId, versionId: scope.versionId,
        snapshotId: workspace.snapshotId }, skill, pin).catch(() => false)) return "denied";
    }
    const content = pack.source === "builtin" && pin && pack.instructions
      ? { instructions: pack.instructions, textResources: [], contentIndex: { required: [], scenes: {}, evidence: {} } }
      : pack.source === "clawhub" && pack.releaseId
        ? await resolveClawHubRuntimeRelease({ representativeId, publishedVersionId: scope.versionId,
          releaseId: pack.releaseId, contentDigest: digest }).catch(() => null) : null;
    if (!content) return "denied";
    const ranges = evidence.delivered.filter(part => part.id === id && part.contentDigest === digest && part.version === pack.version);
    const bytes = Buffer.byteLength(content.instructions + patchSuffix(pin?.layers ?? []));
    if (!hasCompleteDelivery(ranges.filter(part => part.kind === "instructions"), bytes)) return "incomplete";
    if (pin?.layers.length) verified.push({ id, digest: pin.digest,
      layers: pin.layers.map(({ scope, revisionId, digest }) => ({ scope, revisionId, digest })) });
    for (const path of requiredForSample(content.contentIndex, scope.query)) {
      const resource = content.textResources.find(file => file.path === path);
      const key = clawHubSkillResourceId(path);
      if (!resource || !hasCompleteDelivery(ranges.filter(part => part.kind === "resource" && part.resourceId === key), resource.size)) {
        return "incomplete";
      }
    }
  }
}

// Read-only trials use the same byte ranges, required resources and live
// skill grants as public diagnostics, without creating a public run or audit row.
export async function completePublishedTrialSkills(representativeId: string, scope: PublishedRead,
  selection: Selection, result: SkillRunEvidence) {
  if (!result.deliveredSkillContent?.length) return selection !== "explicit";
  const evidence = summarizeRepresentativeSkillDiagnostic({ selection, result });
  if (evidence.stage !== "loaded" || evidence.delivered.length !== result.deliveredSkillContent.length) return false;
  return !await checkPublicDelivery(representativeId, scope, evidence, []);
}

export async function recordRepresentativeSkillDiagnostic(input: {
  representativeId: string;
  ownerId?: string;
  runId: string;
  mode: SkillDiagnosticMode;
  publishedRead?: PublishedRead;
  selection: Selection;
  target?: SkillIdentity;
  result: SkillRunEvidence;
}) {
  const summary = summarizeRepresentativeSkillDiagnostic(input);
  const verified: Parameters<typeof checkPublicDelivery>[3] = [];
  // Only the sanitized evidence below reaches Prisma. The query stays in memory.
  if (input.mode === "public" && input.publishedRead) {
    summary.stage = await checkPublicDelivery(input.representativeId, input.publishedRead, summary, verified) ?? summary.stage;
  }
  const evidence = verified.length && summary.stage === "loaded" ? { ...summary, patches: verified } : summary;
  return runWithPrismaWriteConflictRetry(() => prisma.$transaction(async tx => {
    const representative = await tx.representative.findFirst({
      where: { id: input.representativeId, ...(input.ownerId ? { ownerId: input.ownerId } : {}) },
      select: { ownerId: true },
    });
    if (!representative || !input.ownerId && input.mode !== "public") return null;
    const scope = { representativeId: input.representativeId, ownerId: representative.ownerId, runId: input.runId, mode: input.mode };
    const existing = await tx.representativeSkillDiagnostic.findFirst({ where: scope, orderBy: { createdAt: "desc" }, select: { id: true } });
    return existing
      ? tx.representativeSkillDiagnostic.update({ where: { id: existing.id }, data: { evidence } })
      : tx.representativeSkillDiagnostic.create({ data: { ...scope, evidence } });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}
