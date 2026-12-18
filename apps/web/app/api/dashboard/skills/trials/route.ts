import { createHash, randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import type { SkillPack } from "@delegate/domain";
import { createV2Capabilities, createV2ModelBindingFromEnv, delegateAgentV2 } from "@delegate/model-runtime/v2";
import {
  assertOwnerCanManageSkills, clawHubSkillResourceId, confirmSkillTrial,
  createClawHubSkillAdapter, getRepresentativeRuntimeSetupSnapshot, getRepresentativeSetupSnapshot,
  loadSkillTrialDraft, prisma, recordRepresentativeSkillDiagnostic, resolveClawHubRuntimeRelease,
  summarizeRepresentativeSkillDiagnostic,
} from "@delegate/web-data";
import { dashboardAuthErrorResponse, requireDashboardRepresentativeAccess } from "../../auth";
import { withPrivateNoStore } from "../../../private-response";
import { hasCompleteDelivery, requiredForSample } from "./delivery";

const payload = z.discriminatedUnion("action", [
  z.object({ action: z.literal("confirm"), rep: z.string().min(1), id: z.string().min(1) }).strict(),
  z.object({ action: z.enum(["try", "compare", "upgrade"]), rep: z.string().min(1),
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
      await confirmSkillTrial({ ownerId, slug: body.rep, id: body.id });
      return reply({ confirmed: true });
    }
    const { fingerprint, rep } = await loadSkillTrialDraft(body.rep, ownerId);
    const draft = await getRepresentativeSetupSnapshot(body.rep);
    const packs = draft?.skillPacks.filter(p => p.enabled && p.source === "clawhub" && p.releaseId && p.contentDigest) ?? [];
    const target = packs.find(p => p.releaseId === body.releaseId && p.contentDigest === body.contentDigest);
    if (!target || !draft || draft.id !== rep.id) return reply({ code: "trial_binding_changed" }, 409);
    const binding = createV2ModelBindingFromEnv();
    if (!binding.ok) return reply({ code: "trial_model_unavailable" }, 503);
    const model = binding.binding;
    const selection = body.explicit ? "explicit" as const : "automatic" as const;
    const contextOwner = { representativeId: rep.id, ownerId };
    const checkDraft = async () => {
      const current = await loadSkillTrialDraft(body.rep, ownerId);
      if (current.fingerprint !== fingerprint) throw new Error("trial_binding_changed");
    };
    const compare = body.action !== "try";
    const run = async (baseline: boolean) => {
      const runId = randomUUID();
      const mode = baseline ? "comparison_baseline" : compare ? "comparison_target" : "trial";
      const historical = baseline && body.action === "upgrade";
      const publishedVersionId = historical ? rep.activeVersionId : null;
      const published = publishedVersionId ? await getRepresentativeRuntimeSetupSnapshot(body.rep, publishedVersionId) : null;
      const old = published?.skillPacks.find(p => p.id === target.id && p.enabled && p.releaseId && p.contentDigest && p.releaseId !== target.releaseId);
      if (historical && !old) return { error: "baseline_unavailable" };
      const chosen = baseline ? old : target;
      const requested = chosen?.contentDigest && chosen.version
        ? { id: chosen.slug, version: chosen.version, contentDigest: chosen.contentDigest } : undefined;
      const other = packs.filter(p => p.id !== target.id);
      const scoped = (skillPacks: SkillPack[], publishedId?: string) => createClawHubSkillAdapter({
        ...contextOwner, skillPacks, ...(publishedId ? { publishedVersionId: publishedId } : {}),
      });
      const current = scoped(chosen ? [...other, chosen] : other);
      const previous = old && publishedVersionId ? scoped([old], publishedVersionId) : null;
      // Only the target switches to its published authorization. Other draft bindings stay fixed.
      const forId = (id: string) => previous && old?.slug === id ? previous : current;
      const fixedSkills = previous && old ? {
        discover: async (args: Parameters<typeof current.discover>[0]) => {
          const [a,b] = await Promise.all([scoped(other).discover(args), previous.discover(args)]);
          return { ...a, items: [...b.items,...a.items].slice(0,args.maximumResults) };
        },
        load: (args: Parameters<typeof current.load>[0]) => forId(args.id).load(args),
        readResource: (args: Parameters<typeof current.readResource>[0]) => forId(args.id).readResource(args),
        authorize: (args: Parameters<typeof current.authorize>[0]) => forId(args.id).authorize(args),
      } : current;
      const timezone = process.env.DELEGATE_V2_TIMEZONE ?? "Asia/Shanghai";
      const context = { traceId: runId, runId, sessionId: runId, timezone, attachments: [],
        idempotencyKey: runId, representativeId: rep.id, userId: ownerId };
      const tools = await createV2Capabilities({ fixedSkills }, context, request.signal);
      const result = await delegateAgentV2.run({
        requestId: runId, sessionId: runId, scope: fingerprint + runId, userText: body.text,
        timezone, context, model, tools, signal: request.signal,
        ...(body.explicit && requested ? { selectedSkill: requested } : {}),
        instructions: [
          "This is an isolated owner draft trial. Respond to the supplied task using only permitted methods.",
          "For method tasks discover relevant skills, then load the chosen skill and read its required references. Do not claim access to other tools.",
          "Representative: " + rep.displayName + ". Role: " + rep.roleSummary + ". Tone: " + rep.tone,
          "Languages and policy: " + JSON.stringify([rep.languages, rep.agentBehavior]),
        ].join("\n"),
        authorize: checkDraft,
      });
      const diagnostic = { ...contextOwner, runId, mode, selection, ...(requested ? { target: requested } : {}), result } as const;
      const evidence = summarizeRepresentativeSkillDiagnostic(diagnostic);

      const delivery = evidence.delivered.filter(d => d.id === requested?.id && d.version === requested.version && d.contentDigest === requested.contentDigest);
      const content = chosen?.releaseId && chosen.contentDigest ? await resolveClawHubRuntimeRelease({
        ...contextOwner, releaseId: chosen.releaseId, contentDigest: chosen.contentDigest,
        ...(publishedVersionId ? { publishedVersionId } : {}),
      }) : null;
      const sources = content?.textResources.filter(file => delivery.some(d => d.resourceId === clawHubSkillResourceId(file.path))) ?? [];
      const required = content ? requiredForSample(content.contentIndex, body.text) : [];
      const complete = result.status === "completed" && !!result.text.trim() && !result.skillDeliveryIssue &&
        (!chosen || (content && evidence.stage === "loaded" &&
          hasCompleteDelivery(delivery.filter(d => d.kind === "instructions"), Buffer.byteLength(content.instructions)) &&
          required.every(path => {
            const file = sources.find(f => f.path === path);
            return file && hasCompleteDelivery(delivery.filter(d => d.resourceId === clawHubSkillResourceId(path)), file.size);
          })));
      await recordRepresentativeSkillDiagnostic(!complete && evidence.stage === "loaded"
        ? { ...diagnostic, result: { ...result, requiredDeliveryIncomplete: true } } : diagnostic);
      let trialId: string | undefined;
      if (complete && !baseline) {
        await checkDraft();
        const trial = await prisma.representativeSkillTrial.create({ data: {
          ...contextOwner, releaseId: body.releaseId, contentDigest: body.contentDigest,
          configurationFingerprint: fingerprint, evidenceDigest: createHash("sha256").update(JSON.stringify(evidence)).digest("hex"),
        } });
        trialId = trial.id;
      }
      return { runId, trialId, text: result.text, stage: !complete && evidence.stage === "loaded" ? "incomplete" : evidence.stage,
        complete: !!complete, required, files: sources.filter(f => hasCompleteDelivery(delivery.filter(d => d.resourceId === clawHubSkillResourceId(f.path)), f.size)).map(f => f.path), version: delivery.length ? requested?.version : null,
        disabled: !chosen, usage: result.modelCalls ? evidence.usage : null, durationMs: evidence.durationMs,
        loaded: [...new Set(evidence.delivered.filter(d => d.kind === "instructions").map(d => d.id + "@" + d.version))] };
    };
    const safeRun = (baseline: boolean) => run(baseline).catch(() => ({ error: "trial_unavailable" }));
    const [candidate, baseline] = await Promise.all([safeRun(false), compare ? safeRun(true) : undefined]);
    return reply({ candidate, baseline });
  } catch (error) {
    return dashboardAuthErrorResponse(error) ?? reply({ code: "trial_binding_changed" }, 409);
  }
}
