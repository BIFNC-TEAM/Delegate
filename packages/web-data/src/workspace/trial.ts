import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  createV2Capabilities, createV2ModelBindingFromEnv, delegateAgentV2, readPlatformSystemPrompt, resolveV2Budget,
} from "@delegate/model-runtime/v2";
import { markLocalTraceSensitive, withLocalTrace } from "@delegate/runtime/local-trace";
import { prisma } from "../prisma";
import { lockEditor, trialAgentsPrompt, WorkspaceEditorError } from "./editor";

const operationId = z.string().uuid().toLowerCase();
const command = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("status"), operationId }),
  z.strictObject({ action: z.literal("knowledge"), operationId, previewId: z.string().uuid(),
    changeSummary: z.string().trim().max(1000).default(""), text: z.string().trim().min(1).max(12000) }),
  z.strictObject({ action: z.literal("try"), operationId, revisionId: z.string().min(1),
    ownerRevisionId: z.string().min(1).nullable(), text: z.string().trim().min(1).max(12000) }),
]);
const claim = z.strictObject({ representativeId: z.string(), runId: z.string().uuid() });
const outcome = z.object({ status: z.enum(["completed", "failed"]) });
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Target = { ownerId: string; slug: string };

export async function runInstructionTrial(target: Target, payload: unknown, signal: AbortSignal) {
  const parsed = command.safeParse(payload);
  if (!parsed.success) throw new WorkspaceEditorError("WORKSPACE_INVALID");
  const input = parsed.data;
  const { ownerId } = target;
  const key = { ownerId, operationId: "instructions:trial:" + input.operationId };
  const resultKey = { ownerId, operationId: "instructions:trial:result:" + input.operationId };
  // Claim once before any network call. A lost response can only recover status.
  const start = await prisma.$transaction(async tx => {
    const rep = await lockEditor(tx, target);
    const lock = "workspace:edit:" + ownerId;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
    const requestDigest = hash([ownerId, rep.id, input]);
    const prior = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: key } });
    if (prior) {
      if (claim.parse(prior.result).representativeId !== rep.id ||
        (input.action !== "status" && prior.requestDigest !== requestDigest)) throw new WorkspaceEditorError("WORKSPACE_CONFLICT");
      const result = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: resultKey } });
      return { replay: result ? outcome.parse(result.result) : { status: "unknown" } };
    }
    if (input.action === "status") return { replay: { status: "unknown" } };
    const draft = input.action === "try" ? await trialAgentsPrompt(tx, rep, input) : null;
    const platformRevision = readPlatformSystemPrompt().revision;
    const model = createV2ModelBindingFromEnv();
    if (!model.ok) throw new Error("Model unavailable");
    const runId = randomUUID();
    await tx.workspaceReceipt.create({ data: { ...key, requestDigest, result: { representativeId: rep.id, runId } } });
    return { runId, representativeId: rep.id, draft, requestDigest, input, platformRevision, model: model.binding };
  });
  if (start.replay) return start.replay;
  const { runId, representativeId, draft, requestDigest, platformRevision } = start;
  const timezone = process.env.DELEGATE_V2_TIMEZONE ?? "Asia/Shanghai";
  const knowledge = start.input.action === "knowledge"
    ? await (await import("./knowledge-trial")).prepareKnowledgeTrial({ ...target, ...start.input }) : null;
  const current = async (tx: Parameters<typeof lockEditor>[0]) => {
    const rep = await lockEditor(tx, target);
    if (rep.id !== representativeId || readPlatformSystemPrompt().revision !== platformRevision) {
      throw new WorkspaceEditorError("WORKSPACE_CONFLICT");
    }
    if (start.input.action === "try") await trialAgentsPrompt(tx, rep, start.input);
    else if (knowledge?.representativeId === rep.id) await knowledge.authorize(tx);
    else throw new WorkspaceEditorError("WORKSPACE_CONFLICT");
  };
  const answer = await withLocalTrace("workspace-trial", { runId }, async () => {
    markLocalTraceSensitive();
    const context = { traceId: runId, runId, sessionId: runId, timezone, attachments: [],
      idempotencyKey: runId, representativeId, userId: ownerId };
    const tools = knowledge ? await createV2Capabilities({ fixedSkills: knowledge.fixedSkills }, context, signal) : [];
    return delegateAgentV2.run({
      requestId: runId, sessionId: runId, scope: hash([representativeId, runId]), timezone,
      context, userText: start.input.text, ...(knowledge ? { trialReference: knowledge.trialReference } : {}),
      instructions: knowledge?.instructions ?? "仅试用工作区指令。没有接入知识库、技能或工具，不得声称已执行操作。\n" + draft?.prompt,
      model: start.model, tools, disableClarification: true, budget: resolveV2Budget(), signal,
      authorize: async boundary => {
        if (!knowledge && boundary !== "model" && boundary !== "release") throw new WorkspaceEditorError("WORKSPACE_INVALID");
        await prisma.$transaction(current, { isolationLevel: "Serializable" });
      },
    });
  }).catch(() => null);
  const complete = answer?.status === "completed" && !answer.skillDeliveryIssue && answer.text.trim() && answer.modelCalls > 0 &&
    answer.platformSystemRevisions.length === answer.modelCalls &&
    answer.platformSystemRevisions.every(revision => revision === platformRevision);
  const status = complete ? "completed" : "failed";
  return prisma.$transaction(async tx => {
    await current(tx);
    await tx.workspaceReceipt.create({ data: { ...resultKey, requestDigest,
      result: { status, platformRevision, instructionSources: draft?.instructionSources ?? [],
        ...(knowledge ? { versionId: knowledge.versionId, snapshotId: knowledge.snapshotId, digest: knowledge.digest,
          modelProfile: answer?.modelProfile ?? null, calls: answer?.modelCalls ?? null,
          inputTokens: answer?.usage.inputTokens ?? null, outputTokens: answer?.usage.outputTokens ?? null } : {}) } } });
    return complete ? { status, text: answer.text } : { status };
  }, { isolationLevel: "Serializable" });
}
