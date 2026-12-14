# CRM review holding area Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Organisations carry a review state; only `approved` ones reach the team's queues, counts, funnel, handoff and browse list, and the team can see, approve and reject the others.

**Architecture:** One column on `crm_organisations` with an `approved` default, so every existing writer (console, CSV import, platform-api site intake, seeds) stays correct untouched. One SQL fragment, `reviewApproved(alias)` in `crm-sql.ts` (console) and the same conjunct in platform-api's queue `where`, applied at every list read. One integration test seeds a pending and a rejected lead that would otherwise appear everywhere and asserts every list read leaves them out. The agent path that sets `pending` arrives with the connector (Part 3c); this plan ships the state, the filtering and the review UI.

**Tech Stack:** Postgres migration (platform-api/migrations), Next.js console (server components + server actions), PGlite integration tests, Go (pgx) for platform-api queues.

**Spec:** `docs/superpowers/specs/2026-12-14-crm-team-and-agents-design.md` (Part 3, "Review holding area").

## Global Constraints

- States exactly `pending | approved | rejected`; default `approved` for every existing row and every writer that does not say otherwise.
- Hidden from the team's lists = pending AND rejected. Detail page (`/platform/crm/<id>`) stays readable in every state.
- Duplicate/uniqueness lookups (`findMatchingOrganisationId`, contact unique indexes, conversion matching) must NOT filter on review state.
- Review is gated on `crm` (CRM editors may approve/reject and overrule). Every decision is audited (`crm.organisation.review`) and leaves a CRM activity with who, from→to and reason.
- Rejecting never deletes anything.
- No AI attribution in commits or PR text.

## Review Focus

1. A pending lead with an overdue next action → absent from Due (console AND platform-api), Drifting, Closed, Funnel counts, Stalled, Handoff, and Organisations; present in "Awaiting review" (Task 2 test).
2. A rejected lead whose org has a won deal → absent from the Handoff queue and funnel `won` count (Task 2 test).
3. Approving a pending lead → it appears in the queues on the next read, no cache to bust (Task 3 test).
4. Rejecting with an empty or whitespace reason → refused; reasons are required for reject, optional for approve (Task 3 test).
5. A CRM editor reviewing (holds `crm`) → allowed; a session without `crm` → refused, nothing written (Task 3 test).

---

### Task 1: Review state column

**Files:**
- Create: `platform-api/migrations/0060_crm_review_state.sql`
- Modify: `apps/console/lib/db/crm-sql.ts` (add `reviewApproved`)
- Test: `apps/console/lib/db/crm-review.integration.test.ts` (new; PGlite harness copied from `crm-funnel-repo.integration.test.ts`, loading 0019 → 0060 the CRM migrations the read repos need)

**Interfaces:**
- Produces: columns `crm_organisations.review_state text NOT NULL DEFAULT 'approved' CHECK (review_state IN ('pending','approved','rejected'))`, `review_reason text`, `reviewed_by text`, `reviewed_at timestamptz`; partial index `crm_organisations_review_idx ON crm_organisations (review_state, created_at DESC) WHERE review_state <> 'approved'`.
- Produces: `export function reviewApproved(alias: string): string` → `"<alias>.review_state = 'approved'"` (same alias convention as `notErased`), doc comment in the `notVoided` style listing where it is deliberately NOT used (detail page, dedupe lookups, conversion matching).
- Produces: `export const REVIEW_STATES = ["pending","approved","rejected"] as const; export type ReviewState` in `apps/console/lib/crm.ts`.

