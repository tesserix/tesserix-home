-- 0073_billing_switches.sql
--
-- The Billing page's kill switches (docs/superpowers/plans/2027-01-01-billing-kill-switches-2.md).
--
-- gateway_actor: the app's caller name at agentgateway (a key of its MACHINE_CLIENTS map).
-- Null = the app has no AI caller, so Cut AI is not offered. Set by migration once each
-- caller is confirmed live. UNIQUE so one caller is never claimed by two apps.
--
-- billing_switches is the source of truth for the gateway's denylist
-- (/platform/agentgateway/blocked-actors): whoever changes a cut-ai row rewrites the
-- parameter from the active rows in the same transaction. Rows are never deleted:
-- a restore stamps restored_at, so the table is the switch history too.

ALTER TABLE billing_apps ADD COLUMN IF NOT EXISTS gateway_actor text UNIQUE;

CREATE TABLE IF NOT EXISTS billing_switches (
  id             bigserial   PRIMARY KEY,
  app_id         text        NOT NULL REFERENCES billing_apps (id),
  -- Plans 3 and 4 widen this to offline and stop-spend.
  switch         text        NOT NULL CHECK (switch IN ('cut-ai')),
  -- A staff sub, or system:ai-cap for the automatic cut.
  actor          text        NOT NULL,
  reason         text        NOT NULL CHECK (length(btrim(reason)) >= 10),
  applied_at     timestamptz NOT NULL DEFAULT now(),
  restored_at    timestamptz,
  restored_by    text,
  restore_reason text,
  -- Set by a restore that allowed the app over its AI cap for this UTC month (YYYY-MM).
  over_cap_month text        CHECK (over_cap_month ~ '^\d{4}-\d{2}$')
);

CREATE UNIQUE INDEX IF NOT EXISTS billing_switches_one_active
  ON billing_switches (app_id, switch) WHERE restored_at IS NULL;
