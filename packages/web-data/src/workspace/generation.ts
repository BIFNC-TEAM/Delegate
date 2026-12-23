import type { Prisma } from "@prisma/client";
import { InvalidWorkspacePin, readWorkspacePin, validateExecution } from "./history";

const legacyEvent = "generation.requested";
const pinnedEvent = "generation.workspace.requested";

// The old claimant filters on a literal event type. Keep its idempotency key
// for reconciliation, but never route a pinned generation to that claimant.
export const generationRequests = { in: [legacyEvent, pinnedEvent] };
export function generationEvent(snapshotId: string | null) {
  return snapshotId ? pinnedEvent : legacyEvent;
}

type Run = { id: string; conversationId: string; inputMessageId: string; workspaceSnapshotId: string | null };
export function matchesEnqueueRecord(event: { eventType: string; payload: Prisma.JsonValue }, run: Run) {
  if (!run.workspaceSnapshotId) return event.eventType !== pinnedEvent;
  const body = event.payload;
  return event.eventType === pinnedEvent && !!body && typeof body === "object" && !Array.isArray(body)
    && body.runId === run.id && body.conversationId === run.conversationId
    && body.messageId === run.inputMessageId && body.workspaceSnapshotId === run.workspaceSnapshotId;
}

export const versionMapping = { select: { workspaceVersion: { select: { versionId: true } } } } as const;

type Tx = Prisma.TransactionClient;
type Mapping = { workspaceVersion: { versionId: string } | null };

// Called under the conversation lock, after choosing the formal version.
// Lock the pointer through the enqueue commit, not the editable source files.
export async function pinForGeneration(tx: Tx, input: {
  representativeId: string; versionId: string | null; mapping: Mapping | null;
  retry?: { conversationId: string; messageId: string };
}) {
  const { representativeId, versionId, mapping, retry } = input;
  if (!mapping?.workspaceVersion) return null;
  if (!versionId || versionId !== mapping.workspaceVersion.versionId) throw new InvalidWorkspacePin();
  const [state] = await tx.$queryRaw<{ ownerId: string; currentId: string; publishedId: string; confirmation: number }[]>`
    SELECT "ownerId", "currentId", "publishedId", confirmation FROM "WorkspaceVersion"
    WHERE "versionId" = ${versionId} AND "representativeId" = ${representativeId} FOR SHARE
  `;
  if (!state) throw new InvalidWorkspacePin();
  const scope = { ownerId: state.ownerId, representativeId, versionId };
  let snapshotId: string | null = state.currentId;
  if (retry) {
    const prior = await tx.generationRun.findFirst({
      where: { conversationId: retry.conversationId, inputMessageId: retry.messageId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { representativeVersionId: true, workspaceSnapshotId: true },
    });
    // An explicitly reopened clarification can be in another formal version.
    if (prior?.representativeVersionId === versionId) snapshotId = prior.workspaceSnapshotId;
  }
  // A legacy retry can have no pin. It must never adopt a newer non-legacy prompt.
  const pin = await readWorkspacePin(tx, { ...scope, snapshotId: snapshotId ?? state.publishedId });
  if ((pin.content as { format: unknown }).format === "legacy") {
    // After the first activation even restored and retried legacy runs have
    // an explicit pin. Existing null-pinned work is never rewritten.
    return state.confirmation > 0 ? pin.id : null;
  }
  if (!snapshotId) throw new InvalidWorkspacePin();
  // Reject corrupt instructions before reopening a failed episode, writing a
  // message or reserving credit. No draft reads or Markdown parsing here.
  validateExecution(scope, pin);
  return snapshotId;
}
