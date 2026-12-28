-- Existing representatives keep their live settings. NULL means no access draft yet.
ALTER TABLE "Representative"
  ADD COLUMN "workspaceAccessDraft" JSONB,
  ADD COLUMN "workspaceAuthoritySequence" INTEGER NOT NULL DEFAULT 0;
