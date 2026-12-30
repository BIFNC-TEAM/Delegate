import { createHash } from "node:crypto";
import { z } from "zod";
import { lockManagedWorkspace } from "./workspace/scope";
import { WorkspaceEditorError } from "./workspace/editor";
import { prisma } from "./prisma";
import { generalCodeExecutionAvailability } from "@delegate/compute-protocol";
import { getRepresentativeRuntimeAuthoritySnapshot, type RepresentativeSetupSnapshot } from "./representative-setup";
import { runConversationWriteTransaction } from "./conversation-platform";
import { restrictV2Runs } from "./v2-approval-control";
import { assertOwnerCanApproveCompute } from "./owner-access";

export type RepresentativeComputePolicyView = {
  asOf: string;
  authoritySequence?: number;
  state: "ready" | "unpublished" | "unavailable";
  publishedVersion: { id: string; number: number; publishedAt: string } | null;
  /** Published ceiling intersected with live restrictions; not a per-action decision. */
  runtimeCeiling: RepresentativeSetupSnapshot["compute"] | null;
  codeExecution?: { available: boolean; profileId: string | null; reason: string };
};

/** Owner-facing explanation only. Execution still revalidates each request. */
export async function getRepresentativeComputePolicyView(slug: string): Promise<RepresentativeComputePolicyView | null> {
  const asOf = new Date().toISOString();
  if (!process.env.DATABASE_URL?.trim()) return { asOf, state: "unavailable", publishedVersion: null, runtimeCeiling: null };
  const representative = await prisma.representative.findUnique({
    where: { slug }, select: { id: true, workspaceAuthoritySequence: true, activeVersion: { select: { id: true, versionNumber: true, publishedAt: true } } },
  });
  if (!representative) return null;
  const version = representative.activeVersion;
  if (!version) return { asOf, state: "unpublished", publishedVersion: null, runtimeCeiling: null };
  // Pin this read to the observed version; use the SAME resolver as execution,
  // not a parallel implementation of allow/ask/deny precedence in the UI.
  const authority = await getRepresentativeRuntimeAuthoritySnapshot(slug, version.id);
  return {
    asOf, authoritySequence: representative.workspaceAuthoritySequence, state: authority ? "ready" : "unavailable",
    publishedVersion: { id: version.id, number: version.versionNumber, publishedAt: version.publishedAt.toISOString() },
    runtimeCeiling: authority?.compute ?? null,
    codeExecution: generalCodeExecutionAvailability,
  };
}

// This action can only narrow the current grant. Enabling requires a reviewed
// release. A lost response must never disable a later grant on retry.
const stop = z.strictObject({ action: z.literal("disable"), versionId: z.string().min(1).max(191),
  authoritySequence: z.number().int().nonnegative(), operationId: z.string().uuid().toLowerCase(),
  stopRunning: z.boolean().optional() });
const stopped = z.strictObject({ representativeId: z.string(), versionId: z.string(),
  enabled: z.literal(false), authoritySequence: z.number().int(), stopRunning: z.literal(true).optional() });

export async function disableRepresentativeCompute(ownerId: string, slug: string, payload: unknown) {
  const parsed = stop.safeParse(payload);
  if (!parsed.success) throw new WorkspaceEditorError("WORKSPACE_INVALID");
  const { operationId, versionId, authoritySequence, stopRunning = false } = parsed.data;
  return runConversationWriteTransaction(async tx => {
    const rep = await tx.representative.findUniqueOrThrow({ where: { slug, ownerId }, select: { id: true } });
    await lockManagedWorkspace(tx, ownerId, rep.id);
    // Workspace management and approval permissions may differ within an organization.
    if (stopRunning) await assertOwnerCanApproveCompute(ownerId, id => tx.owner.findUnique({
      where: { id }, select: { organizationId: true, organizationMember: { select: {
        organizationId: true, canApproveCompute: true, canManageBilling: true, canManagePolicies: true,
      } } },
    }));
    // Preserve the digest of old disable-only receipts. A retry cannot widen its scope.
    const scope = stopRunning ? { stopRunning: true } : {};
    const requestDigest = createHash("sha256").update(JSON.stringify([
      "compute.disable", rep.id, versionId, authoritySequence, ...(stopRunning ? [scope] : []),
    ])).digest("hex");
    const receipt = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: { ownerId, operationId } } });
    if (receipt) {
      if (receipt.requestDigest !== requestDigest) throw new WorkspaceEditorError("WORKSPACE_CONFLICT");
      return stopped.parse(receipt.result);
    }
    const changed = await tx.representative.updateMany({
      where: { id: rep.id, ownerId, activeVersionId: versionId, workspaceAuthoritySequence: authoritySequence, computeEnabled: true },
      data: { computeEnabled: false, workspaceAuthoritySequence: { increment: 1 } },
    });
    if (!changed.count) throw new WorkspaceEditorError("WORKSPACE_CONFLICT");
    await restrictV2Runs(tx, rep.id, ownerId, stopRunning);
    const result = stopped.parse({ representativeId: rep.id, versionId, enabled: false, authoritySequence: authoritySequence + 1, ...scope });
    await tx.workspaceReceipt.create({ data: { ownerId, operationId, requestDigest, result } });
    await tx.eventAudit.create({ data: { ownerId, representativeId: rep.id, type: "COMPUTE_POLICY_CHANGED",
      payload: { kind: "compute_disabled", versionId, authoritySequence: result.authoritySequence, ...scope } } });
    return result;
  });
}
