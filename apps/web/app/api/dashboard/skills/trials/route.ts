import { createHash, randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { createV2Capabilities, createV2ModelBindingFromEnv, delegateAgentV2, resolveV2Budget } from "@delegate/model-runtime/v2";
import {
  assertOwnerCanManageSkills, clawHubSkillResourceId, confirmSkillTrial,
  createClawHubSkillAdapter, getRepresentativeRuntimeSetupSnapshot, getRepresentativeSetupSnapshot,
  beginSkillTrial, finishSkillTrial, skillTrialStatus, loadSkillTrialDraft, prisma, recordRepresentativeSkillDiagnostic, resolveClawHubRuntimeRelease,
  summarizeRepresentativeSkillDiagnostic, resolveBuiltinTrialRelease,
} from "@delegate/web-data";
import { dashboardAuthErrorResponse, requireDashboardRepresentativeAccess } from "../../auth";
import { withPrivateNoStore } from "../../../private-response";
import { hasCompleteDelivery, requiredForSample } from "./delivery";

const modeSchema = z.enum(["try", "compare", "upgrade", "patch"]);
const operationId = z.string().uuid().toLowerCase();
const payload = z.discriminatedUnion("action", [
  z.object({ action: z.literal("confirm"), rep: z.string().min(1), id: z.string().min(1),
    proof: z.object({ operationId, mode: modeSchema, candidateText: z.string().min(1),
      baselineText: z.string().optional() }).strict() }).strict(),
  z.object({ action: modeSchema, operationId, rep: z.string().min(1),
    releaseId: z.string().min(1), contentDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    explicit: z.boolean(), text: z.string().trim().min(1).max(12000) }).strict(),
]);
function reply(data: unknown, status = 200) {
  return withPrivateNoStore(NextResponse.json(data, { status }));
}
async function authorize(rep: string) {
  const session = await requireDashboardRepresentativeAccess(rep);
  await assertOwnerCanManageSkills(session?.ownerId);
  return session!.ownerId!;
}
export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const rep = params.get("rep")?.trim();
    if (!rep) return reply({ code: "rep_required" }, 400);
    const ownerId = await authorize(rep);
    if (params.has("operationId")) {
      const id = operationId.safeParse(params.get("operationId"));
      if (!id.success) return reply({ code: "trial_input_invalid" }, 400);
      return reply(await skillTrialStatus(ownerId, rep, id.data, params.get("verify") === "1"));
    }
    const runId = params.get("runId")?.trim();
    const records = await prisma.representativeSkillDiagnostic.findMany({
      where: { ownerId, representative: { slug: rep, ownerId }, ...(runId ? { runId } : {}) },
      orderBy: { createdAt: "desc" }, take: 20,
      select: { runId: true, mode: true, createdAt: true, evidence: true },
    });
    return reply({ records });
  } catch (error) {
    return dashboardAuthErrorResponse(error) ?? reply({ code: "diagnostics_unavailable" }, 503);
  }
}

