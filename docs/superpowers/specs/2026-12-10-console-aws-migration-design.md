# Console on AWS: migration, rail cleanup, pricing to products

Date: 2026-12-10. Issues: #683, #684, #685, #686, #687.

## Why

GKE shuts down a few days after mark8ly cuts over to AWS. Zitadel (`auth.tesserix.app`) and the
CNPG `tesserix-postgres` cluster go with it. The console signs in on Zitadel and keeps its data
(platform tickets, CRM, questionnaires, audit) in `tesserix-postgres`, so it must move before GKE
goes, whether or not anything else about it changes. mark8ly is the priority: its cutover sets
the date, and on day 1 mark8ly admin needs platform support tickets (`/v1/tickets` on
platform-api).

The move is also the moment to fix the console's shape. Today there is no rule for what lives
on the platform rail and what lives on a product rail: Billing, Tenants, Onboarding and
Announcements sit on the platform rail although mark8ly is the only product behind them, there
are two Tenants and three template pages, and Governance is a 12-item catch-all. AWS removes the
cross-database grants into mark8ly (separate accounts), so product data has to come through the
product's API anyway; the rail cleanup and the migration are the same work.

## Decisions

1. **One central Tesserix console on AWS.** Staff handle every product from it. Product data
   comes only through each product's admin API (the existing federated `[product]/[entity]`
   path and §8.x contracts), never through database grants. mark8ly admin stays a merchant
   tool. This supersedes the "console moves into admin" line in
   `mark8ly/docs/aws-migration.md` (decided 2026-12-08); that runbook gets updated to match.
2. **Rail rule.** The platform rail is Tesserix's own work: what you would still do with zero
   products. A product rail is everything about that product's customers.
3. **The console stays the source of prices and promo codes** (decided by Mahesh). The plan
   catalog and promo codes are authored in the console, published to Stripe by the console's
   publish pipeline (`lib/billing/publish-executor.ts`, `mark8ly/stripe-write.ts`), and read by
   mark8ly from `/api/v1/plan-catalog` and `/api/v1/promo-catalog`. On AWS this means:
   - Both endpoints and the publish pipeline move with the console; the Stripe secret key lives
     in the platform account's SSM.
   - mark8ly reads them with AWS IAM (SigV4, its own role) instead of the Zitadel token —
     see `2026-12-10-platform-access-and-deploy-design.md`; Cognito is for staff only. mark8ly's generated Go catalog stays its fallback when the console is
     unreachable, so checkout never depends on the console being up.
   - The catalog and promo pages sit on the mark8ly rail under Billing (prices are per product).
4. **Kora stays off.** Its rail is hidden (federation config: mark8ly enabled, kora disabled).
   Helivanta and roamie get product rails when they reach AWS.

## Target rails

```
PLATFORM
  Home       Dashboard
  Support    Tickets
  Sales      Follow-ups · Organisations · Templates · Import leads · Do-not-contact
  Admin      Audit log · Secrets (read-only, after cutover)

MARK8LY
  Overview (+ Signups tab) · Tenants · Users · Billing · Announcements · Email templates

KORA       hidden
```

- **Tenants (mark8ly):** one page. Merges `platform.tenants` (estate directory, lifecycle,
  discount and price-override writes) into `mark8ly.tenants` (federated read).
- **Billing (mark8ly):** subscriptions, dunning, trials, plus the Plans (catalog) and Promo
  codes pages, which author and publish to Stripe as today. Per-tenant discount, override and trial-extend stay as calls
  to mark8ly.
- **Onboarding → Signups tab on mark8ly Overview:** the funnel (where signups stall) on top,
  the sessions list below. Same platform-api read (`/v1/onboarding/funnel?source=mark8ly`).
