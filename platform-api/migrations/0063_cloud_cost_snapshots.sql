-- 0063_cloud_cost_snapshots.sql
--
-- The console's Cloud costs page (docs/superpowers/plans/2026-12-15-console-cloud-costs.md).
--
-- One row per Cost Explorer read: the assembled page (`body`, the console's
-- CostSnapshot) and when it was read. The page shows the latest row and
-- refreshes it once it is 6 hours old; if a refresh fails it still has the
-- previous one to show. Rows older than 30 days are deleted as new ones are
-- written.

CREATE TABLE IF NOT EXISTS cloud_cost_snapshots (
  id         bigserial   PRIMARY KEY,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  body       jsonb       NOT NULL
);

CREATE INDEX IF NOT EXISTS cloud_cost_snapshots_fetched_at ON cloud_cost_snapshots (fetched_at DESC);
