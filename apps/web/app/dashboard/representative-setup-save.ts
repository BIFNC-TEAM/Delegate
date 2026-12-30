import {
  defaultKnowledgeSettings,
  type KnowledgeSettings,
} from "@delegate/domain/representative-knowledge-settings";

type Channels = NonNullable<KnowledgeSettings["channels"]>;

// The legacy picker is outside the draft. Capture a copy for comparison
// without writing it back over the bindings from the other window.
export function captureUnsavedSetup<T>(draft: T, ids: readonly string[]) {
  return { draft, knowledgeAssetIds: [...ids] };
}

export function sameStringSet(left: string[], right: string[]) {
  if (left.length !== right.length) return false;
  const values = new Set(left);
  return right.every((value) => values.has(value));
}

// An unavailable baseline is not an empty selection. A profile edit may
// proceed, but only a deliberate edit to a loaded selection can write grants.
export function shouldPatchKnowledgeBindings(input: {
  loading: boolean;
  readError: string | null;
  selected: string[];
  saved: string[];
}) {
  return !input.loading && input.readError === null && !sameStringSet(input.selected, input.saved);
}

// A legacy draft leaves settings absent. A new workbench draft must wait
// for verified links (null) before it can safely initialize its file list.
export function resolveDraftKnowledgeSettings(
  draft: { id: string; knowledgeSettings?: KnowledgeSettings },
  selected: string[],
  state: { loading: boolean; readError: string | null },
): KnowledgeSettings | null | undefined {
  if (draft.knowledgeSettings || !draft.id.startsWith("onboarding-")) return draft.knowledgeSettings;
  if (state.loading || state.readError !== null) return null;
  return defaultKnowledgeSettings(selected);
}

export function withDraftChannels(
  current: KnowledgeSettings | undefined,
  saved: Channels & { knowledgeSettings?: KnowledgeSettings },
  savedAssetIds: string[],
  channels: Channels,
): KnowledgeSettings | undefined {
  const original = saved.knowledgeSettings?.channels ?? saved;
  const settings = current ?? defaultKnowledgeSettings(savedAssetIds);
  if (original.publicMode !== channels.publicMode ||
      original.groupActivation !== channels.groupActivation) {
    return { ...settings, channels };
  }
  // Older drafts inherit the channel values from the representative. Undoing
  // the edit must not leave a synthetic settings object or discard other edits.
  const restored = { ...settings, channels: saved.knowledgeSettings?.channels };
  if (!saved.knowledgeSettings &&
      JSON.stringify(restored) === JSON.stringify(defaultKnowledgeSettings(savedAssetIds))) {
    return undefined;
  }
  return restored;
}

export async function saveRepresentativeSetupRequests(params: {
  representativeSlug: string;
  setup: unknown;
  knowledgeAssetIds: string[];
  bindingChanged: boolean;
  fetchImpl?: typeof fetch;
}) {
  const fetchImpl = params.fetchImpl ?? fetch;
  const setup = params.setup;
  const payload = setup && typeof setup === "object" && "languages" in setup && Array.isArray(setup.languages)
    ? { ...setup, languages: setup.languages.map(value => typeof value === "string" ? value.trim() : value)
        .filter(value => value !== "") }
    : setup;
  const setupResponse = await fetchImpl(
    `/api/dashboard/representatives/${params.representativeSlug}/setup`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    },
  );
  let bindingResponse: Response | null = null;
  let bindingError: unknown = null;
  if (setupResponse.ok && params.bindingChanged && !setupResponse.headers.has("X-Setup-Replayed-Revision")) {
    try {
      bindingResponse = await fetchImpl(
        `/api/dashboard/representatives/${params.representativeSlug}/knowledge-assets`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ assetIds: params.knowledgeAssetIds }),
        },
      );
    } catch (error) {
      // Preserve the successful setup response so the caller can adopt its
      // committed revision even when the follow-up binding request never
      // receives an HTTP response.
      bindingError = error;
    }
  }

  return { setupResponse, bindingResponse, bindingError };
}
