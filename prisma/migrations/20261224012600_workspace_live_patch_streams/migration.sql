-- Keep pending upgrade edits in their existing stream. A patch for a pinned,
-- previously adopted package has a separate head for the exact release.
ALTER TABLE "WorkspaceRevision" DROP CONSTRAINT "workspace_stream_sequence",
  ADD CONSTRAINT "workspace_stream_sequence" CHECK (
    ("stream" IS NULL AND "sequence" IS NULL AND "patchInstallId" IS NULL)
    OR ("stream" IS NOT NULL AND "sequence" IS NOT NULL AND "sequence" > 0 AND (
      "stream" = CASE WHEN "patchInstallId" IS NULL THEN 'agents:'
          ELSE 'patch:' || char_length("patchInstallId") || ':' || "patchInstallId" || ':' END
          || COALESCE('rep:' || "representativeId", 'owner')
      OR ("patchInstallId" IS NOT NULL AND COALESCE(length(content->>'releaseId'), 0) > 0
          AND "stream" = 'live:' || length(content->>'releaseId') || ':' || (content->>'releaseId')
            || ':patch:' || length("patchInstallId") || ':' || "patchInstallId" || ':'
            || COALESCE('rep:' || "representativeId", 'owner'))
    ))
  );
