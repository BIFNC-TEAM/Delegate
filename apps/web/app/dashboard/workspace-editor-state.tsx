import {
  checkAgentsMd, mergeAgentsMd, updateAgentsForm,
  type AgentsForm, type AgentsMode, type AgentsScope,
} from "@delegate/web-data/workspace-agents";

export type WorkspaceSnapshot = Record<AgentsScope, { text: string; revisionId: string | null }> & {
  selection: Record<AgentsScope, boolean>;
  published: boolean;
  live?: boolean;
};

export const scopes = ["representative", "owner"] as const;

export function isChanged(saved: WorkspaceSnapshot, draft: WorkspaceSnapshot, scope: AgentsScope) {
  return saved[scope].text !== draft[scope].text || (scope === "representative"
    && scopes.some(source => saved.selection[source] !== draft.selection[source]));
}

export function applySavedScope(current: WorkspaceSnapshot, saved: WorkspaceSnapshot, scope: AgentsScope) {
  return {
    ...current,
    [scope]: saved[scope],
    selection: scope === "representative" ? saved.selection : current.selection,
  };
}

export function editFields(text: string, changes: Partial<AgentsForm>) {
  try {
    return updateAgentsForm(text, changes);
  } catch {
    // A partially typed value stays in the form until it can round-trip safely.
    return null;
  }
}

export function previewWorkspace(draft: WorkspaceSnapshot, scope: AgentsScope, mode: AgentsMode) {
  const file = checkAgentsMd(draft[scope].text, mode, scope);
  const merged = mergeAgentsMd(scopes.map(source => ({
    scope: source,
    selected: draft.selection[source],
    text: draft[source].text,
    // Untitled files and unsaved edits are scoped to this local preview only.
    revisionId: draft[source].revisionId ?? "local",
  })));
  // Strict checking applies to the edited file. Preview always follows runtime
  // rules. Keep reference failures, including those raised by the other file.
  const diagnostics = [...file.diagnostics, ...merged.diagnostics.filter(item =>
    item.scope !== scope || item.code === "reference" || item.code === "source")];
  return { file, merged, diagnostics };
}

type SaveRequest = {
  action: "save";
  scope: AgentsScope;
  expectedRevision: string | null;
  text: string;
  selection?: WorkspaceSnapshot["selection"];
  operationId: string;
};

export function workspaceSave(draft: WorkspaceSnapshot, scope: AgentsScope, previous?: SaveRequest): SaveRequest {
  const { revisionId: expectedRevision, text } = draft[scope];
  if (previous && previous.scope === scope && previous.expectedRevision === expectedRevision && previous.text === text
    && (scope === "owner" || scopes.every(key => previous.selection?.[key] === draft.selection[key]))) {
    return previous;
  }
  return {
    action: "save", scope, expectedRevision, text, operationId: crypto.randomUUID(),
    ...(scope === "representative" ? { selection: { ...draft.selection } } : {}),
  };
}

// History supplies content, never the revision against which the next save is conditional.
export function restoreDraftContent(current: WorkspaceSnapshot, scope: AgentsScope,
  entry: { text: string; selection?: WorkspaceSnapshot["selection"] }) {
  return {
    ...current, [scope]: { ...current[scope], text: entry.text },
    selection: scope === "representative" && entry.selection ? entry.selection : current.selection,
  };
}
