import type { Prisma } from "@prisma/client";
import { skillPackSchema } from "@delegate/domain";
import { freezePatch, frozenPatches, selectedPatchHeads, type PatchBinding } from "./patch-content";

type Scope = { representativeId: string; ownerId: string };
function invalid(): never { throw new Error("workspace_patch_binding_invalid"); }

// Call under the editor lock, alongside publication's independent trust,
// grant, capability and integrity checks. An older source revision may be
// intentionally carried forward to a new release of the same installation.
export async function collectPublicationPatches(tx: Prisma.TransactionClient, scope: Scope, snapshot: unknown, legacy = false) {
  if (!snapshot || typeof snapshot !== "object" || !("skills" in snapshot)) return [];
  if (!Array.isArray(snapshot.skills)) invalid();
  const packs = snapshot.skills.map(value => skillPackSchema.parse(value)).filter(skill => skill.enabled &&
    (skill.source === "clawhub" || (skill.source === "builtin" && !!skill.instructions)));
  if (!packs.length) return [];
  const { representativeId, ownerId } = scope;
  const links = await tx.representativeSkillPack.findMany({
    where: { representativeId, enabled: true, representative: { ownerId }, skillPackId: { in: packs.map(p => p.id) } },
    select: { skillPackId: true, installedVersion: true, skillPack: { select: { slug: true, source: true } },
      workspaceInstall: { select: { id: true, ownerId: true, skillPackId: true, installedVersion: true,
        patchChoices: { where: legacy ? { representativeId: { in: [] } } : { representativeId, ownerId }, select: { useOwner: true, useLocal: true } },
        releases: { where: legacy ? { status: { in: ["INSTALLED", "SUPERSEDED"] },
          version: { in: packs.map(p => p.version ?? "") } } : { status: "INSTALLED" }, select: { id: true, ownerHandle: true, version: true,
          contentDigest: true, instructionsSha256: true } } } } },
  });
  const byId = new Map(links.map(l => [l.skillPackId, l]));
  const selections = new Map<string, { useOwner: boolean; useLocal: boolean | null }>();
  const bindings = packs.map((skill): PatchBinding => {
    const link = byId.get(skill.id);
    const install = link?.workspaceInstall;
    const matching = install?.releases.filter(r => r.version === skill.version);
    const release = matching?.[0];
    if (!link || !install || !release || matching?.length !== 1 || install.ownerId !== ownerId ||
      install.skillPackId !== skill.id || (!legacy && (link.installedVersion !== release.version ||
      install.installedVersion !== release.version || install.releases.length !== 1)) || link.skillPack.slug !== skill.slug ||
      link.skillPack.source.toLowerCase() !== skill.source) invalid();
    const builtin = skill.source === "builtin";
    const sourceDigest = builtin ? "sha256:" + release.instructionsSha256 : release.contentDigest;
    if (!sourceDigest || (builtin ? release.instructionsSha256 !== skill.instructionsSha256
      : skill.releaseId !== release.id || skill.contentDigest !== sourceDigest)) invalid();
    // Unmigrated links do not gain a new choice during a republish.
    selections.set(install.id, (legacy ? null : install.patchChoices[0]) ?? { useOwner: false, useLocal: null });
    return { skillPackId: skill.id, installId: install.id, releaseId: release.id, version: release.version,
      slug: skill.slug, publisher: builtin ? "delegate_builtin" : release.ownerHandle ?? "",
      source: builtin ? "builtin" : "clawhub", sourceDigest };
  });
  const heads = await selectedPatchHeads(tx, scope, selections);
  return frozenPatches.parse(bindings.map(pin =>
    freezePatch(pin, selections.get(pin.installId)!, heads.get(pin.installId) ?? [])));
}
