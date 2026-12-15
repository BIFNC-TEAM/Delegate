-- Drafts have no time-based expiry. Retain legacy timestamps only for compatibility; they do not authorize or block submission.
ALTER TABLE "ServiceRequestPreparation" ALTER COLUMN "expiresAt" DROP NOT NULL;
