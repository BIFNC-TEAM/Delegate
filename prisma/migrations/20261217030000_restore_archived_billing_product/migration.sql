-- Publication integrity is deferred until commit. A restore must activate a new version first.
CREATE OR REPLACE FUNCTION "enforce_billing_product_stability"()
RETURNS TRIGGER AS $$
DECLARE
  "businessChanged" BOOLEAN;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION
      'BillingProduct rows are stable identities and must be archived, not deleted';
  END IF;

  IF
    NEW."id" IS DISTINCT FROM OLD."id"
    OR NEW."representativeId" IS DISTINCT FROM OLD."representativeId"
    OR NEW."code" IS DISTINCT FROM OLD."code"
    OR NEW."kind" IS DISTINCT FROM OLD."kind"
    OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
  THEN
    RAISE EXCEPTION
      'BillingProduct id, representative, code, kind, and creation time are immutable';
  END IF;

  IF
    (OLD."status" = 'ACTIVE' AND NEW."status" NOT IN ('ACTIVE', 'ARCHIVED'))
    OR (OLD."status" = 'ARCHIVED' AND NEW."status" <> 'ARCHIVED' AND NOT (
      NEW."status" = 'ACTIVE' AND EXISTS (
        SELECT 1
        FROM "BillingPriceVersion" AS current_price
        JOIN "BillingPriceVersion" AS prior
          ON prior."billingProductId" = current_price."billingProductId"
          AND prior."version" = current_price."version" - 1
        WHERE current_price."billingProductId" = OLD."id"
          AND current_price."status" = 'ACTIVE'
          AND prior."status" = 'RETIRED'
      )
    ))
  THEN
    RAISE EXCEPTION
      'BillingProduct cannot move backward or be restored without a new active price';
  END IF;

  "businessChanged" :=
    NEW."name" IS DISTINCT FROM OLD."name"
    OR NEW."description" IS DISTINCT FROM OLD."description"
    OR NEW."sortOrder" IS DISTINCT FROM OLD."sortOrder"
    OR NEW."isRecommended" IS DISTINCT FROM OLD."isRecommended"
    OR NEW."status" IS DISTINCT FROM OLD."status";

  IF
    ("businessChanged" AND NEW."revision" <> OLD."revision" + 1)
    OR (
      NOT "businessChanged"
      AND NEW."revision" NOT IN (OLD."revision", OLD."revision" + 1)
    )
  THEN
    RAISE EXCEPTION
      'BillingProduct revision is invalid for this metadata, status, or publication update';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
