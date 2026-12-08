CREATE TABLE "KnowledgeSourceCleanup" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "bucket" TEXT NOT NULL,
    "objectKey" TEXT NOT NULL,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    CONSTRAINT "KnowledgeSourceCleanup_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "KnowledgeSourceCleanup_bucket_objectKey_key" ON "KnowledgeSourceCleanup"("bucket", "objectKey");
CREATE INDEX "KnowledgeSourceCleanup_availableAt_leaseExpiresAt_idx" ON "KnowledgeSourceCleanup"("availableAt", "leaseExpiresAt");
