# Product-data access, marketing site and cleanup on AWS

Date: 2026-12-10. Extends `2026-12-10-console-aws-migration-design.md` (the console design,
plan 1 shipped as PR #688). Issues: #152, #160, #272, #683–#687.

## Why

The move to AWS is the moment to do things the way they should be done, not port what exists
(Mahesh). Today the console reaches product data four ways: platform-api federation (signed
`/admin/*` calls), direct reads/writes into mark8ly's database (#160: 19 modules), calls into the
old admin in `apps/web` (`WEB_INTERNAL_ORIGIN`: dashboard numbers, tickets fallback), and the
price list flowing from console to mark8ly. On AWS each product lives in its own account, so
only a deliberate, cross-account-safe path can survive.

`apps/web` is three things: the public marketing site, the old admin (72 pages, replaced by the
console, #272), and the owner of the tesserix database migrations (59). Only the marketing site
is deployed to AWS.

## Decisions

### 1. Product data access (agreed with Mahesh)

- **Each product owns its data.** Nothing outside a product reads or writes its database. The
  cross-DB grants (#160) and the console→`apps/web` calls (#152) end.
- **One backend for the console.** Browser and console call only platform-api for product data;
  only platform-api calls products. Products never call the console.
- **Every product publishes one written admin API**: an OpenAPI document versioned in the
  product repo, with contract tests in each repo's CI (replaces the hand-copied signing vectors
  in `platform-api/internal/platform/federation`).
- **Service-to-service auth is AWS IAM.** A product's admin API accepts only SigV4-signed
  requests (IAM-auth function URL — mark8ly already has one for `/internal`). A resource policy
  in the product account allows platform-api's execution role. The reverse direction (mark8ly →
  platform-api for tickets, announcements, catalog, promos) uses mark8ly's role against
  platform-api's IAM-auth endpoint. No shared secrets for service auth.
- **Operator identity is the staff member's Cognito token, forwarded.** platform-api passes the
  signed-in operator's access token; the product verifies it against the platform user pool's
  JWKS and checks the capability claim itself, and records the operator in its own audit. This
  replaces the HMAC signature scheme (operator + capability signed) while keeping attribution.
- **Cognito is for humans only.** Machine callers use IAM. This changes #684 (no Cognito
  machine clients).
- **Live lists and actions are synchronous calls** through platform-api, keeping its existing
  paging, timeouts, per-source partial-failure reporting and idempotency keys on writes.
- **Dashboards and history come from events.** Products publish domain events (tenant created,
  subscription changed, signup stage changed, audit entry) to the platform account's EventBridge
  bus via a cross-account rule. platform-api keeps read models from them, so dashboard numbers do
  not fan out to products on page load. The estate audit log is fed the same way, replacing
  mark8ly's `audit-ingest-secret`.

### 2. Marketing site (agreed with Mahesh)

- Deploy only the public site from `apps/web`: `(marketing)` pages, `robots`, `sitemap`,
  `llms.txt`, OG image, `api/contact`, `api/waitlist` (+ unsubscribe), `webhooks/sendgrid`,
  `api/analytics-config`, `api/revalidate`, `api/health`.
- Delete the old admin: `app/admin/`, `app/api/admin/`, `app/api/internal/`, `app/login/`,
  `app/auth/`, `app/api/auth/`, `app/api/otto/` and the `lib/` modules only they use, plus their
  env vars (Zitadel/OAuth, OpenBao, Prometheus, OpenCost, product service URLs, Kora/Otto keys,
  mark8ly/homechef DB ports).
- Claude's call: the site's three writes (contact, waitlist, SendGrid events) go through
  platform-api endpoints instead of a database connection from the site, so the public app holds
  no database credentials.

### 3. Platform database ownership (Claude's call)

- The tesserix migrations (`apps/web/db/migrations`, `scripts/db-migrate.mjs`) move to
  platform-api, which owns the platform database on AWS and runs migrations at deploy.
