import type { KnowledgeAssetVisibility } from "@prisma/client";

// The historical profile document duplicates the public card and old task
// settings. Keep it available for indexing and audit, outside model context.
// Query the pinned version (including a backfilled one), never the current rep.
export const profileResourceKey = "identity/profile.md";
export const taskKnowledgeFilter = {
  NOT: { resourceKey: profileResourceKey, publishedVersion: { workspaceVersion: { isNot: null } } },
} as const;

// Immutable versions pin content only. Even approved, enabled bindings
// cannot publish an Owner-only or organization-only asset.
export const publishedAssetVisibilities: readonly KnowledgeAssetVisibility[] = [
  "SELECTED_REPRESENTATIVES", "PUBLIC_MATERIAL",
];

export function publicKnowledgeAssetFilter(ownerId: string) {
  return {
    ownerId, archivedAt: null, status: { not: "ARCHIVED" as const },
    visibility: { in: [...publishedAssetVisibilities] },
  };
}
