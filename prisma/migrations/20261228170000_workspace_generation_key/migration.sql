-- The worker and recovery paths locate the original wakeup by this key.
CREATE TRIGGER workspace_generation_key_fixed BEFORE UPDATE OF "idempotencyKey" ON "OutboxEvent"
  FOR EACH ROW WHEN (OLD."eventType" = 'generation.workspace.requested'
    AND NEW."idempotencyKey" IS DISTINCT FROM OLD."idempotencyKey")
  EXECUTE FUNCTION protect_workspace_history();
