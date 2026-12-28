-- Only mapped, non-legacy versions require new writers. Pre-migration
-- messages retain their original null pins and legacy queue route.
CREATE FUNCTION workspace_require_execution() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target_version text;
  pin_required boolean;
BEGIN
  IF TG_TABLE_NAME = 'FileTask' THEN
    target_version := NEW."versionId";
  ELSE
    target_version := NEW."representativeVersionId";
  END IF;
  IF TG_TABLE_NAME = 'GenerationRun' AND NEW."workspaceSnapshotId" IS NULL THEN
    IF EXISTS (SELECT 1 FROM "ConversationEpisode" WHERE id = NEW."episodeId" AND "workspaceSnapshotId" IS NOT NULL) THEN
      RAISE EXCEPTION 'workspace episode requires a pinned run' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF target_version IS NULL THEN RETURN NEW; END IF;
  SELECT (s.content->>'format') IS DISTINCT FROM 'legacy' INTO pin_required
    FROM "WorkspaceVersion" w JOIN "WorkspaceSnapshot" s ON s.id = w."currentId"
    WHERE w."versionId" = target_version FOR SHARE OF w;
  IF pin_required AND NEW."workspaceSnapshotId" IS NULL THEN
    RAISE EXCEPTION 'workspace execution reference required' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER workspace_episode_required BEFORE INSERT ON "ConversationEpisode"
  FOR EACH ROW EXECUTE FUNCTION workspace_require_execution();
CREATE TRIGGER workspace_run_required BEFORE INSERT ON "GenerationRun"
  FOR EACH ROW EXECUTE FUNCTION workspace_require_execution();
CREATE TRIGGER workspace_file_required BEFORE INSERT ON "FileTask"
  FOR EACH ROW EXECUTE FUNCTION workspace_require_execution();
CREATE TRIGGER workspace_run_input_fixed BEFORE UPDATE OF "inputMessageId", "episodeId" ON "GenerationRun"
  FOR EACH ROW WHEN (OLD."workspaceSnapshotId" IS NOT NULL AND
    (NEW."inputMessageId", NEW."episodeId") IS DISTINCT FROM (OLD."inputMessageId", OLD."episodeId"))
  EXECUTE FUNCTION protect_workspace_history();

-- Every wakeup carries a second, immutable record of the selected execution.
-- Older workers only query generation.requested.
CREATE FUNCTION workspace_check_generation_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  run record;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."eventType" = 'generation.workspace.requested' AND
    (NEW."aggregateType", NEW."aggregateId", NEW."eventType", NEW."conversationId", NEW.payload)
    IS DISTINCT FROM
    (OLD."aggregateType", OLD."aggregateId", OLD."eventType", OLD."conversationId", OLD.payload) THEN
    RAISE EXCEPTION 'workspace queue identity is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW."eventType" NOT IN ('generation.requested', 'generation.workspace.requested') THEN RETURN NEW; END IF;
  SELECT id, "workspaceSnapshotId", "conversationId", "inputMessageId" INTO run FROM "GenerationRun" WHERE id = NEW."aggregateId";
  IF run."workspaceSnapshotId" IS NULL AND NEW."eventType" = 'generation.requested' THEN RETURN NEW; END IF;
  IF run."workspaceSnapshotId" IS NULL OR NEW."eventType" <> 'generation.workspace.requested'
    OR NEW."aggregateType" <> 'generation_run' OR NEW."conversationId" IS DISTINCT FROM run."conversationId"
    OR (NEW.payload->>'runId', NEW.payload->>'conversationId', NEW.payload->>'messageId', NEW.payload->>'workspaceSnapshotId')
    IS DISTINCT FROM (run.id, run."conversationId", run."inputMessageId", run."workspaceSnapshotId") THEN
    RAISE EXCEPTION 'workspace queue identity mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER workspace_generation_event BEFORE INSERT OR UPDATE OF
  "aggregateType", "aggregateId", "eventType", "conversationId", payload ON "OutboxEvent"
  FOR EACH ROW EXECUTE FUNCTION workspace_check_generation_event();
