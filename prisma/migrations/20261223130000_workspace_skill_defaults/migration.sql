-- AlterTable
ALTER TABLE "WorkspaceSkillInstall" ADD COLUMN     "defaultForNewRepresentatives" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "defaultRevision" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "RepresentativeSkillInitialization" (
    "representativeId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "content" JSONB NOT NULL,

    CONSTRAINT "RepresentativeSkillInitialization_pkey" PRIMARY KEY ("representativeId")
);

-- CreateTable
CREATE TABLE "WorkspaceSkillPatchChoice" (
    "representativeId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "installId" TEXT NOT NULL,
    "useOwner" BOOLEAN NOT NULL DEFAULT true,
    "useLocal" BOOLEAN,
    "revision" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "WorkspaceSkillPatchChoice_pkey" PRIMARY KEY ("representativeId","installId")
);

-- CreateIndex
CREATE UNIQUE INDEX "RepresentativeSkillInitialization_representativeId_ownerId_key" ON "RepresentativeSkillInitialization"("representativeId", "ownerId");

-- CreateIndex
CREATE INDEX "WorkspaceSkillPatchChoice_installId_ownerId_idx" ON "WorkspaceSkillPatchChoice"("installId", "ownerId");

-- CreateIndex
CREATE INDEX "WorkspaceSkillInstall_ownerId_defaultForNewRepresentatives_idx" ON "WorkspaceSkillInstall"("ownerId", "defaultForNewRepresentatives");

-- CreateIndex
CREATE UNIQUE INDEX "WorkspaceSkillInstall_id_ownerId_key" ON "WorkspaceSkillInstall"("id", "ownerId");

-- AddForeignKey
ALTER TABLE "RepresentativeSkillInitialization" ADD CONSTRAINT "RepresentativeSkillInitialization_representativeId_ownerId_fkey" FOREIGN KEY ("representativeId", "ownerId") REFERENCES "Representative"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkspaceSkillPatchChoice" ADD CONSTRAINT "WorkspaceSkillPatchChoice_representativeId_ownerId_fkey" FOREIGN KEY ("representativeId", "ownerId") REFERENCES "Representative"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkspaceSkillPatchChoice" ADD CONSTRAINT "WorkspaceSkillPatchChoice_installId_ownerId_fkey" FOREIGN KEY ("installId", "ownerId") REFERENCES "WorkspaceSkillInstall"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WorkspaceSkillInstall" ADD CONSTRAINT "WorkspaceSkillInstall_defaultRevision_valid" CHECK ("defaultRevision" >= 0);
ALTER TABLE "WorkspaceSkillPatchChoice" ADD CONSTRAINT "WorkspaceSkillPatchChoice_revision_valid" CHECK ("revision" >= 0);
