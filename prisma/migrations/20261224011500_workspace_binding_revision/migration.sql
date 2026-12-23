ALTER TABLE "RepresentativeSkillPack"
  ADD COLUMN "bindingRevision" INTEGER NOT NULL DEFAULT 1 CHECK ("bindingRevision" > 0);

-- Bulk upgrades and revocations invalidate a previously displayed toggle too.
CREATE FUNCTION workspace_binding_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."bindingRevision" := OLD."bindingRevision";
  IF (NEW."workspaceInstallId", NEW."enabled", NEW."installedVersion", NEW."installStatus")
     IS DISTINCT FROM (OLD."workspaceInstallId", OLD."enabled", OLD."installedVersion", OLD."installStatus") THEN
    NEW."bindingRevision" := OLD."bindingRevision" + 1;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER workspace_binding_revision BEFORE UPDATE ON "RepresentativeSkillPack"
  FOR EACH ROW EXECUTE FUNCTION workspace_binding_revision();