export async function POST(request: Request) {
  const parsed = payload.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return reply({ code: "trial_input_invalid" }, 400);
  const body = parsed.data;
  try {
    const ownerId = await authorize(body.rep);
    if (body.action === "confirm") {
      await confirmSkillTrial({ ownerId, slug: body.rep, id: body.id, proof: body.proof });
      return reply({ confirmed: true });
    }
    const choice = { explicit: body.explicit, mode: body.action };
    const { fingerprint, rep, platformRevision, modelProfile, workerComparison, builtins = [], prompt = "", instructionSources = [],
      patch = "", patchSources = [] } = await loadSkillTrialDraft(body.rep, ownerId, prisma, body.releaseId, choice);
    const draft = await getRepresentativeSetupSnapshot(body.rep);
    const packs = [...(draft?.skillPacks.filter(p => p.enabled && p.source === "clawhub" && p.releaseId && p.contentDigest) ?? []),
      ...builtins];
    const target = packs.find(p => p.releaseId === body.releaseId && p.contentDigest === body.contentDigest);
    if (!target || !draft || draft.id !== rep.id) return reply({ code: "trial_binding_changed" }, 409);
    const builtin = target.source === "builtin" ? {
      representativeId: rep.id, ownerId, releaseId: body.releaseId, contentDigest: body.contentDigest,
    } : null;
    if (builtin && (body.action === "upgrade" || !await resolveBuiltinTrialRelease(builtin))) {
      return reply({ code: "trial_binding_changed" }, 409);
    }
    const binding = createV2ModelBindingFromEnv();
    if (!binding.ok) return reply({ code: "trial_model_unavailable" }, 503);
    const model = binding.binding;
    const budget = resolveV2Budget();
    const selection = body.explicit ? "explicit" as const : "automatic" as const;
    const contextOwner = { representativeId: rep.id, ownerId };
    let platformChanged = false;
    const op = { ...contextOwner, slug: body.rep, operationId: body.operationId, mode: body.action,
      releaseId: body.releaseId, contentDigest: body.contentDigest, fingerprint, explicit: body.explicit, text: body.text };
    const replay = await beginSkillTrial(op);
    if (replay) return reply(replay);
    const digests: { candidate?: string; baseline?: string } = {};
    const bindingIsCurrent = async () => {
      const current = await loadSkillTrialDraft(body.rep, ownerId, prisma, body.releaseId, choice);
      if (current.rep.id !== rep.id) throw new Error("trial_binding_changed");
      if (current.platformRevision !== platformRevision) platformChanged = true;
      if (builtin && !await resolveBuiltinTrialRelease(builtin)) throw new Error("trial_binding_changed");
      return current.fingerprint === fingerprint;
    };
    const checkDraft = async () => {
      if (!await bindingIsCurrent()) throw new Error("trial_binding_changed");
    };
    const compare = body.action !== "try";
    const run = async (baseline: boolean) => {
      const runId = randomUUID();
      const mode = baseline ? "comparison_baseline" : compare ? "comparison_target" : "trial";
      const historical = baseline && body.action === "upgrade";
      const publishedVersionId = historical ? rep.activeVersionId : null;
      const published = publishedVersionId ? await getRepresentativeRuntimeSetupSnapshot(body.rep, publishedVersionId) : null;
      const old = published?.skillPacks.find(p => p.source === "clawhub" && p.id === target.id && p.enabled && p.releaseId && p.contentDigest && p.releaseId !== target.releaseId);
      if (historical && !old) return { error: "baseline_unavailable" };
      const chosen = baseline && body.action !== "patch" ? old : target;
      const addition = baseline ? "" : patch;
      const requested = chosen?.contentDigest && chosen.version
        ? { id: chosen.slug, version: chosen.version, contentDigest: chosen.contentDigest } : undefined;
      const other = body.explicit && body.action !== "compare" ? [] : packs.filter(p => p.id !== target.id);
      const fixedSkills = createClawHubSkillAdapter({
        taskText: body.text, draftBuiltin: resolveBuiltinTrialRelease,
        ...(addition ? { addition: { releaseId: body.releaseId, text: addition } } : {}),
        ...contextOwner, skillPacks: chosen ? [...other, chosen] : other,
        ...(old?.releaseId && publishedVersionId ? {
          publishedTarget: { releaseId: old.releaseId, versionId: publishedVersionId },
        } : {}),
      });
      const timezone = process.env.DELEGATE_V2_TIMEZONE ?? "Asia/Shanghai";
      const context = { traceId: runId, runId, sessionId: runId, timezone, attachments: [],
        idempotencyKey: runId, representativeId: rep.id, userId: ownerId };
      const tools = await createV2Capabilities({ fixedSkills }, context, request.signal);
      const result = await delegateAgentV2.run({
        requestId: runId, sessionId: runId, scope: fingerprint + runId, userText: body.text,
        timezone, context, model, tools, budget, signal: request.signal,
        ...(body.explicit && requested ? { selectedSkill: requested } : {}),
        instructions: [
          "This is an isolated owner draft trial. Respond to the supplied task using only permitted methods.",
          "For method tasks discover relevant skills, then load the chosen skill and read its required references. Do not claim access to other tools.",
          prompt,
        ].filter(Boolean).join("\n"),
        authorize: checkDraft,
      });
      if (!Array.isArray(result.platformSystemRevisions) || result.platformSystemRevisions.length !== result.modelCalls
        || result.platformSystemRevisions.some(revision => revision !== platformRevision)) platformChanged = true;
      const diagnostic = { ...contextOwner, runId, mode, selection, ...(requested ? { target: requested } : {}), result } as const;
      const evidence = summarizeRepresentativeSkillDiagnostic(diagnostic);

      const delivery = evidence.delivered.filter(d => d.id === requested?.id && d.version === requested.version && d.contentDigest === requested.contentDigest);
      const content = chosen?.source === "builtin" && builtin
        ? await resolveBuiltinTrialRelease(builtin)
        : chosen?.releaseId && chosen.contentDigest ? await resolveClawHubRuntimeRelease({
        ...contextOwner, releaseId: chosen.releaseId, contentDigest: chosen.contentDigest,
        ...(publishedVersionId ? { publishedVersionId } : {}),
      }) : null;
      const sources = content?.textResources.filter(file => delivery.some(d => d.resourceId === clawHubSkillResourceId(file.path))) ?? [];
      const required = content ? requiredForSample(content.contentIndex, body.text) : [];
      const complete = (!modelProfile || modelProfile === result.modelProfile) &&
        result.status === "completed" && result.modelCalls > 0 && !!result.text.trim() && !result.skillDeliveryIssue &&
        (!chosen || (content && evidence.stage === "loaded" &&
          hasCompleteDelivery(delivery.filter(d => d.kind === "instructions"), Buffer.byteLength(content.instructions + addition)) &&
          required.every(path => {
            const file = sources.find(f => f.path === path);
            return file && hasCompleteDelivery(delivery.filter(d => d.resourceId === clawHubSkillResourceId(path)), file.size);
          })));
      await recordRepresentativeSkillDiagnostic(!complete && evidence.stage === "loaded"
        ? { ...diagnostic, result: { ...result, requiredDeliveryIncomplete: true } } : diagnostic);
      if (complete) {
        digests[baseline ? "baseline" : "candidate"] = createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
      }
      return { runId, text: result.text, patchScopes: complete && addition ? patchSources.map(p => p.scope) : [],
        stage: !complete && evidence.stage === "loaded" ? "incomplete" : evidence.stage,
        complete: !!complete, required, files: sources.filter(f => hasCompleteDelivery(delivery.filter(d => d.resourceId === clawHubSkillResourceId(f.path)), f.size)).map(f => f.path), version: delivery.length ? requested?.version : null,
        disabled: !chosen, usage: result.modelCalls ? evidence.usage : null, durationMs: evidence.durationMs,
        loaded: [...new Set(evidence.delivered.filter(d => d.kind === "instructions").map(d => d.id + "@" + d.version))] };
    };
    const safeRun = (baseline: boolean) => run(baseline).catch(() => ({ error: "trial_unavailable" }));
    const [candidate, baseline] = await Promise.all([safeRun(false), compare ? safeRun(true) : undefined]);
    // Existing skill-on/off and upgrade comparisons retain an independently
    // successful candidate on baseline timeout. A change of policy invalidates
    // the whole comparison, even if the candidate completed before the change.
    const ready = !!digests.candidate && (body.action !== "patch" || !!digests.baseline);
    // Both sides may contain private data, even if only one side completed.
    // Access failures must propagate to the outer handler without any output.
    if (await authorize(body.rep) !== ownerId) return reply({ code: "trial_binding_changed" }, 409);
    if (!await bindingIsCurrent() && !platformChanged) {
      return reply({ candidate: { complete: false, error: "trial_binding_changed" } }, 409);
    }
    const trial = await finishSkillTrial({
      op, success: ready && !platformChanged,
      evidence: createHash("sha256").update(JSON.stringify([digests.candidate, digests.baseline])).digest("hex"),
      candidateText: "text" in candidate ? candidate.text : "",
      ...("runId" in candidate ? { candidateRun: candidate.runId } : {}),
      ...(baseline && "text" in baseline ? { baselineText: baseline.text, baselineRun: baseline.runId } : {}),
      sources: digests.candidate ? patchSources : [],
      instructionSources: digests.candidate || digests.baseline ? instructionSources : [],
    });
    if (trial) return reply({ candidate: { ...candidate, trialId: trial.id, workerComparison }, baseline });
    if (platformChanged) {
      return reply({ candidate: { ...candidate, complete: false, error: "trial_platform_changed" }, baseline });
    }
    return reply({ candidate, baseline });
  } catch (error) {
    return dashboardAuthErrorResponse(error) ?? reply({ code: "trial_binding_changed" }, 409);
  }
}
