-- 0062_crm_connector.sql
--
-- The CRM connector (/api/mcp; docs/superpowers/plans/2026-12-14-crm-connector.md).
--
-- crm_organisations.added_by: which key principal created the row
-- (`agent:muse`, `<email> via Claude`); NULL for rows added in the console, by
-- CSV import or by site intake. Muse may update only leads it added itself,
-- and only while they wait for review.
--
-- crm_key_usage: writes per key per minute, for the connector's rate limit.
-- In Postgres because Lambda instances share no memory. Rows older than a
-- day are worthless and are deleted as the counter writes.

ALTER TABLE crm_organisations ADD COLUMN IF NOT EXISTS added_by text;

CREATE TABLE IF NOT EXISTS crm_key_usage (
  key_id uuid        NOT NULL,
  minute timestamptz NOT NULL,
  writes integer     NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, minute)
);
