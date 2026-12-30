-- Positive consent for one live version and one exact original. Existing
-- releases have no trustworthy original pin, so do not backfill from live rows.
ALTER TYPE "EventType" ADD VALUE 'REPRESENTATIVE_ORIGINAL_ACCESS_CHANGED';
CREATE TABLE "WorkbenchDownloadGrant" (
    "representativeId" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "processingVersion" INTEGER NOT NULL,
    "checksum" TEXT NOT NULL,
    "sourceObjectChecksum" TEXT NOT NULL CHECK ("sourceObjectChecksum" ~ '^[0-9a-f]{64}$'),
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("representativeId", "assetId"),
    FOREIGN KEY ("versionId","representativeId") REFERENCES "RepresentativeVersion" ("id","representativeId") ON DELETE CASCADE,
    FOREIGN KEY ("assetId","representativeId") REFERENCES "KnowledgeAssetRepresentative" ("assetId","representativeId") ON DELETE CASCADE
);
CREATE INDEX "WorkbenchDownloadGrant_versionId_idx" ON "WorkbenchDownloadGrant"("versionId");

-- Deletion is final, including when a binding is subsequently re-enabled or
-- a prior object is re-uploaded. A binding-only index refresh keeps consent.
CREATE FUNCTION revoke_stale_original_grants() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'KnowledgeAsset' THEN
    DELETE FROM "WorkbenchDownloadGrant" WHERE "assetId" = OLD.id;
  ELSIF TG_TABLE_NAME = 'Representative' THEN
    DELETE FROM "WorkbenchDownloadGrant" WHERE "representativeId" = OLD.id;
  ELSE
    DELETE FROM "WorkbenchDownloadGrant" WHERE "assetId" = OLD."assetId" AND "representativeId" = OLD."representativeId";
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER original_asset_revoke AFTER UPDATE ON "KnowledgeAsset" FOR EACH ROW
WHEN (NEW."ownerId" IS DISTINCT FROM OLD."ownerId" OR NEW."archivedAt" IS NOT NULL
  OR NEW."visibility" NOT IN ('SELECTED_REPRESENTATIVES', 'PUBLIC_MATERIAL') OR NEW."status" = 'ARCHIVED'
  OR NEW."processingVersion" IS DISTINCT FROM OLD."processingVersion"
  OR NEW."checksum" IS DISTINCT FROM OLD."checksum"
  OR NEW."sourceObjectChecksum" IS DISTINCT FROM OLD."sourceObjectChecksum"
  OR NEW."sourceObjectBucket" IS DISTINCT FROM OLD."sourceObjectBucket"
  OR NEW."sourceObjectKey" IS DISTINCT FROM OLD."sourceObjectKey")
EXECUTE FUNCTION revoke_stale_original_grants();
CREATE TRIGGER original_owner_revoke AFTER UPDATE ON "Representative" FOR EACH ROW
WHEN (NEW."ownerId" IS DISTINCT FROM OLD."ownerId") EXECUTE FUNCTION revoke_stale_original_grants();
CREATE TRIGGER original_binding_revoke AFTER UPDATE ON "KnowledgeAssetRepresentative" FOR EACH ROW
WHEN (NOT NEW.enabled OR NEW."reviewStatus" <> 'APPROVED') EXECUTE FUNCTION revoke_stale_original_grants();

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
  settings jsonb;
  file jsonb;
  pin jsonb;
  owner_key text;
  source_hash text;
