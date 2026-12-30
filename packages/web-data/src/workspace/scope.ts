import type { Prisma, Representative } from "@prisma/client";
import { z } from "zod";
import { assertOwnerCanApproveCompute, assertOwnerCanManageSkills, RepresentativeAccessError } from "../owner-access";

type Identity = Pick<Representative, "id" | "ownerId">;

// Only the read format tolerates null placeholders. Writes must never accept parent IDs.
const storedChain = z.strictObject({
  platform: z.literal("platform"),
  organization: z.null().optional(),
  owner: z.string().min(1),
  group: z.null().optional(),
  representative: z.string().min(1),
});

export const workspaceSelection = z.strictObject({ owner: z.boolean(), representative: z.boolean() });
export type WorkspaceSelection = z.infer<typeof workspaceSelection>;

// The existing Owner and Representative keys are the workspace keys. No editable parent edge.
export function resolveWorkspaceChain(rep: Identity) {
  return { platform: "platform", owner: rep.ownerId, representative: rep.id } as const;
}

export function checkWorkspaceChain(value: unknown, rep: Identity) {
  const ref = storedChain.safeParse(value);
  if (!ref.success || ref.data.owner !== rep.ownerId || ref.data.representative !== rep.id) {
    throw new Error("Invalid workspace reference");
  }
  return resolveWorkspaceChain(rep);
}

// Call inside the writing transaction, including for an idempotent replay.
// The session principal is passed separately from the untrusted editor payload.
export async function lockManagedWorkspace(tx: Prisma.TransactionClient, ownerId: string, representativeId: string) {
  const [rep] = await tx.$queryRaw<Identity[]>`
    SELECT id, "ownerId" FROM "Representative"
    WHERE id = ${representativeId} AND "ownerId" = ${ownerId} FOR UPDATE
  `;
  if (!rep) throw new RepresentativeAccessError("Representative not found.", 404);
  await lockWorkspaceManager(tx, ownerId);
  return resolveWorkspaceChain(rep);
}

// Creation has no representative row to lock yet. Protect both the Owner's
// organization and the matching grant until all dependent writes commit.
export function lockWorkspaceManager(tx: Prisma.TransactionClient, ownerId: string) {
  return lockOwnerGrant(tx, ownerId, assertOwnerCanManageSkills);
}

export function lockComputeApprover(tx: Prisma.TransactionClient, ownerId: string) {
  return lockOwnerGrant(tx, ownerId, assertOwnerCanApproveCompute);
}

async function lockOwnerGrant(tx: Prisma.TransactionClient, ownerId: string, check: typeof assertOwnerCanManageSkills) {
  const [owner] = await tx.$queryRaw<{ id: string; displayName: string; accountDisplayName: string | null; organizationId: string | null }[]>`
    SELECT id, "displayName", "accountDisplayName", "organizationId" FROM "Owner" WHERE id = ${ownerId} FOR SHARE
  `;
  if (!owner) throw new RepresentativeAccessError("Authentication required.", 401);
  await check(ownerId, async id => {
    const [member] = owner.organizationId === null ? [] : await tx.$queryRaw<{
      organizationId: string; canApproveCompute: boolean; canManageBilling: boolean; canManagePolicies: boolean;
    }[]>`
      SELECT "organizationId", "canApproveCompute", "canManageBilling", "canManagePolicies"
      FROM "OrganizationMember" WHERE "ownerId" = ${id} AND "organizationId" = ${owner.organizationId} FOR SHARE
    `;
    return { ...owner, organizationMember: member ?? null };
  });
  return owner;
}
