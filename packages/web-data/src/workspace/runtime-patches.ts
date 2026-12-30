import type { SkillPack } from "@delegate/domain";
import { prisma } from "../prisma";
import { assertBuiltinPublication } from "../skill-publication-bindings";
import { frozenPatch, type FrozenPatch } from "./patch-content";

// A worker obtains this from the claimed task, never from a visitor request.
type Target = { representativeId: string; versionId: string; snapshotId: string };

export async function verifyPinnedSkill(target: Target, skill: SkillPack, binding: FrozenPatch) {
  const parsed = frozenPatch.safeParse(binding);
  if (!parsed.success) return false;
  const pin = parsed.data;
  if (pin.skillPackId !== skill.id || pin.slug !== skill.slug || pin.version !== skill.version ||
    pin.source !== skill.source || pin.sourceDigest !== skill.contentDigest || pin.releaseId !== skill.releaseId ||
    (pin.source === "builtin" && (!skill.instructions || "sha256:" + skill.instructionsSha256 !== pin.sourceDigest))) return false;
  const { representativeId, versionId, snapshotId } = target;
  return prisma.$transaction(async tx => {
    const [row] = await tx.$queryRaw<{ ownerId: string }[]>`
      SELECT s."ownerId" FROM "WorkspaceSnapshot" s
      JOIN "RepresentativeVersion" v ON v.id = s."versionId" AND v."representativeId" = s."representativeId"
      JOIN "RepresentativeSkillPack" b ON b."representativeId" = s."representativeId" AND b.enabled
      JOIN "WorkspaceSkillInstall" i ON i.id = b."workspaceInstallId" AND i."ownerId" = s."ownerId"
      JOIN "WorkspaceSkillRelease" r ON r."installId" = i.id
      WHERE s.id = ${snapshotId} AND v.id = ${versionId} AND v.status = 'PUBLISHED'
        AND s."representativeId" = ${representativeId} AND i.id = ${pin.installId}
        AND b."skillPackId" = i."skillPackId" AND i."skillPackId" = ${pin.skillPackId}
        AND r.id = ${pin.releaseId} AND r.version = ${pin.version} AND r.status IN ('INSTALLED', 'SUPERSEDED')
        AND s.content->'patches' @> ${JSON.stringify([{ digest: pin.digest }])}::jsonb
    `;
    if (!row) return false;
    if (pin.source === "builtin") {
      await assertBuiltinPublication(tx, { representativeId, ownerId: row.ownerId, pinned: true, snapshot: {} }, [skill]);
    }
    // ClawHub package verification remains in the original adapter at each boundary.
    return true;
  });
}
