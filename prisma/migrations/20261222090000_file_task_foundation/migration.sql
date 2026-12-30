-- AlterTable
ALTER TABLE "Representative" ADD COLUMN     "publicationSequence" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "FileTaskSource" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "representativeId" TEXT NOT NULL,
    "episodeId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "objectKey" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "checksum" TEXT NOT NULL,
    "columns" JSONB NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FileTaskSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FileTask" (
    "id" TEXT NOT NULL,
    "identityId" TEXT NOT NULL,
    "accountId" TEXT,
    "linkId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "representativeId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "episodeId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "publicationSequence" INTEGER NOT NULL,
    "workspaceSnapshotId" TEXT,
    "sourceId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "originalText" TEXT NOT NULL,
    "operation" TEXT,
    "status" TEXT NOT NULL,
    "step" TEXT NOT NULL,
    "confirmed" JSONB NOT NULL,
    "questionVersion" INTEGER NOT NULL DEFAULT 0,
    "firstWaitAt" TIMESTAMP(3),
    "waitUntil" TIMESTAMP(3),
    "stepDeadline" TIMESTAMP(3),
    "pausedFrom" TEXT,
    "cancelledAt" TIMESTAMP(3),
    "restartedFrom" TEXT,
    "executionId" TEXT,
    "resultId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FileTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FileTaskQuestion" (
    "taskId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "fields" JSONB NOT NULL,
    "answer" JSONB,
    "answeredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FileTaskQuestion_pkey" PRIMARY KEY ("taskId","version")
);

-- CreateIndex
CREATE UNIQUE INDEX "FileTaskSource_objectKey_key" ON "FileTaskSource"("objectKey");

-- CreateIndex
CREATE INDEX "FileTaskSource_expiresAt_idx" ON "FileTaskSource"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "FileTaskSource_id_conversationId_identityId_representativeI_key" ON "FileTaskSource"("id", "conversationId", "identityId", "representativeId");

-- CreateIndex
CREATE UNIQUE INDEX "FileTask_executionId_key" ON "FileTask"("executionId");

-- CreateIndex
CREATE INDEX "FileTask_identityId_representativeId_createdAt_idx" ON "FileTask"("identityId", "representativeId", "createdAt");

-- CreateIndex
CREATE INDEX "FileTask_conversationId_status_idx" ON "FileTask"("conversationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "FileTask_identityId_representativeId_requestId_key" ON "FileTask"("identityId", "representativeId", "requestId");

-- CreateIndex
CREATE UNIQUE INDEX "FileTask_restartedFrom_publicationSequence_key" ON "FileTask"("restartedFrom", "publicationSequence");

-- AddForeignKey
ALTER TABLE "FileTask" ADD CONSTRAINT "FileTask_sourceId_conversationId_identityId_representative_fkey" FOREIGN KEY ("sourceId", "conversationId", "identityId", "representativeId") REFERENCES "FileTaskSource"("id", "conversationId", "identityId", "representativeId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FileTaskQuestion" ADD CONSTRAINT "FileTaskQuestion_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "FileTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "FileTask" ADD CONSTRAINT file_task_status CHECK (
  status IN ('uploaded','waiting_user','queued','processing','unavailable','expired','cancelled','paused','credit_required','blocked','restarted')
  AND (status <> 'waiting_user' OR ("questionVersion" > 0 AND "waitUntil" IS NOT NULL))
  AND (("firstWaitAt" IS NULL) = ("waitUntil" IS NULL))
  AND (status <> 'paused' OR "pausedFrom" IS NOT NULL)
);
ALTER TABLE "FileTaskQuestion" ADD CONSTRAINT file_answer_once CHECK (
  version > 0 AND ((answer IS NULL) = ("answeredAt" IS NULL))
);

-- Serialize publication with file answers, including A -> B -> A.
CREATE FUNCTION file_publication_sequence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."publicationSequence" := OLD."publicationSequence" + (NEW."activeVersionId" IS DISTINCT FROM OLD."activeVersionId")::int;
  RETURN NEW;
END $$;
CREATE TRIGGER file_publication_sequence BEFORE UPDATE OF "activeVersionId", "publicationSequence"
  ON "Representative" FOR EACH ROW EXECUTE FUNCTION file_publication_sequence();

-- A complete human takeover can occur between two polls. Fence its claim
-- in the same transaction, even for callers outside the conversation worker.
CREATE FUNCTION pause_conversation_files() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  WITH paused AS (
    UPDATE "FileTask" SET "pausedFrom" = status, status = 'paused', "updatedAt" = clock_timestamp()
      WHERE "conversationId" = NEW.id AND status IN ('waiting_user','queued','processing','credit_required','uploaded')
      RETURNING id
  )
  UPDATE "OutboxEvent" SET status = 'PROCESSED', "processedAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
    WHERE "eventType" = 'file.handoff' AND "aggregateId" IN (SELECT id FROM paused);
  RETURN NEW;
END $$;
CREATE TRIGGER pause_conversation_files AFTER UPDATE OF state ON "Conversation"
  FOR EACH ROW WHEN (NEW.state IN ('HUMAN_ACTIVE','NEEDS_HUMAN') AND NEW.state IS DISTINCT FROM OLD.state)
  EXECUTE FUNCTION pause_conversation_files();
