-- Keep old claimants away from tasks whose execution context they cannot verify.
CREATE FUNCTION check_workspace_file_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  task record;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."eventType" = 'file.workspace.handoff' AND
    (NEW."aggregateType", NEW."aggregateId", NEW."eventType", NEW."conversationId", NEW.payload, NEW."idempotencyKey")
    IS DISTINCT FROM
    (OLD."aggregateType", OLD."aggregateId", OLD."eventType", OLD."conversationId", OLD.payload, OLD."idempotencyKey") THEN
    RAISE EXCEPTION 'immutable file handoff' USING ERRCODE = '23514';
  END IF;
  IF NEW."eventType" NOT IN ('file.handoff','file.workspace.handoff') THEN RETURN NEW; END IF;
  SELECT id, "workspaceSnapshotId", "versionId", "publicationSequence", "conversationId"
    INTO task FROM "FileTask" WHERE id = NEW."aggregateId";
  IF task."workspaceSnapshotId" IS NULL AND NEW."eventType" = 'file.handoff' THEN RETURN NEW; END IF;
  IF task."workspaceSnapshotId" IS NULL OR NEW."eventType" <> 'file.workspace.handoff'
    OR NEW."conversationId" IS DISTINCT FROM task."conversationId" OR NEW."aggregateType" <> 'file_task'
    OR NEW."idempotencyKey" IS DISTINCT FROM ('file:handoff:' || task.id)
    OR NEW.payload IS DISTINCT FROM jsonb_build_object('versionId',task."versionId",
      'workspaceSnapshotId',task."workspaceSnapshotId",'publicationSequence',task."publicationSequence") THEN
    RAISE EXCEPTION 'invalid file handoff identity' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER workspace_file_event BEFORE INSERT OR UPDATE OF
  "aggregateType", "aggregateId", "eventType", "conversationId", payload, "idempotencyKey" ON "OutboxEvent"
  FOR EACH ROW EXECUTE FUNCTION check_workspace_file_event();

-- A restart creates a different task. Never retarget a previous task or
-- silently upgrade a pre-migration task to the currently active snapshot.
CREATE TRIGGER workspace_file_origin BEFORE UPDATE ON "FileTask"
  FOR EACH ROW WHEN (
    NEW."workspaceSnapshotId" IS DISTINCT FROM OLD."workspaceSnapshotId" OR
    (OLD."workspaceSnapshotId" IS NOT NULL AND
      (NEW."ownerId",NEW."conversationId",NEW."episodeId",NEW."publicationSequence",NEW."sourceId",
        NEW."identityId",NEW."accountId",NEW."linkId",NEW."restartedFrom")
      IS DISTINCT FROM
      (OLD."ownerId",OLD."conversationId",OLD."episodeId",OLD."publicationSequence",OLD."sourceId",
        OLD."identityId",OLD."accountId",OLD."linkId",OLD."restartedFrom")))
  EXECUTE FUNCTION protect_workspace_history();

CREATE OR REPLACE FUNCTION pause_conversation_files() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  WITH paused AS (
    UPDATE "FileTask" SET "pausedFrom" = status, status = 'paused', "updatedAt" = clock_timestamp()
      WHERE "conversationId" = NEW.id AND status IN ('waiting_user','queued','processing','credit_required','uploaded')
      RETURNING id
  )
  UPDATE "OutboxEvent" SET status = 'PROCESSED', "processedAt" = clock_timestamp(), "updatedAt" = clock_timestamp()
    WHERE "eventType" IN ('file.handoff','file.workspace.handoff') AND "aggregateId" IN (SELECT id FROM paused);
  RETURN NEW;
END $$;
