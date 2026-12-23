-- 0066_product_maintenance.sql
--
-- A product's maintenance switch (mark8ly#1576). Append-only: every change an operator makes is a
-- full row, and a product's CURRENT state is its newest row. So the history is the audit trail
-- (who, when, the state before and after, the message) without a second table to keep in step.
-- A product with no row has never been in maintenance, which reads as off.

CREATE TABLE IF NOT EXISTS product_maintenance_changes (
  id         bigserial   PRIMARY KEY,
  product_id text        NOT NULL,
  active     boolean     NOT NULL,
  -- Empty when off. When on, at least one of the known surfaces, enforced here as well as in the API.
  surfaces   text[]      NOT NULL DEFAULT '{}'
             CHECK (surfaces <@ ARRAY['storefront', 'admin', 'onboarding']::text[]),
  message    text        CHECK (char_length(message) BETWEEN 1 AND 280),
  -- Display only. Nothing switches maintenance off when this passes.
  ends_at    timestamptz,
  changed_by text        NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  CHECK (active = (cardinality(surfaces) > 0))
);

CREATE INDEX IF NOT EXISTS product_maintenance_changes_latest
  ON product_maintenance_changes (product_id, id DESC);
