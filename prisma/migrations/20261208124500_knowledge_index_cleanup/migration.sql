CREATE TABLE "KnowledgeIndexCleanup" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "targetUri" TEXT NOT NULL,
    "dispatchId" TEXT,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    CONSTRAINT "KnowledgeIndexCleanup_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "KnowledgeIndexCleanup_ownerId_targetUri_key" ON "KnowledgeIndexCleanup"("ownerId", "targetUri");
CREATE INDEX "KnowledgeIndexCleanup_availableAt_leaseExpiresAt_idx" ON "KnowledgeIndexCleanup"("availableAt", "leaseExpiresAt");
