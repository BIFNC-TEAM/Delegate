-- Minimal historical records. Only run via c018-upgrade.pg16.sh on the two
-- disposable source databases, before either sees the candidate migrations.
BEGIN;
DO $$ BEGIN
  IF current_database() NOT IN ('c018_dev_source_test', 'c018_workbench_source_test') THEN
    RAISE EXCEPTION 'Expected an isolated C018 source database';
  END IF;
END $$;
SELECT current_database() = 'c018_dev_source_test' AS dev \gset

INSERT INTO "Owner" (id, "displayName", "updatedAt") VALUES ('c018-owner', 'Fixture owner', now());
INSERT INTO "OwnerIdentityLink" (id, "ownerId", provider, "providerSubject", issuer, "verifiedAt", "updatedAt")
  VALUES ('c018-link', 'c018-owner', 'LOGTO', 'c018-owner-subject', 'https://fixture.invalid', now(), now());
INSERT INTO "Representative" (id, "ownerId", slug, "displayName", "roleSummary", tone, languages,
    "freeScope", "paywalledIntents", "handoffPrompt", "allowedSkills", "actionGate", "publicMode", "updatedAt")
  VALUES ('c018-rep', 'c018-owner', 'legacy-c018', 'Legacy', 'Support', 'neutral', '["en"]',
    '[]', '[]', 'handoff', '[]', '{"booking":"ask"}', false, now());
INSERT INTO "KnowledgePack" (id, "representativeId", revision, "identitySummary", faq, materials, policies, "updatedAt", "serviceBoundaries")
  VALUES ('c018-pack', 'c018-rep', 4, 'Draft', '[]', '[]', '[]', now(), '{
    "version":1,"boundaries":[{"id":"appointment","request":"","action":"approve"},{"id":"discount","request":"","action":"approve"},
      {"id":"scope","request":"","action":"approve"},{"id":"dispute","request":"","action":"handoff"},{"id":"human","request":"","action":"handoff"}]
  }');
INSERT INTO "KnowledgeAsset" (id, "ownerId", status, kind, visibility, title, "extractedText", checksum,
    "sourceObjectBucket", "sourceObjectKey", "sourceObjectChecksum", "updatedAt")
  VALUES ('c018-asset', 'c018-owner', 'READY', 'TEXT', 'SELECTED_REPRESENTATIVES', 'Legacy document',
    'Fixture text', encode(sha256('Fixture text'::bytea), 'hex'), 'c018-fixture', 'unfetched', repeat('b', 64), now());
INSERT INTO "KnowledgeAssetRepresentative" (id, "assetId", "representativeId", "updatedAt")
  VALUES ('c018-binding', 'c018-asset', 'c018-rep', now());
\if :dev
  \set settings '{}'
\else
  UPDATE "KnowledgePack" SET "workbenchSettings" = "serviceBoundaries" ||
    '{"files":[{"id":"c018-asset","allowDownload":true}],"featuredFaqIds":[]}'::jsonb WHERE id = 'c018-pack';
  SELECT jsonb_build_object('knowledgeSettings', "workbenchSettings") AS settings
    FROM "KnowledgePack" WHERE id = 'c018-pack' \gset
\endif
INSERT INTO "RepresentativeVersion" (id, "representativeId", "versionNumber", snapshot)
  SELECT 'c018-version', 'c018-rep', 1,
    '{"knowledge":{"faq":[],"materials":[]},"publicMode":false}'::jsonb || :'settings'::jsonb ||
    jsonb_build_object('knowledgeAssets', jsonb_build_array(jsonb_build_object(
      'assetId', id, 'checksum', checksum, 'processingVersion', "processingVersion")))
  FROM "KnowledgeAsset" WHERE id = 'c018-asset';
UPDATE "Representative" SET "activeVersionId" = 'c018-version', "lifecycleState" = 'PUBLISHED' WHERE id = 'c018-rep';

INSERT INTO "AudienceIdentity" (id, "audienceKey", "updatedAt") VALUES ('c018-visitor', 'web:c018-visitor', now());
INSERT INTO "Contact" (id, "representativeId", "audienceIdentityId", "updatedAt")
  VALUES ('c018-contact', 'c018-rep', 'c018-visitor', now());
INSERT INTO "Conversation" (id, "representativeId", "audienceIdentityId", "contactId", channel, "sourceChannel", "freeRepliesUsed", "updatedAt")
  VALUES ('c018-chat', 'c018-rep', 'c018-visitor', 'c018-contact', 'PRIVATE_CHAT', 'web', 3, now());
