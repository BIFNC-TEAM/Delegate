import { createHash } from "node:crypto";
import { resolveWebConversationSkillVersion } from "./conversation-platform";
import { getRepresentativeRuntimeSetupSnapshot } from "./representative-setup";
import { describePublicClawHubSkillChoices, parseClawHubSkillSelection } from "./clawhub-skill-adapter";

type Scope = { representativeSlug: string; audienceIdentityId: string; audienceId: string };

async function currentCatalog(scope: Scope) {
  if (!process.env.DATABASE_URL?.trim()) return null;
  const representativeVersionId = await resolveWebConversationSkillVersion(scope);
  if (!representativeVersionId) return null;
  const setup = await getRepresentativeRuntimeSetupSnapshot(scope.representativeSlug, representativeVersionId);
  return setup ? { setup, representativeVersionId } : null;
}

export async function listPublicClawHubSkillCatalog(scope: Scope, offset: number) {
  const catalog = await currentCatalog(scope);
  if (!catalog) return { skills: [], state: "complete" as const, nextOffset: null, snapshotKey: null };
  const choices = describePublicClawHubSkillChoices(catalog.setup.skillPacks, catalog.representativeVersionId)
    .sort((first, second) => first.name.localeCompare(second.name) || first.slug.localeCompare(second.slug));
  const pageSize = 24;
  return {
    skills: choices.slice(offset, offset + pageSize),
    snapshotKey: createHash("sha256").update(JSON.stringify([catalog.representativeVersionId, choices.map(item => item.choice)])).digest("hex"),
    state: catalog.setup.clawHubCatalogIncomplete ? "partial" as const : "complete" as const,
    nextOffset: offset + pageSize < choices.length ? offset + pageSize : null,
  };
}

/** Early feedback for stale selections; the worker independently checks the pinned accepted run. */
export async function checkPublicClawHubSkillSelection(scope: Scope, message: string) {
  if (!message.startsWith("$@")) return true;
  const catalog = await currentCatalog(scope);
  return catalog !== null && parseClawHubSkillSelection(message, catalog.setup.skillPacks, catalog.representativeVersionId).kind === "explicit";
}
