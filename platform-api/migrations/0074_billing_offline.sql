-- 0074_billing_offline.sql
--
-- The Billing page's Offline switch (docs/superpowers/plans/2027-01-01-billing-kill-switches-3.md).
-- offline_target says how an app goes offline: a CloudFront KeyValueStore the
-- site's viewer-request function reads (key tesserix:offline), or a product's
-- maintenance mode per environment. Null: Offline shows "not wired".

ALTER TABLE billing_apps ADD COLUMN IF NOT EXISTS offline_target text;

ALTER TABLE billing_apps DROP CONSTRAINT IF EXISTS billing_apps_offline_target_check;
ALTER TABLE billing_apps ADD CONSTRAINT billing_apps_offline_target_check CHECK (
  offline_target ~ '^(arn:aws:cloudfront::[0-9]{12}:key-value-store/[0-9a-f-]+|maintenance:[a-z0-9-]+:(production|development))$'
);

ALTER TABLE billing_switches DROP CONSTRAINT IF EXISTS billing_switches_switch_check;
ALTER TABLE billing_switches ADD CONSTRAINT billing_switches_switch_check CHECK (switch IN ('cut-ai', 'offline'));

UPDATE billing_apps SET offline_target = 'maintenance:mark8ly:production'
 WHERE id = 'mark8ly-production' AND offline_target IS NULL;
UPDATE billing_apps SET offline_target = 'maintenance:mark8ly:development'
 WHERE id = 'mark8ly-development' AND offline_target IS NULL;
