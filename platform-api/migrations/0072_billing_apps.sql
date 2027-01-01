-- 0072_billing_apps.sql
--
-- The console's Billing page (docs/superpowers/specs/2027-01-01-billing-kill-switches-design.md).
--
-- One row per app Tesserix runs: client apps (hosted for a client in the
-- clients account) and Tesserix's own. The page joins each row to the Cloud
-- costs snapshot by (account_id, cost_key = the `sst:app` tag) and to the AI
-- gateway's usage by ai_product.
--
-- Rows change only by migration, never from the console: later plans attach
-- kill-switch targets to these rows, and a switch target must not be editable
-- by a click.

CREATE TABLE IF NOT EXISTS billing_apps (
  id              text          PRIMARY KEY,
  name            text          NOT NULL,
  kind            text          NOT NULL CHECK (kind IN ('client', 'tesserix')),
  client_name     text,
  account_id      text          NOT NULL,
  cost_key        text,
  ai_product      text,
  production      boolean       NOT NULL DEFAULT true,
  ai_cap_usd      numeric(10,2),
  hosting_fee_usd numeric(10,2),
  created_at      timestamptz   NOT NULL DEFAULT now()
);

INSERT INTO billing_apps (id, name, kind, client_name, account_id, cost_key, ai_product, production) VALUES
  ('yes-hospital',        'YES Hospital',        'client',   'YES Hospital & Research Centre', '326820228159', 'yes-hospital',      NULL,      true),
  ('mark8ly-production',  'mark8ly',             'tesserix', NULL,                             '838547582458', 'mark8ly',           'mark8ly', true),
  ('mark8ly-development', 'mark8ly development', 'tesserix', NULL,                             '737498657979', 'mark8ly',           NULL,      false),
  ('tesserix-platform',   'Tesserix platform',   'tesserix', NULL,                             '916521377677', 'tesserix-platform', NULL,      true),
  ('tesserix-cms',        'Tesserix CMS',        'tesserix', NULL,                             '916521377677', 'tesserix-cms',      NULL,      true)
ON CONFLICT (id) DO NOTHING;
