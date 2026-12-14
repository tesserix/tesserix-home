-- 0060_crm_review_state.sql
--
-- The CRM review holding area (docs/superpowers/specs/2026-12-14-crm-team-and-agents-design.md,
-- Part 3). Leads an agent adds (Muse) wait as `pending` until the morning audit
-- or a person approves or rejects them; only `approved` organisations reach the
-- lists the team works from (console: reviewApproved in crm-sql.ts;
-- platform-api: queues.go `where`).
--
-- DEFAULT 'approved', so every existing row and every writer that does not say
-- otherwise (console, CSV import, site intake, seeds) stays exactly as it was.
-- Rejecting never deletes: the row, its contacts and its history stay, and a
-- person can overrule the decision.

ALTER TABLE crm_organisations
  ADD COLUMN IF NOT EXISTS review_state text NOT NULL DEFAULT 'approved',
  ADD COLUMN IF NOT EXISTS review_reason text,
  ADD COLUMN IF NOT EXISTS reviewed_by text,
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'crm_organisations_review_state_check'
  ) THEN
    ALTER TABLE crm_organisations
      ADD CONSTRAINT crm_organisations_review_state_check
      CHECK (review_state IN ('pending', 'approved', 'rejected'));
  END IF;
END $$;

-- The review lists read the (small) non-approved set newest first.
CREATE INDEX IF NOT EXISTS crm_organisations_review_idx
  ON crm_organisations (review_state, created_at DESC)
  WHERE review_state <> 'approved';
