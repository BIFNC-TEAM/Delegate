import { randomUUID } from "node:crypto";
import { previewRepresentativeVersion } from "../src/conversation-platform";
import { initializeWorkspaceDraft } from "../src/workspace/editor";
import { prisma } from "../src/prisma";

// The older suites construct complete synthetic setups directly in SQL.
// Model the form completion separately from requesting a publication review.
export async function completeSyntheticSetup(slug: string) {
  await prisma.$transaction(async tx => {
    const rep = await tx.representative.findUniqueOrThrow({ where: { slug } });
    if (rep.lifecycleState === "DRAFT" && !rep.activeVersionId) {
      await tx.representative.update({ where: { id: rep.id }, data: { lifecycleState: "CONFIGURING" } });
    }
    await initializeWorkspaceDraft(tx, rep, rep);
  });
}
export async function reviewSyntheticPublication(representativeSlug: string, ownerId: string) {
  const input = { ownerId, representativeSlug, mode: "full" };
  const { previewId } = await previewRepresentativeVersion(input);
  return { ...input, previewId, publishedBy: ownerId, operationId: randomUUID() };
}
