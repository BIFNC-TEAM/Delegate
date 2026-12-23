-- AlterTable
ALTER TABLE "Representative" ADD COLUMN     "workspaceSequence" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "ConversationEpisode" ADD COLUMN     "workspaceSnapshotId" TEXT;

-- AlterTable
ALTER TABLE "GenerationRun" ADD COLUMN     "workspaceSnapshotId" TEXT;

-- CreateTable
CREATE TABLE "WorkspaceRevision" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "representativeId" TEXT,
    "content" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkspaceRevision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkspaceSnapshot" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "representativeId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "basisId" TEXT NOT NULL,
    "content" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkspaceSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WorkspaceVersion" (
    "versionId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "representativeId" TEXT NOT NULL,
    "publishedId" TEXT NOT NULL,
    "currentId" TEXT NOT NULL,
    "basisId" TEXT NOT NULL,
    "confirmation" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "WorkspaceVersion_pkey" PRIMARY KEY ("versionId")
);

-- CreateIndex
CREATE INDEX "WorkspaceRevision_ownerId_representativeId_createdAt_idx" ON "WorkspaceRevision"("ownerId", "representativeId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_revision_scope" ON "WorkspaceRevision"("id", "representativeId", "ownerId");

-- CreateIndex
CREATE INDEX "WorkspaceSnapshot_versionId_createdAt_idx" ON "WorkspaceSnapshot"("versionId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "WorkspaceSnapshot_id_versionId_key" ON "WorkspaceSnapshot"("id", "versionId");

-- CreateIndex
CREATE UNIQUE INDEX "workspace_snapshot_version_rep" ON "WorkspaceSnapshot"("id", "versionId", "representativeId");

-- CreateIndex
CREATE INDEX "WorkspaceVersion_ownerId_representativeId_idx" ON "WorkspaceVersion"("ownerId", "representativeId");

-- CreateIndex
CREATE UNIQUE INDEX "WorkspaceVersion_versionId_representativeId_key" ON "WorkspaceVersion"("versionId", "representativeId");

-- CreateIndex
CREATE UNIQUE INDEX "Representative_workspace_owner_key" ON "Representative"("id", "ownerId");

-- CreateIndex
CREATE INDEX "ConversationEpisode_workspaceSnapshotId_idx" ON "ConversationEpisode"("workspaceSnapshotId");

-- CreateIndex
CREATE INDEX "GenerationRun_workspaceSnapshotId_idx" ON "GenerationRun"("workspaceSnapshotId");

-- CreateIndex
CREATE INDEX "FileTask_workspaceSnapshotId_idx" ON "FileTask"("workspaceSnapshotId");

-- AddForeignKey
ALTER TABLE "ConversationEpisode" ADD CONSTRAINT "ConversationEpisode_workspaceSnapshotId_representativeVers_fkey" FOREIGN KEY ("workspaceSnapshotId", "representativeVersionId") REFERENCES "WorkspaceSnapshot"("id", "versionId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "GenerationRun" ADD CONSTRAINT "GenerationRun_workspaceSnapshotId_representativeVersionId_fkey" FOREIGN KEY ("workspaceSnapshotId", "representativeVersionId") REFERENCES "WorkspaceSnapshot"("id", "versionId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "FileTask" ADD CONSTRAINT "FileTask_workspaceSnapshotId_versionId_representativeId_fkey" FOREIGN KEY ("workspaceSnapshotId", "versionId", "representativeId") REFERENCES "WorkspaceSnapshot"("id", "versionId", "representativeId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "WorkspaceRevision" ADD CONSTRAINT "WorkspaceRevision_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "Owner"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "WorkspaceRevision" ADD CONSTRAINT "WorkspaceRevision_representativeId_ownerId_fkey" FOREIGN KEY ("representativeId", "ownerId") REFERENCES "Representative"("id", "ownerId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "WorkspaceSnapshot" ADD CONSTRAINT "WorkspaceSnapshot_basisId_representativeId_ownerId_fkey" FOREIGN KEY ("basisId", "representativeId", "ownerId") REFERENCES "WorkspaceRevision"("id", "representativeId", "ownerId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "WorkspaceSnapshot" ADD CONSTRAINT "WorkspaceSnapshot_versionId_representativeId_fkey" FOREIGN KEY ("versionId", "representativeId") REFERENCES "RepresentativeVersion"("id", "representativeId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "WorkspaceVersion" ADD CONSTRAINT "WorkspaceVersion_versionId_representativeId_fkey" FOREIGN KEY ("versionId", "representativeId") REFERENCES "RepresentativeVersion"("id", "representativeId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "WorkspaceVersion" ADD CONSTRAINT "WorkspaceVersion_basisId_representativeId_ownerId_fkey" FOREIGN KEY ("basisId", "representativeId", "ownerId") REFERENCES "WorkspaceRevision"("id", "representativeId", "ownerId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "WorkspaceVersion" ADD CONSTRAINT "WorkspaceVersion_publishedId_versionId_representativeId_fkey" FOREIGN KEY ("publishedId", "versionId", "representativeId") REFERENCES "WorkspaceSnapshot"("id", "versionId", "representativeId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "WorkspaceVersion" ADD CONSTRAINT "WorkspaceVersion_currentId_versionId_representativeId_fkey" FOREIGN KEY ("currentId", "versionId", "representativeId") REFERENCES "WorkspaceSnapshot"("id", "versionId", "representativeId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- These rows are immutable. An activation only moves the per-version pointers.
CREATE FUNCTION protect_workspace_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'workspace history is immutable' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER workspace_revision_immutable BEFORE UPDATE OR DELETE ON "WorkspaceRevision"
  FOR EACH ROW EXECUTE FUNCTION protect_workspace_history();
CREATE TRIGGER workspace_snapshot_immutable BEFORE UPDATE OR DELETE ON "WorkspaceSnapshot"
  FOR EACH ROW EXECUTE FUNCTION protect_workspace_history();
CREATE TRIGGER workspace_publication_immutable
  BEFORE DELETE OR UPDATE OF "versionId", "representativeId", "ownerId", "publishedId" ON "WorkspaceVersion"
  FOR EACH ROW EXECUTE FUNCTION protect_workspace_history();

-- The conversation supplies the representative. A nullable composite FK alone would
-- accept a non-null pin paired with a null version and could mix two tenants.
CREATE FUNCTION check_workspace_execution() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."workspaceSnapshotId" IS NOT NULL AND
    (NEW."workspaceSnapshotId", NEW."conversationId", NEW."representativeVersionId")
      IS DISTINCT FROM (OLD."workspaceSnapshotId", OLD."conversationId", OLD."representativeVersionId") THEN
    RAISE EXCEPTION 'workspace execution pin is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW."workspaceSnapshotId" IS NULL THEN RETURN NEW; END IF;
  IF NOT EXISTS (
    SELECT FROM "WorkspaceSnapshot" s JOIN "Conversation" c ON c."representativeId" = s."representativeId"
    WHERE c.id = NEW."conversationId" AND s.id = NEW."workspaceSnapshotId"
      AND s."versionId" = NEW."representativeVersionId"
  ) THEN RAISE EXCEPTION 'invalid workspace execution scope' USING ERRCODE = '23503'; END IF;
  IF TG_TABLE_NAME = 'GenerationRun' THEN
    IF NEW."episodeId" IS NOT NULL AND NOT EXISTS (
      SELECT FROM "ConversationEpisode" e WHERE e.id = NEW."episodeId"
        AND e."conversationId" = NEW."conversationId" AND e."representativeVersionId" = NEW."representativeVersionId"
    ) THEN RAISE EXCEPTION 'invalid workspace episode scope' USING ERRCODE = '23503'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER workspace_episode_guard
  BEFORE INSERT OR UPDATE OF "workspaceSnapshotId", "conversationId", "representativeVersionId" ON "ConversationEpisode"
  FOR EACH ROW EXECUTE FUNCTION check_workspace_execution();
CREATE TRIGGER workspace_run_guard
  BEFORE INSERT OR UPDATE OF "workspaceSnapshotId", "conversationId", "representativeVersionId", "episodeId" ON "GenerationRun"
  FOR EACH ROW EXECUTE FUNCTION check_workspace_execution();
CREATE TRIGGER workspace_file_guard
  BEFORE UPDATE OF "workspaceSnapshotId", "versionId", "representativeId" ON "FileTask"
  FOR EACH ROW WHEN (OLD."workspaceSnapshotId" IS NOT NULL AND
    (NEW."workspaceSnapshotId", NEW."versionId", NEW."representativeId")
      IS DISTINCT FROM (OLD."workspaceSnapshotId", OLD."versionId", OLD."representativeId"))
  EXECUTE FUNCTION protect_workspace_history();

CREATE FUNCTION check_workspace_file() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM "WorkspaceSnapshot" s JOIN "Conversation" c ON c."representativeId" = s."representativeId"
    WHERE s.id = NEW."workspaceSnapshotId" AND s."ownerId" = NEW."ownerId"
      AND c.id = NEW."conversationId" AND s."representativeId" = NEW."representativeId"
      AND s."versionId" = NEW."versionId"
  ) THEN RAISE EXCEPTION 'invalid file workspace scope' USING ERRCODE = '23503'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER workspace_file_scope BEFORE INSERT OR UPDATE OF "workspaceSnapshotId", "conversationId", "ownerId" ON "FileTask"
  FOR EACH ROW WHEN (NEW."workspaceSnapshotId" IS NOT NULL) EXECUTE FUNCTION check_workspace_file();

-- Do not change unconverted versions or the c013 publication counter.
CREATE FUNCTION guard_workspace_version_content() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM "WorkspaceVersion" WHERE "versionId" = OLD.id) THEN
    RAISE EXCEPTION 'published version content is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER workspace_version_content BEFORE UPDATE OF snapshot ON "RepresentativeVersion"
  FOR EACH ROW WHEN (OLD.snapshot IS DISTINCT FROM NEW.snapshot)
  EXECUTE FUNCTION guard_workspace_version_content();
