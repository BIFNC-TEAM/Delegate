-- CreateTable
CREATE TABLE "KnowledgeIndexScope" (
    "id" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "checksum" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "bindingKey" TEXT NOT NULL,
    "targetUri" TEXT NOT NULL,
    "contentHash" TEXT NOT NULL,
    "dispatchId" TEXT NOT NULL,
    "providerTaskId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "failure" TEXT,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeIndexScope_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KnowledgeMemoryAttempt" (
    "id" TEXT NOT NULL,
    "indexScopeId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "dispatchId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "detailedLogs" BOOLEAN NOT NULL,
    "providerTaskId" TEXT,
    "archiveUri" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "failure" TEXT,
    "retrySafe" BOOLEAN NOT NULL DEFAULT false,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseToken" TEXT,
    "leaseExpiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KnowledgeMemoryAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeIndexScope_dispatchId_key" ON "KnowledgeIndexScope"("dispatchId");

-- CreateIndex
CREATE INDEX "KnowledgeIndexScope_status_availableAt_leaseExpiresAt_idx" ON "KnowledgeIndexScope"("status", "availableAt", "leaseExpiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeIndexScope_assetId_version_scopeKey_bindingKey_key" ON "KnowledgeIndexScope"("assetId", "version", "scopeKey", "bindingKey");

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeMemoryAttempt_dispatchId_key" ON "KnowledgeMemoryAttempt"("dispatchId");

-- CreateIndex
CREATE INDEX "KnowledgeMemoryAttempt_status_availableAt_leaseExpiresAt_idx" ON "KnowledgeMemoryAttempt"("status", "availableAt", "leaseExpiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "KnowledgeMemoryAttempt_indexScopeId_attempt_key" ON "KnowledgeMemoryAttempt"("indexScopeId", "attempt");

-- AddForeignKey
ALTER TABLE "KnowledgeIndexScope" ADD CONSTRAINT "KnowledgeIndexScope_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "KnowledgeAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KnowledgeMemoryAttempt" ADD CONSTRAINT "KnowledgeMemoryAttempt_indexScopeId_fkey" FOREIGN KEY ("indexScopeId") REFERENCES "KnowledgeIndexScope"("id") ON DELETE CASCADE ON UPDATE CASCADE;