- Tables that only the deleted old admin used are dropped by a new migration after the
  inventory (#683) confirms no reader. The questionnaire tables are dropped there too.
- The console keeps its direct connection to the platform database (same account, platform-owned
  data: CRM, audit, catalog). It never connects to a product database.

### 4. Cleanup (follow-ups from PR #688)

- platform-api: remove the modules for cut pages — `featureflags`, `health`, `outbox`, `repos`,
  `tools`, `aiusage`, `inbox`, `koraaimetrics` — and their registration.
- `apps/mobile`: remove links to removed pages (uptime, databases, announcements' old path).
- Stale references: `secrets-api` comments in `platform-auth/go.mod` and
  `platform-api/internal/platform/auth/alias.go`; vending guides under `docs/guides/` (ADR 0007
  stays as history, marked superseded).
- Announcements: pin to mark8ly and relabel the "across products" copy.

### 5. Settled after review (Claude's calls, to be checked)

- **platform-api has one IAM-only endpoint.** The browser never calls it. The console's server
  (a Lambda in the same account) and mark8ly both call it with SigV4; the console adds the
  operator's Cognito access token in a header. One auth type, one URL, no CORS on platform-api.
- **Capabilities in the token:** Cognito groups carry staff roles; a pre-token-generation
  Lambda (V2, access-token customisation) adds a `capabilities` claim computed from
  `platform-auth`'s existing role→capability map. Products verify the **access** token against
  the platform pool's JWKS (issuer = pool, `client_id` = console app client) and read
  `capabilities`. `platform-auth` owns the claim contract.
- **The Cognito pool is its own early stack** in the platform account, deployed before the
  platform stack, so mark8ly's deploy can reference the pool id and JWKS URL from day one.
- **Day 1 (mark8ly cutover) needs only mark8ly → platform-api over IAM:** tickets,
  announcements banner, catalog and promo reads, and audit ingest (an IAM-signed call to
  platform-api's ingest endpoint replaces `audit-ingest-secret`; events replace it later).
  Console → mark8ly calls (token forwarding, SigV4 into mark8ly) land during soak with the
  mark8ly rail sections. HMAC is never deployed on AWS.
- **Dashboard on day 1** shows what platform-api already holds (estate map, tickets); numbers
  that need mark8ly come with events after cutover.
- **The 19 cross-DB modules (#160)** are inventoried in step 3: each marked "admin API exists",
  "endpoint to add" or "drop". Missing endpoints are designed in mark8ly's OpenAPI document.
- **Plans cover both repos**, one PR per repo per step; mark8ly changes (OpenAPI doc, JWKS
  verifier, Go SigV4 client, resource policy) are planned in detail, not handed over as a
  contract.
- Account ids and role ARNs come from `tesserix/aws-foundation` (platform 916521377677); the
  plan checks `github_platform` may manage the resource policies it needs.

## Order of work

1. **Cleanup** (section 4) — small, unblocks a smaller platform-api to deploy.
2. **Old admin deletion and marketing-site trim** (section 2), including cutting the console's
   two `WEB_INTERNAL_ORIGIN` calls (dashboard numbers from platform-api; tickets only via
   platform-api).
3. **Inventory (#683)** — also: which tables the old admin alone used, and the coverage of the
   19 cross-DB modules.
4. **Cognito pool stack (#684)**: staff pool, console app client, groups, pre-token Lambda. No
   machine clients.
5. **Platform stack (#685)**: console, platform-api (IAM-only URL), marketing site, Postgres,
   EventBridge bus, migrations at deploy.
6. **Day-1 access**: mark8ly → platform-api over IAM (tickets, announcements, catalog, promos,
   audit ingest), both repos.
7. **Data copy (#686)**, rehearsal, cutover.
8. **After cutover**: console → mark8ly over SigV4 + forwarded token, OpenAPI + contract tests,
   replace the cross-DB modules, events and read models for dashboards and audit, then remove
   the HMAC code.

Steps 1–2 are code in this repo and can start now.

## Constraints

- mark8ly's cutover date is not moved by any of this; anything not needed for day 1 (tickets,
  announcements banner, catalog/promo reads) waits until after cutover.
- No shared secrets for service-to-service auth on AWS.
- No AI attribution in commits or PRs.

## Non-goals

- Helivanta, roamie and kora on AWS.
- Rebuilding any old-admin page in the console beyond what the console already has.

## Anti-goals

- A product database reachable from another account.
- Dashboard pages that call every product on every load.
- Machine identities in the staff user pool.

## Left to the builder

- OpenAPI tooling and contract-test framework per repo.
- Event schema format and read-model storage (tables in the platform database are fine).
- How platform-api forwards the operator token (header name, audience).