\if :dev
  INSERT INTO "WorkspaceRevision" (id, "ownerId", "representativeId", content)
    VALUES ('c018-basis', 'c018-owner', 'c018-rep', '{"instructions":"Original instructions"}');
  INSERT INTO "WorkspaceSnapshot" (id, "ownerId", "representativeId", "versionId", "basisId", content)
    VALUES ('c018-snapshot', 'c018-owner', 'c018-rep', 'c018-version', 'c018-basis', '{"format":1,"patches":[]}');
  INSERT INTO "WorkspaceVersion" ("versionId", "ownerId", "representativeId", "publishedId", "currentId", "basisId")
    VALUES ('c018-version', 'c018-owner', 'c018-rep', 'c018-snapshot', 'c018-snapshot', 'c018-basis');
  INSERT INTO "ConversationEpisode" (id, "conversationId", "representativeVersionId", "workspaceSnapshotId", sequence, "updatedAt")
    VALUES ('c018-episode', 'c018-chat', 'c018-version', 'c018-snapshot', 1, now());
\else
  INSERT INTO "ConversationEpisode" (id, "conversationId", "representativeVersionId", sequence, "updatedAt")
    VALUES ('c018-episode', 'c018-chat', 'c018-version', 1, now());
\endif
UPDATE "Conversation" SET "activeEpisodeId" = 'c018-episode' WHERE id = 'c018-chat';
INSERT INTO "Message" (id, "conversationId", "episodeId", "senderType", "deliveryStatus", text, "updatedAt")
  VALUES ('c018-question', 'c018-chat', 'c018-episode', 'AUDIENCE', 'SENT', 'When can we meet?', now()),
         ('c018-answer', 'c018-chat', 'c018-episode', 'REPRESENTATIVE', 'SENT', 'Monday', now());
INSERT INTO "ApprovalRequest" (id, "representativeId", "conversationId", "contactId", reason, "requestedActionSummary", "riskSummary")
  VALUES ('c018-approval', 'c018-rep', 'c018-chat', 'c018-contact', 'booking', 'Schedule', 'Pending consent');
INSERT INTO "HandoffRequest" (id, "representativeId", "conversationId", "episodeId", "contactId", "audienceIdentityId",
    reason, summary, "recommendedOwnerAction", status, "updatedAt")
  VALUES ('c018-handoff', 'c018-rep', 'c018-chat', 'c018-episode', 'c018-contact', 'c018-visitor',
    'support', 'Handoff', 'Review', 'CLOSED', now());
\if :dev
\else
  UPDATE "HandoffRequest" SET "inboxCompleted" = true, "inboxCompletedAt" = now() WHERE id = 'c018-handoff';
  INSERT INTO "InboxTask" (id, "conversationId", kind, "sourceKey", "messageId", title, summary, "updatedAt")
    VALUES ('c018-task', 'c018-chat', 'approval', 'c018-task-key', 'c018-question', 'Booking', 'Confirm', now());
  INSERT INTO "InboxFeedback" (id, "messageId", kind, sequence, "requestKey", before, after, note, author)
    VALUES ('c018-feedback', 'c018-answer', 'suggestion', 1, 'c018-feedback-key', 'Monday', 'Tuesday', 'Verify date', 'c018-owner');
\endif

INSERT INTO "ServicePaymentOrder" (id, "payerAudienceIdentityId", "representativeId", provider, "providerAccountId",
    "productCode", "amountMinor", currency, "entitlementUnits", status, "priceSnapshot", "paidAt", "updatedAt")
  VALUES ('c018-order', 'c018-visitor', 'c018-rep', 'MOCK', 'c018-provider',
    'legacy-pass', 1900, 'CNY', 100, 'PAID', '{"amountMinor":1900}', now(), now());
INSERT INTO "ServiceEntitlementAccount" (id, "audienceIdentityId", "representativeId", "productCode",
    "grantedUnits", "remainingUnits", "updatedAt")
  VALUES ('c018-credits', 'c018-visitor', 'c018-rep', 'legacy-pass', 100, 100, now());
INSERT INTO "ServiceEntitlementLedgerEntry" (id, "entitlementAccountId", "paymentOrderId", kind, units, "balanceAfter", "idempotencyKey")
  VALUES ('c018-entry', 'c018-credits', 'c018-order', 'GRANT', 100, 100, 'c018-grant-once');
COMMIT;
