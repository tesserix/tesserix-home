-- A product's development environment has its own maintenance switch, read by the
-- product's development callers. Existing rows were all written for production.
ALTER TABLE product_maintenance_changes
  ADD COLUMN IF NOT EXISTS environment text NOT NULL DEFAULT 'production'
    CHECK (environment IN ('production', 'development'));

DROP INDEX IF EXISTS product_maintenance_changes_latest;
CREATE INDEX IF NOT EXISTS product_maintenance_changes_latest
  ON product_maintenance_changes (product_id, environment, id DESC);