- [ ] **Step 1:** Test `"an organisation inserted without a review state is approved"` and `"the column refuses an unknown state"` (insert `'maybe'` → error). Run `pnpm exec vitest run lib/db/crm-review.integration.test.ts` → FAIL (column missing).
- [ ] **Step 2:** Write the migration (idempotent `ADD COLUMN IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, constraint added once by name `crm_organisations_review_state_check`), `reviewApproved`, `REVIEW_STATES`. Re-run → PASS.
- [ ] **Step 3:** Commit `feat(crm): review state on organisations`.

### Task 2: Every team list reads approved only

**Files (console, each list read gets `AND ${reviewApproved("g")}` on its organisation alias):**
- `apps/console/lib/db/crm-queue-repo.ts` (`filterClause` / both `queuePage` queries)
- `apps/console/lib/db/crm-browse-repo.ts` (count + page; see Task 3 for the review filter that replaces the fixed predicate here)
- `apps/console/lib/db/crm-funnel-repo.ts` (`COUNTS_SQL` gains `JOIN crm_organisations g ON g.id = o.organisation_id`; stalled query)
- `apps/console/lib/db/crm-handoff-repo.ts` (won-without-conversion list)
- **platform-api:** `platform-api/internal/modules/crm/internal/repository/queues.go` `where()` adds `"g.review_state = 'approved'"` as the second clause, with a comment pointing at `reviewApproved` in `crm-sql.ts` (same pairing comment style as `primaryContactExists`).
- Test: `crm-review.integration.test.ts` (extend), `platform-api/internal/modules/crm/internal/repository/queues_test.go` (extend), migration list in `platform-api` testdb if it enumerates files (check `testdb.go`).

**Interfaces:**
- Consumes: `reviewApproved` from Task 1.

- [ ] **Step 1: Console leakage test.** Seed three orgs, each with a primary contact (followers 5000, country AU), an opportunity `stage='contacted'` with `next_action_at` yesterday, one `won` opportunity with no conversion, and an old `last_contacted_at` drifting opportunity: `ok` (approved), `held` (pending), `binned` (rejected). Assert `ok` appears and `held`/`binned` do not in: due queue, drifting queue, closed queue, funnel counts (won count equals 1), stalled list, handoff queue, `listOrganisations` (count and rows), and with every browse filter set to values all three match. Run → FAIL.
- [ ] **Step 2:** Apply `reviewApproved` at each read above. Re-run → PASS. Also run the existing `crm-*.integration.test.ts` files: each that builds the schema from a migration list must add `0060_crm_review_state.sql` (grep `0049_crm_opportunities_voided` to find them) → all PASS.
- [ ] **Step 3: Go leakage test** in `queues_test.go`: the world helper seeds a pending org with an overdue next action and a rejected one; `Due` and `Drifting` return neither; total counts exclude them. Run `TESSERIX_TEST_DB_HOST=localhost … go test ./internal/modules/crm/...` against a local Postgres (`docker run -d -p 54329:5432 postgres:16`, env per `testdb.go`) → FAIL, then add the clause → PASS. If the testdb loads migrations from `migrations/` automatically, nothing else to wire.
- [ ] **Step 4: Guard test** `apps/console/lib/db/crm-review-guard.test.ts`: reads the source of `crm-queue-repo.ts`, `crm-browse-repo.ts`, `crm-funnel-repo.ts`, `crm-handoff-repo.ts` and asserts each contains `reviewApproved(` — so a new list file or a rewrite that drops it fails loudly. (Comment why: the integration test proves today's reads; this one stops tomorrow's.)
- [ ] **Step 5:** Commit `feat(crm): team lists show approved leads only`.

### Task 3: Review lists and the review action

**Files:**
- Modify: `apps/console/lib/db/crm-browse-repo.ts` — `OrganisationFilter.review?: ReviewState` (default `approved`); the browse predicate becomes `g.review_state = $n` bound to it. Rows gain `reviewState`, `reviewReason`.
- Create: `apps/console/lib/db/crm-review.ts` — `reviewOrganisation(input: { organisationId: string; decision: "approved" | "rejected"; reason?: string; actor: string }): Promise<{ from: ReviewState; to: ReviewState }>`: in one transaction `SELECT … FOR UPDATE`, update the four review columns, insert a `crm_activities` row `kind='note'`, `actor`, `body` = "Approved" / "Rejected: <reason>", `metadata = {"review": {"from","to","reason"}}`. Throws `ReviewReasonRequiredError` when rejecting with a blank reason, `OrganisationNotFoundError` (reuse the existing one if `crm-writes.ts` has it).
- Create: `apps/console/app/(console)/platform/crm/[organisation]/review-actions.ts` — `"use server"` `reviewOrganisationAction(organisationId: string, decision: "approved"|"rejected", reason?: string)` via `withCrmWrite(organisationId, { capability: "crm" }, (actor) => reviewOrganisation({ …, actor: actor.email }), () => ({ action: "crm.organisation.review", … }))`; `revalidatePath` for the detail page and `/platform/crm/organisations`.
- Modify: `apps/console/app/(console)/platform/crm/organisations/page.tsx` — a tab row "Approved | Awaiting review | Rejected" driven by `?review=pending|rejected` (absent = approved), counts per tab (pending count shown as a badge).
- Modify: organisation detail view — when not approved: a banner with the state, reason, who/when, and Approve / Reject (reject asks for a reason) buttons; when approved and `reviewed_by` set, a quiet "Approved by … on …" line.
- Tests: `crm-review.integration.test.ts` (extend), `review-actions.test.ts`, a render test for the banner, the organisations page test.

**Interfaces:**
- Consumes: `REVIEW_STATES`, `ReviewState` (Task 1); `withCrmWrite` (`apps/console/lib/crm-write.ts`).
- Produces (for Part 3c's connector): `reviewOrganisation(...)` above; `createOrganisation` in `crm-writes.ts` gains optional `reviewState?: ReviewState` on `CreateOrganisationInput` (insert binds it; omitted → column default).

- [ ] **Step 1: Tests.**
  - `reviewOrganisation`: pending → approved writes the four columns and one `note` activity with `metadata.review = {from:"pending", to:"approved"}`; then the org appears in the due queue on the next read (Review Focus 3).
  - reject with `""` and `"   "` → `ReviewReasonRequiredError`, nothing written; reject with a reason → rejected, reason stored.
  - overrule: rejected → approved by a different actor keeps the earlier activity and adds a new one.
  - `createOrganisation({ …, reviewState: "pending" })` stores pending; omitted stores approved.
  - action: session `["read","crm"]` → ok and audited `crm.organisation.review`; session `["read"]` → refused, `reviewOrganisation` not called.
  - browse: `listOrganisations({ review: "pending" })` returns only pending; default returns only approved.
  - render: banner shows Approve and Reject for pending; Reject requires a reason before submit.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run the console suite (`pnpm exec vitest run`) → all PASS; `pnpm lint`; `tsc --noEmit` clean (build workspace packages first).
- [ ] **Step 5:** Commit `feat(crm): review lists and approve/reject`.

### Task 4: Verify after deploy

- [ ] Migration 0060 applied (platform deploy runs migrations): `SELECT review_state, count(*) FROM crm_organisations GROUP BY 1` → all `approved` (Mahesh runs; prod DB writes/reads go through him).
- [ ] Organisations page shows the three tabs; "Awaiting review" is empty.
