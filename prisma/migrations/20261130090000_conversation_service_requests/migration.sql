ALTER TABLE "ServiceRequest" DROP CONSTRAINT "ServiceRequest_status_check";
ALTER TABLE "ServiceRequest" ADD CONSTRAINT "ServiceRequest_status_check"
  CHECK (status IN ('pending','accepted','rejected','completed','disabled'));

CREATE TABLE "ServiceRequestPreparation" (
  id TEXT PRIMARY KEY, "ownerId" TEXT NOT NULL, "representativeId" TEXT NOT NULL,
  "conversationId" TEXT NOT NULL, "contactId" TEXT NOT NULL, "audienceIdentityId" TEXT,
  "representativeVersionId" TEXT NOT NULL, "actorRole" TEXT NOT NULL,
  mode TEXT NOT NULL, "parentId" TEXT, "sourceMessageId" TEXT,
  status TEXT NOT NULL DEFAULT 'draft', revision INTEGER NOT NULL DEFAULT 1,
  "confirmedRevision" INTEGER, "confirmationMessageId" TEXT UNIQUE,
  payload JSONB NOT NULL, reply JSONB, result JSONB,
  "idempotencyKey" TEXT NOT NULL, "payloadHash" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ServiceRequestPreparation_status_check" CHECK (status IN ('clarifying','draft','published','canceled')),
  CONSTRAINT "ServiceRequestPreparation_role_check" CHECK ("actorRole" IN ('visitor','owner')),
  CONSTRAINT "ServiceRequestPreparation_mode_check" CHECK (mode IN ('initial','follow_up','answer')),
  CONSTRAINT "ServiceRequestPreparation_revision_check" CHECK (revision > 0 AND ("confirmedRevision" IS NULL OR "confirmedRevision" = revision)),
  CONSTRAINT "ServiceRequestPreparation_conversation_fk" FOREIGN KEY ("conversationId") REFERENCES "Conversation"(id) ON DELETE RESTRICT,
  CONSTRAINT "ServiceRequestPreparation_parent_fk" FOREIGN KEY ("parentId") REFERENCES "ServiceRequest"(id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX "ServiceRequestPreparation_conversationId_actorRole_idempotencyKey_key"
  ON "ServiceRequestPreparation"("conversationId", "actorRole", "idempotencyKey");
CREATE INDEX "ServiceRequestPreparation_representativeId_conversationId_createdAt_idx"
  ON "ServiceRequestPreparation"("representativeId", "conversationId", "createdAt");
