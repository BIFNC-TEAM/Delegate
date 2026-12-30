import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { isAgentContextArtifactAuthorized } from "./agent-context-authorization";
import { validV2DeliveryIdentity } from "./v2-approval-access";

type Tx = Prisma.TransactionClient;
const id = z.string().min(1);
const binding = z.object({
  protocol: z.literal("v2_web_action"), approvalId: id, executionId: id, sessionId: id, digest: id,
  runId: id, conversationId: id, episodeId: id, representativeId: id, audienceIdentityId: id,
  contactId: id, versionId: id,
});
const delivered = z.object({
  kind: z.literal("compute_approval_result"), outcome: z.literal("completed"),
  approvalId: id, artifactIds: z.array(id),
});
const record = (value: Prisma.JsonValue | undefined) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : undefined;

// A stored artifact by itself does not prove that this visitor can read it.
// The only exception to normal Web delivery is a successful task retained
// when its episode closed. Never publish that result into conversation history.
async function authorizedResult(tx: Tx, conversationId: string, runId: string, download?: {
  artifactId: string; audienceIdentityId: string; representativeSlug: string;
}) {
  const run = await tx.generationRun.findFirst({
    where: { id: runId, conversationId, status: "COMPLETED" },
    select: {
      contextSnapshot: true, errorCode: true, episodeId: true,
      conversation: { select: { representative: { select: { slug: true } }, audienceIdentityId: true } },
      outputMessage: { select: { deliveryStatus: true, episodeId: true, redactedAt: true, content: true } },
    },
  });
  const frozen = record(record(run?.contextSnapshot)?.v2ComputeApproval);
  const parsed = binding.safeParse(frozen);
  if (!run || !frozen || !parsed.success) return null;
  const b = parsed.data;
  const { audienceIdentityId, representative } = run.conversation;
  if (b.runId !== runId || b.conversationId !== conversationId || b.episodeId !== run.episodeId ||
      audienceIdentityId !== b.audienceIdentityId || (download && (download.audienceIdentityId !== audienceIdentityId ||
        download.representativeSlug !== representative.slug))) return null;

  const message = run.outputMessage;
  if (message?.redactedAt) return null;
  if (run.errorCode !== "v2_episode_closed") {
    const sent = delivered.safeParse(message?.content);
    if (!download || run.errorCode || message?.deliveryStatus !== "SENT" || message.episodeId !== b.episodeId ||
        !sent.success || sent.data.approvalId !== b.approvalId || !sent.data.artifactIds.includes(download.artifactId)) return null;
  }
  if (!await validV2DeliveryIdentity(tx, runId)) return null;
  const scope = { representativeId: b.representativeId, contactId: b.contactId, conversationId };
  const approval = await tx.approvalRequest.findFirst({
    where: { ...scope, id: b.approvalId, generationRunId: runId, status: "APPROVED", toolExecutionId: b.executionId,
      sessionId: b.sessionId, requestPayloadHash: b.digest, maximumApprovedEffect: { equals: frozen } },
    select: { id: true },
  });
  if (!approval) return null;
  const execution = await tx.toolExecution.findFirst({
    where: { id: b.executionId, sessionId: b.sessionId, approvalRequestId: b.approvalId, requestPayloadHash: b.digest,
      session: { ...scope, generationRunId: runId, representativeVersionId: b.versionId, requestedBy: "AUDIENCE" },
      status: "SUCCEEDED", transportOutcome: "response_received", semanticOutcome: "succeeded" },
    select: { capability: true, requestedPath: true, artifacts: {
      where: { ...scope, sessionId: b.sessionId, OR: [{ retentionUntil: null }, { retentionUntil: { gt: new Date() } }] },
      select: { id: true, kind: true },
    } },
  });
  if (!execution) return null;
  const kind = execution.capability === "BROWSER" ? "SCREENSHOT" : execution.capability === "EXEC"
    ? execution.requestedPath ? "FILE" : "STDOUT" : null;
  const files = execution.artifacts.filter(file => file.kind === kind && (!download || file.id === download.artifactId));
  if (kind && !files.length) return null;
  for (const file of files) {
    if (!await isAgentContextArtifactAuthorized({
      runId, conversationId, representativeId: b.representativeId, audienceIdentityId,
      toolExecutionId: b.executionId, artifactId: file.id,
    }, tx)) return null;
  }
  return { slug: representative.slug, files };
}

export async function readClosedV2TaskResult(tx: Tx, conversationId: string, runId: string): Promise<{
  text: string;
  attachments: { id: string; fileName: string; url: string }[];
} | null> {
  const result = await authorizedResult(tx, conversationId, runId);
  if (!result) return null;
  return {
    text: result.files.length ? "原任务已完成，可下载结果。" : "原任务已完成，没有可下载的文件。",
    attachments: result.files.map(file => ({
      id: file.id,
      fileName: file.kind === "SCREENSHOT" ? "网页截图" : file.kind === "STDOUT" ? "执行结果" : "任务文件",
      url: `/reps/${encodeURIComponent(result.slug)}/chat/artifacts/${encodeURIComponent(file.id)}/download`,
    })),
  };
}

export async function canDownloadV2TaskArtifact(tx: Tx, conversationId: string, runId: string, input: {
  artifactId: string; audienceIdentityId: string; representativeSlug: string;
}) {
  const result = await authorizedResult(tx, conversationId, runId, input);
  return !!result?.files.length;
}
