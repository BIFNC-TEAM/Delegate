ALTER TYPE "EventType" ADD VALUE 'SKILL_CONTENT_COMPLETED';

ALTER TABLE "WorkspaceSkillRelease"
  ADD COLUMN "contentDigest" TEXT,
  ADD COLUMN "textResources" JSONB,
  ADD COLUMN "contentIndex" JSONB,
  ADD CONSTRAINT "WorkspaceSkillRelease_text_content_check" CHECK (
    ("contentDigest" IS NULL AND "textResources" IS NULL AND "contentIndex" IS NULL)
    OR (
      "contentDigest" IS NOT NULL
      AND "instructions" IS NOT NULL
      AND "instructionsSha256" IS NOT NULL
      AND "textResources" IS NOT NULL
      AND "contentIndex" IS NOT NULL
      AND jsonb_typeof("textResources") = 'array'
      AND jsonb_typeof("contentIndex") = 'object'
    )
  );

CREATE TABLE "RepresentativeSkillTrial" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "representativeId" TEXT NOT NULL,
    "releaseId" TEXT NOT NULL,
    "contentDigest" TEXT NOT NULL,
    "configurationFingerprint" TEXT NOT NULL,
    "evidenceDigest" TEXT NOT NULL,
    "confirmedAt" TIMESTAMP(3),
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RepresentativeSkillTrial_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "RepresentativeSkillTrial_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "Owner"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "RepresentativeSkillTrial_representativeId_fkey" FOREIGN KEY ("representativeId") REFERENCES "Representative"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "RepresentativeSkillTrial_releaseId_fkey" FOREIGN KEY ("releaseId") REFERENCES "WorkspaceSkillRelease"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "RepresentativeSkillTrial_ownerId_representativeId_createdAt_idx"
ON "RepresentativeSkillTrial"("ownerId", "representativeId", "createdAt");
CREATE INDEX "RepresentativeSkillTrial_releaseId_idx" ON "RepresentativeSkillTrial"("releaseId");

CREATE TABLE "RepresentativeSkillDiagnostic" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "representativeId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "evidence" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RepresentativeSkillDiagnostic_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "RepresentativeSkillDiagnostic_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "Owner"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "RepresentativeSkillDiagnostic_representativeId_fkey" FOREIGN KEY ("representativeId") REFERENCES "Representative"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "RepresentativeSkillDiagnostic_ownerId_representativeId_crea_idx"
ON "RepresentativeSkillDiagnostic"("ownerId", "representativeId", "createdAt");
CREATE INDEX "RepresentativeSkillDiagnostic_runId_idx" ON "RepresentativeSkillDiagnostic"("runId");
