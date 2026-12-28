import { generationSnapshotId } from "./workspace/generation";
import { createHash } from "node:crypto";
import { resolveWebConversationSkillVersion } from "./conversation-platform";
import { indexClawHubPins, inspectClawHubBatch } from "./clawhub-runtime-release";
import { prisma } from "./prisma";
import { describePublicClawHubSkillChoices, parseClawHubSkillSelection } from "./clawhub-skill-adapter";

type Scope = { representativeSlug: string; audienceIdentityId: string; audienceId: string };

async function currentCatalog(scope: Scope) {
  if (!process.env.DATABASE_URL?.trim()) return null;
  const representativeVersionId = await resolveWebConversationSkillVersion(scope);
  if (!representativeVersionId) return null;
  const version = await prisma.representativeVersion.findFirst({
    where: { id: representativeVersionId, status: "PUBLISHED", representative: { slug: scope.representativeSlug } },
    select: {
      representativeId: true, snapshot: true,
      workspaceVersion: { select: { confirmation: true, current: { select: { id: true, content: true } } } },
    },
  });
  if (!version) return null;
  const current = version.workspaceVersion?.current;
  const doc = current?.content;
  const format = doc && typeof doc === "object" && !Array.isArray(doc) ? doc.format : null;
  if (current && format !== "legacy" && format !== 1) return null;
  const snapshotId = current
    ? generationSnapshotId(current.id, format, version.workspaceVersion!.confirmation) ?? undefined
    : undefined;
  const { pins, incomplete } = indexClawHubPins(version.snapshot);
  const { authorized, unavailable } = await inspectClawHubBatch(
    { representativeId: version.representativeId, published: true }, [...pins.values()], false,
  );
  const skillPacks = [...pins.values()].filter(pin => authorized.has(pin.releaseId));
  return { skillPacks, representativeVersionId, snapshotId, incomplete: incomplete || unavailable };
}

export async function listPublicClawHubSkillCatalog(scope: Scope, offset: number) {
  const catalog = await currentCatalog(scope);
  if (!catalog) return { skills: [], state: "complete" as const, nextOffset: null, snapshotKey: null };
  const choices = describePublicClawHubSkillChoices(catalog.skillPacks, catalog.representativeVersionId, catalog.snapshotId)
    .sort((first, second) => first.name.localeCompare(second.name) || first.slug.localeCompare(second.slug));
  const pageSize = 24;
  return {
    skills: choices.slice(offset, offset + pageSize),
    snapshotKey: createHash("sha256").update(JSON.stringify([catalog.representativeVersionId, choices.map(item => item.choice), ...(catalog.snapshotId ? [catalog.snapshotId] : [])])).digest("hex"),
    state: catalog.incomplete ? "partial" as const : "complete" as const,
    nextOffset: offset + pageSize < choices.length ? offset + pageSize : null,
  };
}

/** Early feedback for stale selections; the worker independently checks the pinned accepted run. */
export async function checkPublicClawHubSkillSelection(scope: Scope, message: string) {
  if (!message.startsWith("$@")) return true;
  const catalog = await currentCatalog(scope);
  return catalog !== null && parseClawHubSkillSelection(message, catalog.skillPacks, catalog.representativeVersionId, catalog.snapshotId).kind === "explicit";
}
