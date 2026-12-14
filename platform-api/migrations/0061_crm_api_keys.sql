-- 0061_crm_api_keys.sql
--
-- Keys for the CRM connector (docs/superpowers/specs/2026-12-14-crm-team-and-agents-design.md,
-- Part 3). Two kinds:
--   agent    — Muse or the morning audit; issued by super-admin; recorded as agent:<id>.
--   personal — one person's Claude; issued by that person; acts with their live
--              capabilities and is recorded as "<email> via Claude".
--
-- Personal keys expire after 90 days (a key must not outlive the person's
-- sign-in indefinitely); agent keys have no expiry and are rotated on the
-- Agent keys page.
--
-- Only sha256(key) is stored, plus a short prefix to tell keys apart on screen.
-- A key is shown once, when it is created. Revoking sets revoked_at; rows are
-- kept so the audit trail can still name the key that made a change.

CREATE TABLE IF NOT EXISTS crm_api_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text NOT NULL CHECK (kind IN ('agent', 'personal')),
  agent        text CHECK (agent IN ('muse', 'claude-audit')),
  owner_sub    text,
  owner_email  text,
  label        text NOT NULL,
  key_prefix   text NOT NULL,
  key_hash     text NOT NULL UNIQUE,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  expires_at   timestamptz,
  revoked_at   timestamptz,
  revoked_by   text,
  CONSTRAINT crm_api_keys_kind_shape CHECK (
    (kind = 'agent' AND agent IS NOT NULL AND owner_sub IS NULL)
    OR (kind = 'personal' AND agent IS NULL AND owner_sub IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS crm_api_keys_owner_idx
  ON crm_api_keys (owner_sub) WHERE revoked_at IS NULL;
