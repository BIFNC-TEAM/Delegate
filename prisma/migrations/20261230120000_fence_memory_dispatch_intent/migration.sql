BEGIN;
-- A pending row predating the intent fence may have crossed the provider boundary
-- without a durable marker. It must be verified by GET only after deployment.
UPDATE "KnowledgeMemoryAttempt"
SET "status" = 'needs_verification',
    "leaseToken" = NULL,
    "leaseExpiresAt" = NULL,
    "availableAt" = now()
WHERE "status" = 'pending' AND "providerTaskId" IS NULL;
COMMIT;
