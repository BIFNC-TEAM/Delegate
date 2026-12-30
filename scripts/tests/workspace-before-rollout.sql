-- Only the disposable migration harness may create these synthetic roles.
DO $$ BEGIN
  IF current_database() <> 'workspace_test' OR to_regclass('"WorkspaceVersion"') IS NOT NULL THEN
    RAISE EXCEPTION 'Expected disposable pre-workspace schema';
  END IF;
END $$;
CREATE ROLE workspace_old_service LOGIN;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO workspace_old_service;
GRANT USAGE ON SEQUENCE "Message_memory_ingress_ordinal_seq" TO workspace_old_service;
SET ROLE workspace_old_service;
INSERT INTO "Owner" (id,"displayName","updatedAt") VALUES ('legacy-owner','Shop',now());
INSERT INTO "Representative" (id,"ownerId",slug,"displayName","roleSummary",tone,languages,
  "freeScope","paywalledIntents","handoffPrompt","allowedSkills","actionGate","lifecycleState","updatedAt")
VALUES ('legacy-rep','legacy-owner','legacy-shop','Personal draft','Support','Plain','["en"]',
  '[]','[]','Wait','[]','{}','PUBLISHED',now());
INSERT INTO "RepresentativeVersion" (id,"representativeId","versionNumber",snapshot)
SELECT 'legacy-v'||n,'legacy-rep',n,'{"identity":{"displayName":"Shop"},"publicMode":true,"skills":[]}'::jsonb
FROM generate_series(1,3) AS n;
UPDATE "Representative" SET "activeVersionId"='legacy-v3' WHERE id='legacy-rep';
INSERT INTO "RepresentativeChannelBinding" (id,"representativeId",kind,status,"desiredState","healthStatus","updatedAt")
VALUES ('web-binding','legacy-rep','WEB','CONNECTED','ACTIVE','HEALTHY',now());
INSERT INTO "Contact" (id,"representativeId","sourceChannel","updatedAt") VALUES ('visitor','legacy-rep','web',now());
INSERT INTO "Conversation" (id,"representativeId","contactId",channel,state,"sourceChannel","updatedAt")
VALUES ('thread','legacy-rep','visitor','PRIVATE_CHAT','AI_QUEUED','web',now());
INSERT INTO "ConversationChannelBinding" (id,"conversationId","representativeBindingId",kind,"externalConversationId","updatedAt")
VALUES ('old-channel','thread','web-binding','WEB','web-thread',now());
INSERT INTO "ConversationEpisode" (id,"conversationId","representativeVersionId",sequence,"updatedAt")
VALUES ('episode','thread','legacy-v3',1,now());
INSERT INTO "Message" (id,"conversationId","episodeId","senderType",text,"updatedAt")
VALUES ('question','thread','episode','AUDIENCE','Refund?',now());
INSERT INTO "GenerationRun" (id,"conversationId","episodeId","representativeVersionId","inputMessageId","idempotencyKey","updatedAt")
VALUES ('before','thread','episode','legacy-v3','question','old-run',now());
INSERT INTO "OutboxEvent" (id,"conversationId","aggregateType","aggregateId","eventType",payload,"idempotencyKey","updatedAt")
VALUES ('queued','thread','generation_run','before','generation.requested',
  '{"conversationId":"thread","runId":"before","messageId":"question"}','old-event',now());
RESET ROLE;
