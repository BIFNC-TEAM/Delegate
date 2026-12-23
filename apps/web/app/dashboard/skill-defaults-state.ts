import { z } from "zod";

const endpoint = "/api/dashboard/skills/defaults";
const selection = z.object({ enabled: z.boolean(), revision: z.number().int().nonnegative() });
const item = selection.extend({
  installId: z.string().min(1), displayName: z.string(), slug: z.string(),
  source: z.enum(["builtin", "clawhub"]), version: z.string().nullable(),
  platform: z.boolean(), archived: z.boolean(),
});
const list = z.object({ items: z.array(item) });

export type DefaultItem = z.infer<typeof item>;
export type DefaultChange = {
  installId: string;
  enabled: boolean;
  expectedRevision: number;
  operationId: string;
};
export type DefaultsState = {
  items: DefaultItem[] | null;
  pending?: DefaultChange;
  problem?: number;
  saved?: string;
};

export function defaultChange({ installId, revision }: DefaultItem, enabled: boolean, previous?: DefaultChange): DefaultChange {
  if (previous?.installId === installId && previous.enabled === enabled && previous.expectedRevision === revision) {
    return previous;
  }
  return { installId, enabled, expectedRevision: revision, operationId: crypto.randomUUID() };
}

export function editable(item: DefaultItem) {
  return !item.platform && (!item.archived || item.enabled);
}

// A conflict reloads the current selection, never the write. Retain the original
// intent across read failures, and match only by installation after a reload.
export async function loadDefaults(signal?: AbortSignal, pending?: DefaultChange): Promise<DefaultsState> {
  const retained = pending ? { pending } : {};
  try {
    const response = await fetch(endpoint, { cache: "no-store", signal: signal ?? null });
    if (!response.ok) return { items: null, problem: response.status, ...retained };
    const { items } = list.parse(await response.json());
    if (!pending) return { items };
    return items.some(row => row.installId === pending.installId)
      ? { items, pending, problem: 409 }
      : { items, problem: 404 };
  } catch {
    return { items: null, problem: 503, ...retained };
  }
}

export async function saveDefault(items: DefaultItem[], pending: DefaultChange): Promise<DefaultsState> {
  try {
    const response = await fetch(endpoint, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(pending),
    });
    if (response.status === 409) return loadDefaults(undefined, pending);
    if ([400, 401, 403, 404].includes(response.status)) return { items: null, problem: response.status, pending };
    if (response.ok) {
      const result = selection.parse(await response.json());
      if (result.enabled === pending.enabled && result.revision > pending.expectedRevision) {
        return {
          items: items.map(row => row.installId === pending.installId ? { ...row, ...result } : row),
          saved: pending.installId,
        };
      }
    }
  } catch {
    // A missing or invalid receipt cannot tell us whether the write committed.
  }
  return { items, pending, problem: 503 };
}
