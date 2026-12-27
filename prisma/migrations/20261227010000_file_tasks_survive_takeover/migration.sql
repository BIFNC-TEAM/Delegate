-- Taking over the conversation must not consume pending handoffs or revoke
-- an active file worker's lease. Previously paused tasks need explicit recovery.
BEGIN;
DROP TRIGGER pause_conversation_files ON "Conversation";
DROP FUNCTION pause_conversation_files();
COMMIT;
