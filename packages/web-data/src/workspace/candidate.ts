import { AgentsParseCache, mergeAgentsMd, type AgentsMergeResult } from "./agents";
import type { WorkspaceSelection } from "./scope";

type Revision = { id: string; text: string };
type Local = Revision & { selection: WorkspaceSelection };
export type AgentsBasis = { local: Local; owner: Revision | null };
type Sources = { owner(): Promise<Revision>; local(): Promise<Local> };
type Choice = { mode: "shared" | "online" } | { mode: "personal"; owner: "latest" | "confirmed" };
type Plan = {
  change: "none" | "basis" | "runtime" | "blocked";
  basis: AgentsBasis;
  merged: AgentsMergeResult;
};

function merge({ local, owner }: AgentsBasis, cache: AgentsParseCache) {
  if (local.selection.owner !== !!owner) throw new Error("Invalid workspace basis");
  return mergeAgentsMd([
    ...(owner ? [{ scope: "owner" as const, revisionId: owner.id, selected: true, text: owner.text }] : []),
    { scope: "representative", revisionId: local.id, selected: local.selection.representative, text: local.text },
  ], cache);
}

// Callers authorize and load exact revision IDs in their own transaction. Draft
// loaders are deliberately lazy: a shared update can never read a personal edit.
export async function planAgents(
  choice: Choice, confirmed: AgentsBasis | null, drafts: Sources, cache = new AgentsParseCache(),
): Promise<Plan> {
  const before = confirmed && merge(confirmed, cache);
  if (before && !before.ok) throw new Error("Invalid confirmed instructions");
  if (choice.mode !== "personal") {
    if (!confirmed || !before) throw new Error("Missing confirmed workspace");
    if (choice.mode === "online" || !confirmed.local.selection.owner) {
      return { change: "none", basis: confirmed, merged: before };
    }
  }
  const local = choice.mode === "personal" ? await drafts.local() : confirmed!.local;
  const retain = choice.mode === "personal" && choice.owner === "confirmed";
  const owner = !local.selection.owner ? null : retain ? confirmed?.owner : await drafts.owner();
  if (local.selection.owner && !owner) throw new Error("Missing confirmed Owner revision");
  const basis = { local, owner: owner ?? null };
  const merged = merge(basis, cache);
  if (!merged.ok) return { change: "blocked", basis, merged };
  // Compare ordered, scope-tagged segments, never mutable IDs or text alone.
  if (!before || !confirmed || JSON.stringify(before.segments) !== JSON.stringify(merged.segments)) {
    return { change: "runtime", basis, merged };
  }
  // A hidden shared edit must not silently advance the reference retained for
  // a later removal of the representative's override.
  if (choice.mode === "shared" ||
    (local.id === confirmed.local.id && owner?.id === confirmed.owner?.id)) {
    return { change: "none", basis: confirmed, merged: before };
  }
  return { change: "basis", basis, merged };
}
