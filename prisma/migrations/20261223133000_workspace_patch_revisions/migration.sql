-- AlterTable
ALTER TABLE "WorkspaceRevision" ADD COLUMN     "patchInstallId" TEXT;

-- CreateIndex
CREATE INDEX "WorkspaceRevision_patchInstallId_ownerId_idx" ON "WorkspaceRevision"("patchInstallId", "ownerId");

-- AddForeignKey
ALTER TABLE "WorkspaceRevision" ADD CONSTRAINT "WorkspaceRevision_patchInstallId_ownerId_fkey" FOREIGN KEY ("patchInstallId", "ownerId") REFERENCES "WorkspaceSkillInstall"("id", "ownerId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- A patch stream belongs to one installation, one Owner and (optionally) one representative.
ALTER TABLE "WorkspaceRevision" DROP CONSTRAINT "workspace_stream_sequence",
  ADD CONSTRAINT "workspace_stream_sequence" CHECK (
    ("stream" IS NULL AND "sequence" IS NULL AND "patchInstallId" IS NULL)
    OR ("stream" IS NOT NULL AND "sequence" IS NOT NULL AND "sequence" > 0
        AND "stream" = CASE WHEN "patchInstallId" IS NULL THEN 'agents:'
          ELSE 'patch:' || char_length("patchInstallId") || ':' || "patchInstallId" || ':' END
          || COALESCE('rep:' || "representativeId", 'owner'))
  );
