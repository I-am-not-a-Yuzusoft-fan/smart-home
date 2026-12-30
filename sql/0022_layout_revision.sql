-- Every layout transaction claims a new household revision. Geometry's
-- existing plan_meta.version is still the API version for wall replacement.
BEGIN;
ALTER TABLE plan_meta ADD COLUMN IF NOT EXISTS layout_revision bigint NOT NULL DEFAULT 0;
COMMIT;
