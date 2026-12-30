const maxAge = 15 * 60_000;

// Never put the message or a session identifier in a login URL. Use the
// current tab only and consume the draft once, after the server has restored
// the same browser conversation. An identity rotation invalidates it.
export function saveCheckoutDraft(storage: Storage, slug: string, scope: string, text: string) {
  const key = `delegate:checkout-draft:${slug}`;
  storage.removeItem(key);
  if (scope && text) storage.setItem(key, JSON.stringify({ scope, text, time: Date.now() }));
}

export function takeCheckoutDraft(storage: Storage, slug: string, scope: string) {
  const key = `delegate:checkout-draft:${slug}`;
  const raw = storage.getItem(key);
  if (!raw) return "";
  storage.removeItem(key);
  try {
    const draft = JSON.parse(raw);
    const age = Date.now() - draft.time;
    return scope && draft.scope === scope && typeof draft.text === "string"
      && age >= 0 && age < maxAge ? draft.text as string : "";
  } catch {
    return "";
  }
}