- **Templates (platform Sales):** `platform.leadTemplates` and `platform.crmTemplates` merge into
  one. mark8ly transactional email templates stay on the mark8ly rail (#586, #587).
- **Questionnaires: cut** (Kora's, decided by Mahesh). The public survey form in `apps/web`
  (`app/api/questionnaires/[form]`) and the `@tesserix/questionnaires` package go with it; its
  tables are not copied (#686).
- **Inbox: cut.** Its only sources were Kora's (unresolved foods, feedback); mark8ly never
  implemented the inbox contract, so on AWS it is always empty. Tickets is the queue.
- **Notification log, GDPR queue, Settings: cut** (never built, `pending`). **Feature flags:
  cut** (reads Helivanta's GrowthBook on GKE; Helivanta is not moving). **Tools: cut** (every
  link is a GKE-hosted tool). Decided by Mahesh.
- **Secrets (Tesserix rail, Admin): read-only, after cutover** (decided by Mahesh). One table
  across every product and stage (SSM in each account): parameter name, last modified, by whom
  (CloudTrail), and red for any parameter the product's SST config expects but SSM lacks. The
  console assumes a read-only role in each account allowing `ssm:DescribeParameters` /
  `GetParameterHistory` **without decryption**; values never reach the console. The OpenBao
  secrets pages, reviews and break-glass are deleted, not ported.
  Later (wanted, not scheduled): rotate/edit, write-only (never shows the old value), behind an
  approval step and the audit log. Until then values change through the AWS console or CLI.
- **Open item, not a page:** erasure (GDPR/DPDP) requests still need a handling path; for
  mark8ly the data lives in mark8ly.
- **Cut:** the OpenBao Secrets pages, Secrets reviews, Break-glass (OpenBao, retires with GKE; secrets move to
  SSM), Repositories, Identity onboarding / provisioning (Zitadel), Outbox, Apps, AI usage
  (Kora-only today), Migration fast-path review (after cutover). Delete the route, its nav entry, its
  `lib/` module and tests. Issues that only concern cut surfaces (#625, #636, #316, #522) are
  closed as obsolete.

## Calls made after review (Claude's, to be checked)

- **platform-api → mark8ly admin API across accounts:** SigV4 against mark8ly's IAM-only
  function URL, allowed by a cross-account resource policy in mark8ly's prod account. Keeps
  mark8ly's "/internal never on a public edge" rule. Needs mark8ly infra work before day 1,
  because the day-1 mark8ly Overview and Users depend on it.
- **Live chat and Identity lookup** are `pending` (never built). They stay off the rail until
  someone builds them; day 1 does not build them.
- **Routes the target rail didn't mention:** `serviceHealth`, `uptime`, `observability`,
  `databases` check GKE/CNPG and are cut. `profile` stays, minus the Zitadel sync state.
  `customDomains` and `onboardingSessions` go under mark8ly (Tenants / Onboarding).
  `helivantaFlags` is cut with Feature flags.
- **Operator IDs in the copy (#686):** rewrite Zitadel subjects to Cognito `sub`s using a map
  built from staff emails, covering `console_audit_log.actor`, CRM `owner`/`created_by`, lead
  activity actors and notification reads. Without this, old rows show unknown actors.
- **mark8ly's IAM access on day 1** (no Cognito machine client) covers `/v1/tickets`, `/v1/announcements`, and the catalog and
  promo reads (mark8ly admin's
  banner calls the second). Announcement data stays in the platform database on day 1.

## Order of work

Day 1 is what must be live at mark8ly's cutover. Everything after can land during the soak.

### Before mark8ly rehearsal (blocking)

1. **Inventory (#683).** Every Zitadel client and every `tesserix-postgres` user, each marked
   move / replace / retire. Decides what #686 copies.
2. **Rail cleanup goes straight into the AWS build** (decided by Mahesh: GKE shuts down soon,
   so no work is spent on the GKE deployment). Apply the target rails and the cuts on `main`;
   GKE keeps running whatever it runs today until it is shut down. mark8ly sections that still
   read through cross-DB grants stay hidden on AWS until step 7 rewires them.
3. **Catalog parity before cutover.** The Dec 8 India price change (mark8ly #1217) edited
   mark8ly's Go catalog, its test fixture of the console catalog and the marketing pages by
   hand. Confirm the console's published live revision carries the same prices (run the
   console's parity check); if not, publish from the console so the two agree before the
   rehearsal.
4. **Platform stack (#685).** SST stack in the platform account (916521377677, ap-south-1):
   console (Next.js) and platform-api (Go) on Lambda, Postgres, SSM secrets, shared WAF ACL on
   the console distribution, domains on Cloudflare, alarms to Slack, deploy via OIDC role
   `github_platform`. Follow mark8ly's `infra/aws/sst.config.ts` patterns. Budget ~$35–50/mo.
5. **Staff sign-in on Cognito (#684).** Staff user pool and console app client, roles as groups;
   `platform-auth` verifies Cognito tokens; mark8ly admin → platform-api goes over AWS IAM, not a
   Cognito machine client. Zitadel paths stay behind `IDENTITY_PROVIDER` until cutover (`main`
   still served GKE) and are removed after it.
6. **Data copy (#686).** Rehearsal copy of the inventory's databases into the platform
   Postgres, verify row counts and digests; final copy in mark8ly's cutover window.

Day 1 on AWS: platform rail complete (Support, Sales, Admin), mark8ly rail shows Overview and
Users through the federated API; tickets work end to end from mark8ly admin.

### After cutover, during soak (#687)

7. mark8ly rail sections one by one, each rewired from cross-DB grants (#160, #147) to
   mark8ly's admin API: Tenants (merged), Billing, Signups tab, Announcements, Email templates.
   One issue each under #687.
8. Secrets read-only list (cross-account read-only roles in mark8ly dev/prod and platform).
9. Remove Migration fast-path review. Update `mark8ly/docs/aws-migration.md`.

## Constraints

- No direct database access from the console into any product account.
- The console's Lambda bundle must stay small; cut surfaces are deleted, not hidden.
- Prod DB writes and merges are done by Mahesh; plans hand over commands.
- Existing published contracts the products depend on (`/v1/tickets`, federated §3.4/§8.x
  reads) keep their shapes.

## Non-goals

- Helivanta, roamie or kora on AWS (they follow later).
- Mobile console (#276).
- CRM feature work (#254–#259, #574, #575): it moves as is.

## Anti-goals

- mark8ly cutover delayed by console redesign work. Anything not in day 1 waits.
- Prices or promo codes edited anywhere but the console (hand edits in mark8ly's Go catalog
  are fallback regeneration only).
- Zitadel or OpenBao kept alive "for now" on AWS.

## Left to the builder

- How rail entries are removed in `packages/console-core/src/nav.ts` / `routes.ts` and their
  tests (the rail is derived from `PRODUCTS` and `platformNav`).
- SST resource layout, Lambda sizing, Postgres flavour (RDS vs Aurora Serverless) within the
  budget.
- Copy tooling for #686 (pg_dump/restore or logical replication).
