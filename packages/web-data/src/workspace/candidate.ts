import { agentsKeys, agentsLabels } from "./agents-form";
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

// Execution segments express what the model sees. Keep the intent that can
// affect a future parent update separately, ignoring disabled branches.
function activeDeclarations(local: Local, cache: AgentsParseCache) {
  if (!local.selection.representative) return null;
  const file = cache.read("representative", local.id, local.text);
  if (!file) throw new Error("Inconsistent local revision");
  if (!file.status) return null;
  const modules = new Map<string, string | null>();
  for (const m of file.modules) {
    if (!m.active) continue;
    const key = JSON.stringify(m.path);
    if (!modules.has(key)) modules.set(key, m.inherit);
  }
  const fields = file.activeBases.length && file.fields ? agentsKeys.map(key => {
    const field = file.fields!.fields[key];
    return field && typeof field === "object" && !Array.isArray(field) ? field.继承 : null;
  }) : null;
  return { modules, fields };
}

export function declarations(local: Local, cache: AgentsParseCache) {
  const { owner, representative } = local.selection;
  const active = activeDeclarations(local, cache);
  if (!active) return representative ? [owner, true, false] : [owner, false];
  return [owner, true, true, [...active.modules], active.fields];
}

export function inheritanceSummary(local: Local) {
  const active = activeDeclarations(local, new AgentsParseCache());
  const refs: { path: string[]; source: string }[] = [];
  if (!active) return refs;
  for (const [path, source] of active.modules) {
    if (source) refs.push({ path: JSON.parse(path), source });
  }
  active.fields?.forEach((source, i) => {
    if (source) refs.push({ path: ["基础配置", agentsLabels[agentsKeys[i]!]], source });
  });
  return refs;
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
    JSON.stringify(declarations(local, cache)) === JSON.stringify(declarations(confirmed.local, cache))) {
    return { change: "none", basis: confirmed, merged: before };
  }
  return { change: "basis", basis, merged };
}