BEGIN
  SELECT "agentBehavior", "activeVersionId", "ownerId" INTO configured_policy, live_id, owner_key
    FROM "Representative" WHERE id = NEW."representativeId" FOR SHARE;
  IF NEW.snapshot ? 'knowledgeBaseVersionId' THEN
    SELECT v.snapshot INTO original
      FROM "RepresentativeVersion" v
      JOIN "WorkspaceVersion" w ON w."versionId" = v.id AND w."representativeId" = v."representativeId"
      JOIN "WorkspaceSnapshot" s ON s.id = w."currentId" AND s."versionId" = v.id
      WHERE v.id = live_id AND v.id = NEW.snapshot->>'knowledgeBaseVersionId'
        AND v."representativeId" = NEW."representativeId" AND v.status = 'PUBLISHED'
        AND (s.content->>'format' = '1' OR (
          s.content->>'format' = 'legacy' AND s.id = w."publishedId"
          AND s.content->>'versionId' = v.id AND s.content->'patches' = '[]'::jsonb
          AND s."ownerId" = w."ownerId" AND s."representativeId" = v."representativeId"
        )) FOR SHARE OF w;
    IF original IS NULL OR jsonb_typeof(NEW.snapshot#>'{knowledge,faq}') IS DISTINCT FROM 'array'
      OR jsonb_typeof(NEW.snapshot#>'{knowledge,materials}') IS DISTINCT FROM 'array'
      OR jsonb_typeof(NEW.snapshot->'knowledgeAssets') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'invalid knowledge publication base' USING ERRCODE = '23514';
    END IF;
    corrected := original || jsonb_build_object(
      'knowledgeBaseVersionId', live_id, 'knowledgeAssets', NEW.snapshot->'knowledgeAssets',
      'knowledge', COALESCE(NULLIF(original->'knowledge', 'null'::jsonb), '{}'::jsonb) ||
        jsonb_build_object('faq', NEW.snapshot#>'{knowledge,faq}', 'materials', NEW.snapshot#>'{knowledge,materials}'));
    IF original ? 'knowledgeSettings' THEN
      settings := NEW.snapshot->'knowledgeSettings';
      IF jsonb_typeof(settings->'files') IS DISTINCT FROM 'array'
         OR jsonb_typeof(settings->'featuredFaqIds') IS DISTINCT FROM 'array'
         OR jsonb_typeof(settings->'faqSources') IS DISTINCT FROM 'object'
         OR jsonb_array_length(settings->'featuredFaqIds') > 3
         OR jsonb_array_length(settings->'files') > 200
         OR jsonb_array_length(settings->'files') <> jsonb_array_length(NEW.snapshot->'knowledgeAssets')
         OR (SELECT count(DISTINCT f->>'id') FROM jsonb_array_elements(settings->'files') f) <> jsonb_array_length(settings->'files')
         OR (SELECT count(DISTINCT id) FROM jsonb_array_elements_text(settings->'featuredFaqIds') id) <> jsonb_array_length(settings->'featuredFaqIds')
         OR EXISTS (SELECT FROM jsonb_each(settings->'faqSources') s WHERE jsonb_typeof(s.value) <> 'string'
                      OR length(s.key) NOT BETWEEN 1 AND 100 OR length(s.value #>> '{}') > 600)
         OR EXISTS (SELECT FROM jsonb_array_elements(settings->'featuredFaqIds') f
                    WHERE jsonb_typeof(f) <> 'string' OR length(f #>> '{}') = 0)
         OR EXISTS (
           SELECT FROM (SELECT value FROM jsonb_array_elements_text(settings->'featuredFaqIds')
                        UNION SELECT jsonb_object_keys(settings->'faqSources')) refs
           WHERE NOT EXISTS (
             SELECT FROM jsonb_array_elements(NEW.snapshot#>'{knowledge,faq}') q
             WHERE q->'id' = to_jsonb(refs.value) AND q->>'kind' = 'faq'
               AND jsonb_typeof(q->'title') = 'string' AND jsonb_typeof(q->'summary') = 'string'
               AND q->>'summary' ~ '[^[:space:]]'
           )
         ) THEN
        RAISE EXCEPTION 'invalid knowledge references' USING ERRCODE = '23514';
      END IF;
      FOR file IN SELECT value FROM jsonb_array_elements(settings->'files') LOOP
        SELECT value INTO pin FROM jsonb_array_elements(NEW.snapshot->'knowledgeAssets') WHERE value->>'assetId' = file->>'id';
        IF pin IS NULL OR (file - 'id' - 'allowDownload') <> '{}'::jsonb
          OR jsonb_typeof(file->'allowDownload') IS DISTINCT FROM 'boolean'
          OR jsonb_typeof(file->'id') IS DISTINCT FROM 'string'
          OR length(file->>'id') NOT BETWEEN 1 AND 100
          OR jsonb_typeof(pin->'assetId') IS DISTINCT FROM 'string'
          OR jsonb_typeof(pin->'checksum') IS DISTINCT FROM 'string'
          OR jsonb_typeof(pin->'processingVersion') IS DISTINCT FROM 'number'
          OR (pin ? 'sourceObjectChecksum' AND jsonb_typeof(pin->'sourceObjectChecksum') IS DISTINCT FROM 'string')
          OR (pin - 'assetId' - 'checksum' - 'processingVersion' - 'sourceObjectChecksum') <> '{}'::jsonb THEN
          RAISE EXCEPTION 'invalid knowledge asset selection' USING ERRCODE = '23514';
        END IF;
        SELECT CASE WHEN a."sourceObjectBucket" <> '' AND a."sourceObjectKey" <> ''
                     AND a."sourceObjectChecksum" ~ '^[0-9a-f]{64}$' THEN a."sourceObjectChecksum" END INTO source_hash
          FROM "KnowledgeAsset" a JOIN "KnowledgeAssetRepresentative" b ON a.id = b."assetId"
          WHERE a.id = file->>'id' AND a."ownerId" = owner_key AND a."archivedAt" IS NULL AND a.status = 'READY'
            AND a.visibility IN ('SELECTED_REPRESENTATIVES', 'PUBLIC_MATERIAL')
            AND b."representativeId" = NEW."representativeId" AND b.enabled AND b."reviewStatus" = 'APPROVED'
          FOR SHARE OF a,b;
        IF NOT FOUND OR source_hash IS DISTINCT FROM pin->>'sourceObjectChecksum' THEN
          RAISE EXCEPTION 'stale knowledge original' USING ERRCODE = '23514';
        END IF;
        IF file->'allowDownload' = 'true'::jsonb AND NOT EXISTS (
          SELECT FROM "WorkbenchDownloadGrant" g WHERE g."versionId" = live_id AND g."assetId" = file->>'id'
            AND g."representativeId" = NEW."representativeId" AND g."ownerId" = owner_key
            AND g."sourceObjectChecksum" = source_hash AND g."checksum" = pin->>'checksum'
            AND g."processingVersion" = (pin->>'processingVersion')::int FOR SHARE
        ) THEN
          RAISE EXCEPTION 'knowledge correction cannot grant original access' USING ERRCODE = '23514';
        END IF;
      END LOOP;
      corrected := corrected || jsonb_build_object('knowledgeSettings', (original->'knowledgeSettings') ||
        jsonb_build_object('files', settings->'files', 'featuredFaqIds', settings->'featuredFaqIds', 'faqSources', settings->'faqSources'));
    END IF;
    IF corrected IS DISTINCT FROM NEW.snapshot THEN
      RAISE EXCEPTION 'knowledge publication changed unrelated fields' USING ERRCODE = '23514';
    END IF;
  ELSIF configured_policy IS NOT NULL AND (NEW.snapshot -> 'agentBehavior') IS DISTINCT FROM configured_policy THEN
    RAISE EXCEPTION 'representative_agent_behavior_snapshot_mismatch' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
