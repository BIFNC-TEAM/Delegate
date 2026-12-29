import {
  defaultKnowledgeSettings,
  type KnowledgeSettings,
} from "@delegate/domain/representative-knowledge-settings";

type Channels = NonNullable<KnowledgeSettings["channels"]>;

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
