import { executeToolResponseSchema } from "@delegate/compute-protocol";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { CitationHistoryScope } from "./agent-context-authorization";
import { citationFingerprint } from "./citation-persistence";
import { getRepresentativeRuntimeAuthoritySnapshot } from "./representative-setup";
import { validDirectHistoryIdentity } from "./v2-approval-access";

const traceSchema = z.object({
  agentTrace: z.object({ status: z.literal("partial"), error: z.literal("unknown_effect"), calls: z.array(z.unknown()) }),
});
const expiredCall = z.object({
  toolName: z.literal("execute_in_sandbox"), category: z.literal("sandbox"), requestId: z.string(),
  attempts: z.literal(1), status: z.literal("timeout"), error: z.literal("timeout"),
  logicalActionOrdinal: z.number().int().positive(),
});
const identitySchema = z.object({
  version: z.literal(1), effect: z.literal("write"), ordinal: z.number().int().positive(),
  generationRunId: z.string(), originMessageId: z.string(), attemptId: z.string().min(1),
});

// Only a host-recorded timeout on a direct call can upgrade "unknown" in
// history. A generic program exit 124 or a reused session's last error cannot.
export async function directPythonTimeoutProof(tx: Prisma.TransactionClient, scope: CitationHistoryScope,
  origin: { id: string; inputMessageId: string; contextSnapshot: unknown }) {
  const { representativeId, representativeVersionId, conversationId, contactId, audienceIdentityId } = scope;
  if (scope.sourceChannel !== "web" || !representativeVersionId || !contactId || !audienceIdentityId) return;
  const trace = traceSchema.safeParse(origin.contextSnapshot);
  if (!trace.success) return;
  const calls = trace.data.agentTrace.calls.flatMap(value => {
    const parsed = expiredCall.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
  if (calls.length !== 1 || calls[0]!.requestId !== origin.id) return;
  const ordinal = calls[0]!.logicalActionOrdinal;
  const rows = await tx.toolExecution.findMany({
    where: { session: { requestedBy: "AUDIENCE", representativeId, representativeVersionId, conversationId, contactId,
      generationRunId: origin.id }, actionIdentity: { path: ["ordinal"], equals: ordinal } },
    take: 2, select: { id: true, sessionId: true, approvalRequestId: true, capability: true, requestedCommand: true,
      actionIdentity: true, status: true, policyDecision: true, exitCode: true, finishedAt: true, responseSnapshot: true,
      semanticOutcome: true, transportOutcome: true, artifacts: { where: { kind: "FILE" }, take: 1, select: { id: true } } },
  });
  const row = rows[0];
  if (rows.length !== 1 || !row?.sessionId || row.approvalRequestId || row.capability !== "EXEC"
    || row.requestedCommand !== "isolated_python" || row.policyDecision !== "ALLOW" || row.status !== "FAILED"
    || row.semanticOutcome !== "failed" || row.transportOutcome !== "response_received"
    || row.exitCode !== 124 || !row.finishedAt || row.artifacts.length) return;
  const identity = identitySchema.safeParse(row.actionIdentity);
  if (!identity.success || identity.data.generationRunId !== origin.id || identity.data.originMessageId !== origin.inputMessageId
    || identity.data.ordinal !== ordinal) return;
  const receipt = executeToolResponseSchema.safeParse(row.responseSnapshot);
  if (!receipt.success) return;
  const { outcome, session, execution, artifacts, approvalRequest } = receipt.data;
  if (outcome !== "failed" || approvalRequest || artifacts.some(a => a.kind === "file")
    || session.id !== row.sessionId || session.failureReason !== "isolated_python_command_timeout"
    || session.representativeId !== representativeId || session.representativeVersionId !== representativeVersionId
    || session.contactId !== contactId || session.conversationId !== conversationId || session.requestedBy !== "audience"
    || execution.id !== row.id || execution.sessionId !== row.sessionId || execution.approvalRequestId
    || execution.capability !== "exec" || execution.requestedCommand !== row.requestedCommand || execution.policyDecision !== "allow"
    || execution.status !== "failed" || execution.exitCode !== 124 || execution.finishedAt !== row.finishedAt.toISOString()
    || execution.transportOutcome !== row.transportOutcome || execution.semanticOutcome !== row.semanticOutcome) return;
  if (!await validDirectHistoryIdentity(tx, { runId: scope.runId, representativeId, conversationId, contactId,
    audienceIdentityId, versionId: representativeVersionId }, origin.id)) return;
  const rep = await tx.representative.findUniqueOrThrow({ where: { id: representativeId }, select: { slug: true } });
  const authority = await getRepresentativeRuntimeAuthoritySnapshot(rep.slug, representativeVersionId, tx);
  if (!authority?.compute.enabled || authority.compute.capabilityModes.exec !== "allow"
    || authority.compute.capabilityModes.write !== "allow") return;
  if (authority.compute.capabilityModes.read !== "allow") {
    if (await tx.messageAttachment.findFirst({ where: { messageId: origin.inputMessageId }, select: { id: true } })) return;
    // A deleted attachment must not turn a file-backed request into a pure computation.
    const { requestPayload } = await tx.toolExecution.findUniqueOrThrow({ where: { id: row.id }, select: { requestPayload: true } });
    if (typeof requestPayload !== "string") return;
    try {
      const inputs = JSON.parse(requestPayload)?.isolatedPython?.inputs;
      if (!Array.isArray(inputs) || inputs.length) return;
    } catch { return; }
  }
  return citationFingerprint([identity.data, row.id, row.sessionId, row.finishedAt, row.responseSnapshot]);
}
