-- 0075_billing_stop_spend.sql
--
-- The Billing page's Stop spend (docs/superpowers/plans/2027-01-01-billing-kill-switches-4.md).
-- stop_target says what Stop spend stops: an SST app's tagged Lambda functions
-- (lambda:<sst:app>:<sst:stage>, reserved concurrency 0) or a product's
-- snapshotted development runtime (dev-runtime:<product>). Null: "not wired".
-- A stop-spend row keeps what it changed (saved_state) and each step's outcome
-- (steps), so a failure part-way can still be undone.

ALTER TABLE billing_apps ADD COLUMN IF NOT EXISTS stop_target text;

ALTER TABLE billing_apps DROP CONSTRAINT IF EXISTS billing_apps_stop_target_check;
ALTER TABLE billing_apps ADD CONSTRAINT billing_apps_stop_target_check CHECK (
  stop_target ~ '^(lambda:[a-z0-9-]+:[a-z0-9-]+|dev-runtime:[a-z0-9-]+)$'
);

ALTER TABLE billing_switches DROP CONSTRAINT IF EXISTS billing_switches_switch_check;
ALTER TABLE billing_switches ADD CONSTRAINT billing_switches_switch_check CHECK (switch IN ('cut-ai', 'offline', 'stop-spend'));

ALTER TABLE billing_switches ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT 'on';
ALTER TABLE billing_switches DROP CONSTRAINT IF EXISTS billing_switches_state_check;
ALTER TABLE billing_switches ADD CONSTRAINT billing_switches_state_check CHECK (state IN ('on', 'partial', 'applying'));
ALTER TABLE billing_switches ADD COLUMN IF NOT EXISTS saved_state jsonb;
ALTER TABLE billing_switches ADD COLUMN IF NOT EXISTS steps jsonb NOT NULL DEFAULT '[]';

UPDATE billing_apps SET stop_target = 'lambda:yes-hospital:production'
 WHERE id = 'yes-hospital' AND stop_target IS NULL;
UPDATE billing_apps SET stop_target = 'dev-runtime:mark8ly'
 WHERE id = 'mark8ly-development' AND stop_target IS NULL;
