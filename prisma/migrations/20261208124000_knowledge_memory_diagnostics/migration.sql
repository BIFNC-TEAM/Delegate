ALTER TABLE "Owner" ADD COLUMN "knowledgeMemoryDiagnostics" BOOLEAN;
ALTER TABLE "KnowledgeMemoryAttempt" ADD COLUMN "diagnostic" JSONB;
