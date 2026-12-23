-- A knowledge correction explicitly names the current published release.
-- Independently compare every other field before allowing a policy that
-- differs from the owner's unconfirmed setup draft.
CREATE OR REPLACE FUNCTION enforce_representative_agent_behavior_snapshot() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  configured_policy jsonb;
  live_id text;
  original jsonb;
  corrected jsonb;
BEGIN
  SELECT "agentBehavior", "activeVersionId" INTO configured_policy, live_id
    FROM "Representative" WHERE id = NEW."representativeId" FOR SHARE;
  IF NEW.snapshot ? 'knowledgeBaseVersionId' THEN
    SELECT v.snapshot INTO original
      FROM "RepresentativeVersion" v
      JOIN "WorkspaceVersion" w ON w."versionId" = v.id AND w."representativeId" = v."representativeId"
      JOIN "WorkspaceSnapshot" s ON s.id = w."currentId" AND s."versionId" = v.id
      WHERE v.id = live_id AND v.id = NEW.snapshot->>'knowledgeBaseVersionId'
        AND v."representativeId" = NEW."representativeId" AND v.status = 'PUBLISHED'
        AND s.content->>'format' = '1' FOR SHARE OF w;
    IF original IS NULL OR jsonb_typeof(NEW.snapshot#>'{knowledge,faq}') IS DISTINCT FROM 'array'
      OR jsonb_typeof(NEW.snapshot#>'{knowledge,materials}') IS DISTINCT FROM 'array'
      OR jsonb_typeof(NEW.snapshot->'knowledgeAssets') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'invalid knowledge publication base' USING ERRCODE = '23514';
    END IF;
    corrected := original || jsonb_build_object(
      'knowledgeBaseVersionId', live_id, 'knowledgeAssets', NEW.snapshot->'knowledgeAssets',
      'knowledge', COALESCE(NULLIF(original->'knowledge', 'null'::jsonb), '{}'::jsonb) ||
        jsonb_build_object('faq', NEW.snapshot#>'{knowledge,faq}', 'materials', NEW.snapshot#>'{knowledge,materials}'));
    IF corrected IS DISTINCT FROM NEW.snapshot THEN
      RAISE EXCEPTION 'knowledge publication changed unrelated fields' USING ERRCODE = '23514';
    END IF;
  ELSIF configured_policy IS NOT NULL AND (NEW.snapshot -> 'agentBehavior') IS DISTINCT FROM configured_policy THEN
    RAISE EXCEPTION 'representative_agent_behavior_snapshot_mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
