BEGIN;

CREATE FUNCTION guard_service_request_preparation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status IN ('published', 'canceled') AND NEW.status IN ('draft', 'clarifying') THEN
      RAISE EXCEPTION 'Terminal preparation cannot return to an active state'
        USING ERRCODE = '23514', CONSTRAINT = 'ServiceRequestPreparation_terminal_guard';
    END IF;

    IF NEW."parentId" IS NOT DISTINCT FROM OLD."parentId"
      AND NEW."conversationId" IS NOT DISTINCT FROM OLD."conversationId" THEN
      RETURN NEW;
    END IF;
  END IF;

  IF NEW."parentId" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "ServiceRequest" p
    WHERE p.id = NEW."parentId" AND p."conversationId" = NEW."conversationId"
  ) THEN
    RAISE EXCEPTION 'Preparation parent must belong to the same conversation'
      USING ERRCODE = '23514', CONSTRAINT = 'ServiceRequestPreparation_parent_scope_guard';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "ServiceRequestPreparation_guard"
  BEFORE INSERT OR UPDATE OF "parentId", "conversationId", status ON "ServiceRequestPreparation"
  FOR EACH ROW EXECUTE FUNCTION guard_service_request_preparation();

COMMIT;
