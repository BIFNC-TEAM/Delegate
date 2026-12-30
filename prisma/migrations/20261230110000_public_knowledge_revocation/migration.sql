BEGIN;
-- A failed job with no proven per-resource boundary is unsafe, including
-- failures from before this migration. A retry cannot clear that on claim.
ALTER TABLE "RepresentativeContextSync"
  ADD COLUMN "verifiedResourceKeys" TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN "failedResourceKeys" TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN "globalFailure" BOOLEAN NOT NULL DEFAULT false;
UPDATE "RepresentativeContextSync" SET "globalFailure" = true WHERE status IN ('failed', 'retry_wait');

-- Earlier successful explicit releases already had an immutable ledger.
-- In-flight and failed releases must independently verify their evidence.
UPDATE "RepresentativeContextSync" j
SET "verifiedResourceKeys" = ARRAY(
  SELECT p."resourceKey" FROM "PublicKnowledgeProjectionItem" p
  WHERE p."publishedVersionId" = j."requestedVersionId" AND p."representativeId" = j."representativeId"
    AND p.provider = 'openviking' AND p."projectedAt" <= j."finishedAt"
  ORDER BY p."resourceKey"
)
WHERE j.status = 'succeeded' AND j.trigger IN ('owner_published_version','local_owner_version');

-- This ledger outlives bindings, projections, and remote cleanup. The release
-- manifest is immutable and already exists before dispatch of any file.
CREATE TABLE "PublicKnowledgeRevocation" (
  "publishedVersionId" TEXT NOT NULL,
  "resourceKey" TEXT NOT NULL,
  "representativeId" TEXT NOT NULL,
  "revokedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "cleanedAt" TIMESTAMPTZ,
  "availableAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "attemptCount" INTEGER NOT NULL DEFAULT 0,
  "leaseToken" TEXT,
  "leaseExpiresAt" TIMESTAMPTZ,
  PRIMARY KEY ("publishedVersionId","resourceKey"),
  FOREIGN KEY ("publishedVersionId","resourceKey") REFERENCES "RepresentativeVersionResource" ("publishedVersionId","resourceKey") ON DELETE RESTRICT ON UPDATE RESTRICT
);
CREATE INDEX "PublicKnowledgeRevocation_pending_idx" ON "PublicKnowledgeRevocation" ("availableAt","revokedAt") WHERE "cleanedAt" IS NULL;

CREATE FUNCTION protect_public_knowledge_revocation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A revoked publication grant cannot be restored' USING ERRCODE = '55000';
END $$;
CREATE TRIGGER public_knowledge_revocation_immutable
  BEFORE DELETE OR UPDATE OF "publishedVersionId","resourceKey","representativeId","revokedAt" ON "PublicKnowledgeRevocation"
  FOR EACH ROW EXECUTE FUNCTION protect_public_knowledge_revocation();

CREATE FUNCTION revoke_public_knowledge() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  asset_id TEXT;
  rep_id TEXT;
BEGIN
  IF TG_TABLE_NAME = 'KnowledgeAsset' THEN
    asset_id := OLD.id;
  ELSIF TG_TABLE_NAME = 'Representative' THEN
    rep_id := OLD.id;
  ELSE
    asset_id := OLD."assetId";
    rep_id := OLD."representativeId";
  END IF;
  INSERT INTO "PublicKnowledgeRevocation" ("publishedVersionId","resourceKey","representativeId")
  SELECT r."publishedVersionId", r."resourceKey", r."representativeId"
  FROM "RepresentativeVersionResource" r
  WHERE (asset_id IS NULL OR r."knowledgeAssetId" = asset_id)
    AND (rep_id IS NULL OR r."representativeId" = rep_id)
  ORDER BY r."publishedVersionId", r."resourceKey"
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;

-- Publication takes SHARE locks on the same rep, asset and binding rows.
-- After the mutating statement owns its row, no new publication can race
-- through the old permission while these triggers scan existing manifests.
CREATE TRIGGER public_knowledge_asset_removed AFTER DELETE ON "KnowledgeAsset"
  FOR EACH ROW EXECUTE FUNCTION revoke_public_knowledge();
CREATE TRIGGER public_knowledge_asset_revoked AFTER UPDATE ON "KnowledgeAsset" FOR EACH ROW
  WHEN (NEW.id IS DISTINCT FROM OLD.id OR NEW."ownerId" IS DISTINCT FROM OLD."ownerId"
    OR NEW."archivedAt" IS NOT NULL OR NEW.status = 'ARCHIVED'
    OR NEW.visibility NOT IN ('SELECTED_REPRESENTATIVES','PUBLIC_MATERIAL')
    OR (OLD.visibility = 'PUBLIC_MATERIAL' AND NEW.visibility = 'SELECTED_REPRESENTATIVES'))
  EXECUTE FUNCTION revoke_public_knowledge();
CREATE TRIGGER public_knowledge_binding_removed AFTER DELETE ON "KnowledgeAssetRepresentative"
  FOR EACH ROW EXECUTE FUNCTION revoke_public_knowledge();
CREATE TRIGGER public_knowledge_binding_revoked AFTER UPDATE ON "KnowledgeAssetRepresentative" FOR EACH ROW
  WHEN (NEW."assetId" IS DISTINCT FROM OLD."assetId" OR NEW."representativeId" IS DISTINCT FROM OLD."representativeId"
    OR NOT NEW.enabled OR NEW."reviewStatus" <> 'APPROVED')
  EXECUTE FUNCTION revoke_public_knowledge();
CREATE TRIGGER public_knowledge_owner_revoked AFTER UPDATE ON "Representative" FOR EACH ROW
  WHEN (NEW."ownerId" IS DISTINCT FROM OLD."ownerId") EXECUTE FUNCTION revoke_public_knowledge();

-- Include withdrawals already visible at upgrade, even without a projection.
INSERT INTO "PublicKnowledgeRevocation" ("publishedVersionId","resourceKey","representativeId")
SELECT r."publishedVersionId",r."resourceKey",r."representativeId"
FROM "RepresentativeVersionResource" r
WHERE r."sourceKind" = 'KNOWLEDGE_ASSET' AND NOT EXISTS (
  SELECT 1 FROM "KnowledgeAsset" a
  JOIN "KnowledgeAssetRepresentative" b ON b."assetId" = a.id AND b."representativeId" = r."representativeId"
  JOIN "Representative" rep ON rep.id = b."representativeId" AND rep."ownerId" = a."ownerId"
  WHERE a.id = r."knowledgeAssetId" AND b.enabled AND b."reviewStatus" = 'APPROVED'
    AND a.status <> 'ARCHIVED' AND a."archivedAt" IS NULL
    AND a.visibility IN ('SELECTED_REPRESENTATIVES','PUBLIC_MATERIAL')
) ON CONFLICT DO NOTHING;
COMMIT;
