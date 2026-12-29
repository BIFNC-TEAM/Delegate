import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { RepresentativeCreateInput } from "../representative-setup";

const creationResult = z.strictObject({ representativeId: z.string().min(1) });

export class RepresentativeCreationConflictError extends Error {
  readonly statusCode = 409;
  readonly code = "WORKSPACE_CONFLICT";

  constructor() {
    super("This operation ID was already used for a different request.");
  }
}

// The caller locks and rechecks the Owner's grant first, including on replay.
// Run both steps in the transaction that creates the representative and its bindings.
export async function beginRepresentativeCreation(
  tx: Prisma.TransactionClient,
  ownerId: string,
  operationId: string,
  input: Omit<RepresentativeCreateInput, "ownerName">,
) {
  const key = { ownerId, operationId: z.string().uuid().parse(operationId).toLowerCase() };
  // Keep legacy receipts stable. A wizard's current screen is not part of its
  // content, and the request UUID is already bound to the receipt key.
  const draft = input.onboarding;
  if (draft && draft.requestId.toLowerCase() !== key.operationId) throw new RepresentativeCreationConflictError();
  const requestDigest = createHash("sha256").update(JSON.stringify(draft
    ? ["representative.onboarding", draft.version, draft.fields, draft.customField,
        draft.name, draft.services, draft.tone, draft.avatarUrl]
    : ["representative.create", input.representativeName, input.slug, input.tagline]
  )).digest("hex");

  // The draft editor shares this receipt namespace, including for the first write.
  const lock = "workspace:edit:" + ownerId;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`;
  const previous = await tx.workspaceReceipt.findUnique({ where: { ownerId_operationId: key } });
  let previousId: string | null = null;
  if (previous) {
    const result = creationResult.safeParse(previous.result);
    if (previous.requestDigest !== requestDigest || !result.success) throw new RepresentativeCreationConflictError();
    previousId = result.data.representativeId;
  }

  return {
    previousId,
    async complete(representativeId: string) {
      if (previousId) throw new RepresentativeCreationConflictError();
      await tx.workspaceReceipt.create({ data: { ...key, requestDigest, result: { representativeId } } });
    },
  };
}
