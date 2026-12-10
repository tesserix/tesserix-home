# Platform stack on AWS — Implementation Plan (Plan 4)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the console (with its own Cognito sign-in pages), platform-api and the marketing site in the AWS platform account, against the platform Postgres, deployed from `main` — reachable on their CloudFront/AWS URLs for side-by-side testing, with custom domains left for cutover.

**Architecture:** The existing `infra/aws` SST app (`tesserix-platform`, stage `production` only) gains: a migrate Lambda (database + role bootstrap, then the platform migrations, now owned by platform-api), platform-api as a Go Lambda behind the Lambda Web Adapter with an **IAM-only** function URL, the console and marketing site as `sst.aws.Nextjs` (OpenNext 4.2.2) whose servers call platform-api with SigV4, the shared edge WAF on both distributions, and an EventBridge bus. platform-api maps the calling IAM role to a principal: the console role carries the operator's Cognito access token in a header and becomes that operator; the site role becomes a narrow machine principal. Patterns copied from `mark8ly/infra/aws/sst.config.ts` (Go bundle + LWA layer, `sst.aws.Nextjs`, `API_SIGV4_HOSTS`, invoke permissions for IAM URLs).

**Tech Stack:** SST v3 (`sst@4.17.2`, OpenNext 4.2.2), Go 1.26 (platform-api, platform-auth), Next.js 16, Cognito (`@aws-sdk/client-cognito-identity-provider`), `@smithy/signature-v4` (or `aws4fetch`) for SigV4, EventBridge, SSM Parameter Store, Secrets Manager (RDS admin secret).

**Specs:** `docs/superpowers/specs/2026-12-10-platform-access-and-deploy-design.md` (§1, §2, §3, §5), `2026-12-10-console-aws-migration-design.md`; decisions on #683, #684 (own sign-in pages), #691 (later).

## Global Constraints

- Branch `platform-stack` from `origin/main` in `/Users/mayu/Projects/tesserix/tesserix-aws`. Never push. No AWS calls from implementers (no deploy/diff/aws CLI against accounts); verify with tests, typecheck, `sst install` + `tsc`, builds.
- **No custom domains** in this plan: CloudFront and function URLs only. `console.tesserix.app` / `tesserix.app` stay on GKE until cutover (Plan 6).
- **GKE keeps working unchanged**: anything GKE still runs (console Zitadel sign-in, the console's `/api/v1/plan-catalog` and `/promo-catalog` routes mark8ly reads today, apps/web's DB access) is kept, switched by env, until Plan 6 deletes it.
- Platform SSM inputs (exist, from aws-foundation): `/platform/network/vpc-id`, `/platform/network/private-subnet-ids` (comma list), `/platform/postgres/{endpoint,port,admin-secret-arn,security-group-id}`, `/platform/postgres/clients/tesserix/security-group-id`, `/platform/waf/cloudfront-web-acl-arn` (us-east-1).
- App secrets: SSM SecureString under `/tesserix-platform/production/…`, created by Mahesh before the first deploy (README lists them); Lambdas read them through the Parameters and Secrets extension layer as mark8ly does (`ssmLayer`, `SSM_ENV`). Never literals, never stack outputs.
- Database: database `tesserix_admin`, application role `tesserix_app` (password in SSM `/tesserix-platform/production/db/app-password`), TLS required (`TESSERIX_DB_SSLMODE=require` / verify where the driver supports it).
- Federation into mark8ly stays **off** (no `FEDERATION_*` env): mark8ly rail sections show their unavailable state until the soak work.
- Capability vocabulary unchanged (`packages/platform-auth/src/capabilities.ts`, Go `platform-auth/capabilities.go`); new capability strings only where a task says so, added to both and to the contract test.
- Commits: Conventional Commits, no AI attribution. Commands: `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm -C apps/console build`, `pnpm -C apps/web build`, `cd platform-auth && go test ./...`, `cd platform-api && go build ./... && go vet ./... && go test ./...`, `cd infra/aws && npx sst install --stage production && npx tsc --noEmit && pnpm test:unit`, `actionlint`, `shellcheck`.
- Baseline: console 4436, web 106, core 133, platform-auth 164, infra-aws 24; Go green.

## Review Focus

1. A request to platform-api's function URL from any IAM principal not in the configured map gets 403, never an anonymous or default principal. Pinned in Task 2.
2. The console role calling platform-api without a valid operator token is refused (no "console role = trusted" shortcut). Pinned in Task 2.
3. A first sign-in through the console's own page cannot reach the console before both a new password and TOTP are set, and leaves `UserMFASettingList` containing `SOFTWARE_TOKEN_MFA`. Pinned in Task 4.
4. Migrations run twice in a row are a no-op; a failed migration leaves no row in `schema_migrations` and fails the deploy. Pinned in Task 1 and Task 6.
5. The marketing site's public forms still refuse cross-origin posts and malformed input after moving to platform-api. Pinned in Task 5.

---

### Task 1: platform-api owns the migrations and the database bootstrap

**Files:**
- Move: `apps/web/db/migrations/*.sql` → `platform-api/migrations/` (`git mv`, contents unchanged); `apps/web/db/seeds/` → `platform-api/migrations/seeds/` only if a migration or test reads them, else delete
- Create: `platform-api/cmd/migrate/main.go`, `platform-api/internal/platform/migrate/{migrate.go,migrate_test.go,embed.go}`
- Delete: `apps/web/scripts/db-migrate.mjs`, `apps/web/scripts/migration-files.mjs` (and the `db:migrate` script); update every reader of the old path (`apps/console/README.md`, console integration tests that load migrations, CI steps that run migrations — grep `db/migrations`, `db-migrate`)

**Interfaces:**
- Produces: `migrate.Run(ctx, db *pgxpool.Pool, fs fs.FS) (applied []string, err error)`; `migrate.Bootstrap(ctx, admin *pgx.Conn, dbName, appRole, appPassword string) error`; binary `migrate` reading `TESSERIX_DB_*` for the app connection and, when `BOOTSTRAP=1`, `ADMIN_SECRET_ARN` (Secrets Manager JSON `{username,password}`) + `TESSERIX_DB_HOST/PORT` for the admin connection.
- Semantics must match `apps/web/scripts/db-migrate.mjs` exactly (read it before deleting): same `schema_migrations` table and columns, version = leading integer of `NNNN_name.sql`, strict version order, one transaction per file, no row on failure — so GKE's existing database state is compatible and the Plan 6 copy can continue from it.
- Bootstrap: create database `tesserix_admin` if missing; create role `tesserix_app` LOGIN with the given password if missing (update the password if it exists); grant CONNECT and, after migrations, ownership/privileges the app needs (match what `db-schema-bootstrap` in tesserix-k8s grants `tesserix_admin`; read `tesserix-k8s/charts/apps/db-schema-bootstrap` to copy the grants). Idempotent.
- When run as a Lambda (env `AWS_LAMBDA_FUNCTION_NAME` set) the binary runs once and exits through `lambda.Start` with a handler returning the applied versions; locally it is a CLI.

- [ ] **Step 1:** Tests with the repo's test database helper (`platform-api/internal/platform/testdb`): empty DB → all migrations applied, `schema_migrations` lists them in order; second run → applied list empty; a deliberately broken migration in a test FS → error, its version absent, earlier versions present; bootstrap twice → no error, role can log in and run a migrated query.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement; move the files; update readers.
- [ ] **Step 4:** platform-api Go suite; console suite (integration tests that use migrations must still pass where a DB is available in CI); `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `refactor(platform-api): own the platform migrations and the database bootstrap`.

### Task 2: platform-api trusts IAM callers by role, operators by forwarded token

**Files:**
- Create: `platform-auth/iam.go`, `platform-auth/iam_test.go`
- Modify: `platform-api/internal/platform/auth/middleware.go`, `platform-api/internal/platform/config/config.go` (+ tests), `platform-auth/capabilities.go` and `packages/platform-auth/src/capabilities.ts` (add `site-intake`, machine-only), the capabilities contract test

**Interfaces:**
- Produces: config env `IAM_PRINCIPALS` (JSON object keyed by IAM **role name**: `{"<role>": {"kind": "operator-proxy"|"service", "capabilities": [...], "product": "<slug>"?}}`) and `OPERATOR_TOKEN_HEADER` (default `x-operator-token`).
- Request identity: when `IAM_PRINCIPALS` is set, read the Lambda Web Adapter's request context header (`x-amzn-request-context`, JSON; `authorizer.iam.userArn`, an assumed-role ARN `arn:aws:sts::<acct>:assumed-role/<role>/<session>`), extract `<role>`, look it up:
  - not found / header missing / unparsable → 401;
  - `service` → principal with the configured capabilities and product scope (the existing productscope mechanism), Kind service;
  - `operator-proxy` → require the operator token header, verify it with the existing Cognito verifier, principal = that operator (capabilities from the token, never from the map), Kind operator; missing/invalid token → 401.
- Bearer `Authorization` auth (today's path) still works when `IAM_PRINCIPALS` is unset (GKE).
- Security note in code: the request-context header is trusted only because the function URL is IAM-only and LWA sets it from the invoke event; state that platform-api must never be exposed through a non-IAM front.

- [ ] **Step 1:** Tests: role in map as service → principal with map capabilities; role unknown → 401; missing header → 401; operator-proxy with valid Cognito token → operator principal from the token; operator-proxy with no/invalid/expired token → 401; operator-proxy token for a user with no capabilities → principal with none, capability gates 403; `IAM_PRINCIPALS` unset → today's bearer path unchanged (existing tests).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Go suites (platform-auth, platform-api), `pnpm -C packages/platform-auth test:unit`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(platform-api): IAM callers by role and operators by forwarded Cognito token`.

### Task 3: platform-api serves the site intake and the catalog reads

**Files:**
- Create: `platform-api/internal/modules/site/` (module per `internal/modules/doc.go` conventions), registration in `cmd/server/main.go`; catalog/promo handlers in the existing billing module or a new `catalog` module (choose by where `plan_catalog_*`/`promo_codes` reads fit the module rules; say which)
- Read first: `apps/console/app/api/v1/plan-catalog/route.ts`, `promo-catalog/route.ts` (the published contract mark8ly pins), `apps/web/app/api/contact/route.ts`, `apps/web/app/api/waitlist/{route.ts,unsubscribe/}`, `apps/web/lib/db/product-waitlist.ts`, the console's CRM write path (`apps/console/lib/db/crm-write-repo.ts`, `crm-organisation-repo.ts`)

**Interfaces:**
- `POST /v1/site/contact` (capability `site-intake`): body as the site's contact form today (zod rules ported as Go validation, same limits); creates a CRM organisation (source `website-contact`, lawful basis `consent` — they wrote to us) with the person as contact and a follow-up due now, using the same tables and columns the console CRM writes; idempotent on (email, message hash) within 24 h.
- `POST /v1/site/waitlist`, `GET /v1/site/waitlist/unsubscribe?token=…` (capability `site-intake`): same behaviour and tokens as `product-waitlist.ts`.
- `GET /v1/plan-catalog?mode=…`, `GET /v1/promo-catalog?mode=…` (capabilities `read-plan-catalog`, `read-promo-catalog`, already machine-only): byte-for-byte the same JSON contract as the console routes (port their tests' fixtures as golden tests). The console routes stay for GKE.

- [ ] **Step 1:** Golden/handler tests: contact happy path writes the expected CRM rows; duplicate within 24 h → one organisation; invalid email/oversized message → 400; waitlist subscribe/unsubscribe round trip; catalog responses equal the console route fixtures; each route 403 without its capability.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Go suite. Expected: PASS.
- [ ] **Step 5:** Commit `feat(platform-api): site intake and catalog reads`.

### Task 4: Console sign-in pages on Cognito, and SigV4 to platform-api

**Files:**
- Modify: `apps/console/app/login/*` (reuse the existing form/TOTP UI), `apps/console/lib/auth/*`, `packages/platform-auth/src/cognito.ts`, `apps/console/lib/platform-api.ts` (`platformCall`), `infra/aws/sst.config.ts` (console client `explicitAuthFlows` = `["ALLOW_USER_PASSWORD_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"]`)
- Create: `apps/console/lib/auth/cognito-signin.ts` (+ tests), `apps/console/lib/aws/sigv4.ts` (+ tests)

**Interfaces:**
- Sign-in (only when `IDENTITY_PROVIDER=cognito`; Zitadel path untouched): server actions call Cognito `InitiateAuth` (`USER_PASSWORD_AUTH`, `SECRET_HASH` = base64 HMAC-SHA256(clientSecret, username+clientId)) and `RespondToAuthChallenge` for `NEW_PASSWORD_REQUIRED`, `MFA_SETUP` (`AssociateSoftwareToken` → show QR from `otpauth://totp/Tesserix:<email>?secret=…&issuer=Tesserix` → `VerifySoftwareToken` → respond → `SetUserMFAPreference` with software token enabled + preferred), `SOFTWARE_TOKEN_MFA`; `ForgotPassword`/`ConfirmForgotPassword`. The challenge `Session` is kept server-side in an encrypted, short-lived (3 min, Cognito's limit) cookie, never in the page. On success the AuthenticationResult tokens go through the existing verified-session path (same verification, admission on `read`, 12 h session, encrypted token store).
- One generic credential error message (no user enumeration), matching today's copy.
- `/auth/login` (managed login redirect) stays for Google later but `/login` renders the console's own form under Cognito.
- SigV4: when `PLATFORM_API_SIGV4=true`, `platformCall` signs requests to `PLATFORM_API_ORIGIN` (service `lambda`, region from `AWS_REGION`, credentials from the Lambda role via the default provider chain) and sends the operator's Cognito access token in `x-operator-token` instead of `Authorization: Bearer`. Otherwise unchanged.

- [ ] **Step 1:** Tests with a mocked Cognito client: password → `SOFTWARE_TOKEN_MFA` → code → session minted; temp password → `NEW_PASSWORD_REQUIRED` → new password → `MFA_SETUP` → associate/verify → `SetUserMFAPreference` called with SOFTWARE_TOKEN enabled+preferred → session; wrong password/unknown user → same generic error; expired challenge session → restart; forgot-password round trip; no session minted before the final challenge; a user without `read` refused (existing rule). SigV4: signed request has `Authorization: AWS4-HMAC-SHA256 …`, `x-amz-date`, `x-amz-security-token` (when present) and `x-operator-token`; off → bearer as today.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement; update `sst.config.ts` client flows.
- [ ] **Step 4:** Console suite, `pnpm typecheck`, `pnpm lint`, console build, infra tsc. Expected: PASS.
- [ ] **Step 5:** Commit `feat(console): own Cognito sign-in pages and SigV4 calls to platform-api`.

### Task 5: Marketing site writes through platform-api

**Files:**
- Modify: `apps/web/app/api/contact/route.ts`, `apps/web/app/api/waitlist/route.ts`, `apps/web/app/api/waitlist/unsubscribe/*`
- Delete: `apps/web/app/webhooks/sendgrid/`, `apps/web/lib/db/email-events.ts`, `apps/web/lib/sendgrid/` (email_events dropped), and — only when `PLATFORM_API_ORIGIN` mode is the sole path — `apps/web/lib/db/*`. Because GKE still runs apps/web with its DB, keep `lib/db` behind a switch: `SITE_WRITES=platform-api` (AWS) vs unset (GKE, today's DB writes).
- Create: `apps/web/lib/platform-api.ts` (SigV4 client, same signing helper approach as the console)

**Spam protection (Mahesh, 2026-12-10), part of this task:**
- Cloudflare Turnstile on the contact and waitlist forms: the widget in the form (site key `NEXT_PUBLIC_TURNSTILE_SITE_KEY`), and the site Lambda verifies the token server-side (`https://challenges.cloudflare.com/turnstile/v0/siteverify`, secret `TURNSTILE_SECRET_KEY` from SSM, `remoteip` from `x-forwarded-for` / CloudFront viewer address) before calling platform-api; missing/invalid token → 400 with the site's existing error shape. Verification failures are logged without the token.
- A honeypot field (hidden from people, labelled for screen readers as "leave empty") and a minimum fill time (signed timestamp issued with the page, refuse under 3 s): both refuse with the normal success body so bots learn nothing.
- The site Lambda generates its own `Idempotency-Key` per request and never forwards a client-supplied one; it maps platform-api's envelope back to `{success:true}`; it keeps the CMS product-existence check for the waitlist.
- Tests: valid Turnstile → forwarded; invalid/missing → 400, platform-api not called; honeypot filled or too fast → success body, platform-api not called; client `Idempotency-Key` ignored.

- [ ] **Step 1:** Tests: with `SITE_WRITES=platform-api`, contact/waitlist call `POST /v1/site/contact|waitlist` signed, map platform-api 400 to the same 400 body the site returns today, 5xx to the current 500; unsubscribe proxies the token; the middleware origin check still refuses cross-origin posts (existing tests); with the switch unset, today's DB path is used (existing tests pass). SendGrid route returns 404 (deleted).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Web suite, `pnpm typecheck`, web build. Expected: PASS.
- [ ] **Step 5:** Commit `feat(web): site forms write through platform-api on AWS`.

### Task 6: The stack

**Files:**
- Modify: `infra/aws/sst.config.ts`, `infra/aws/README.md`, `.github/workflows/deploy-aws-platform.yml`

**Interfaces / contents:**
- Read the platform SSM inputs listed in Global Constraints (`aws.ssm.getParameterOutput`); `ssmLayer` and helpers (`asLambdaSsm`, `ssmRead`) as in mark8ly.
- `Migrate` (`sst.aws.Function`, Go bundle of `platform-api/cmd/migrate`, `provided.al2023`, arm64, VPC private subnets + the tesserix client SG, timeout 5 min, env `BOOTSTRAP=1`, `ADMIN_SECRET_ARN`, DB host/port/name, app role + SSM app password; permission `secretsmanager:GetSecretValue` on the admin secret ARN only).
- `PlatformApi` (Go bundle of `platform-api/cmd/server`, LWA layer `arn:aws:lambda:ap-south-1:753240598075:layer:LambdaAdapterLayerArm64:30` + ssmLayer, 512 MB, 30 s, VPC + client SG, `url: { authorization: "iam", cors: false }`, env: `PORT=8080`, `AWS_LWA_PORT=8080`, `AWS_LWA_READINESS_CHECK_PATH=/health`, `APP_ENV=production`, `PLATFORM_API_AUTH_ENABLED=true`, `TESSERIX_DB_*` (+ SSM password), `TESSERIX_DB_SSLMODE=require`, `COGNITO_ISSUER`/`COGNITO_CONSOLE_CLIENT_ID` from the staff pool, `PRODUCT_SCOPE_PRODUCTS=mark8ly`, `IAM_PRINCIPALS` built from the console and site server role names: console → `operator-proxy`; site → `service` with `["site-intake"]`).
- `Console` (`sst.aws.Nextjs`, `../../apps/console`, `openNextVersion: "4.2.2"`, server arm64 + ssmLayer + VPC/client SG (the console reads the platform DB directly for CRM/audit/catalog), env: `IDENTITY_PROVIDER=cognito`, `COGNITO_ISSUER`, `COGNITO_DOMAIN`, `COGNITO_CLIENT_ID`, `COGNITO_CLIENT_SECRET` (SSM), `COGNITO_REDIRECT_URI=<console CloudFront URL>/auth/callback`, `CONSOLE_PUBLIC_ORIGIN`, `PLATFORM_API_ORIGIN` (function URL, no trailing slash), `PLATFORM_API_SIGV4=true`, `API_SIGV4_HOSTS`, `SESSION_ENCRYPT_KEY`, `OPERATOR_TOKEN_ENCRYPT_KEY`, `STRIPE_*` (SSM), `TESSERIX_DB_*`; permission `lambda:InvokeFunctionUrl` + `lambda:InvokeFunction` on PlatformApi).
- `Site` (`sst.aws.Nextjs`, `../../apps/web`, same OpenNext version, no VPC, env: `SITE_WRITES=platform-api`, `PLATFORM_API_ORIGIN`, `API_SIGV4_HOSTS`, `SITE_ORIGIN=<site CloudFront URL>`, `CMS_URL`, `CMS_WEBHOOK_SECRET` (SSM), `POSTHOG_*`; invoke permission on PlatformApi).
- The console distribution gets the shared web ACL; the site distribution gets its own web ACL (us-east-1, created here) with: a rate-based rule in BLOCK mode on `POST` to `/api/contact` and `/api/waitlist` (100 requests per 5 minutes per IP, scoped by a URI-path match), `AWSManagedRulesCommonRuleSet`, `AWSManagedRulesKnownBadInputsRuleSet` and `AWSManagedRulesAmazonIpReputationList` (count mode first, so false positives can be seen before blocking). Both distributions (`transform.cdn` → `webAclId`/`webAclArn` from `/platform/waf/cloudfront-web-acl-arn`; verify the SST 4.17 transform shape).
- Cognito callback/logout URLs: add the console CloudFront URL's `/auth/callback` and `/login` to the console client (alongside `https://console.tesserix.app/...`), since there is no custom domain yet.
- `EventBus` (`sst.aws.Bus` or `aws.cloudwatch.EventBus` named `tesserix-platform`) with a resource policy allowing `events:PutEvents` from account `838547582458` (mark8ly production). No rules yet.
- Outputs to SSM (as the staff params): `/tesserix-platform/production/platform-api/url`, `/console/url`, `/site/url`, `/event-bus/arn`.
- Workflow: after `sst deploy`, `aws lambda invoke --function-name <Migrate name from SST output or SSM> /tmp/migrate.json` and fail the job if the response has `FunctionError` or the payload reports an error.
- README: the SSM parameters Mahesh must create first (exact names: `db/app-password`, `console/session-encrypt-key` (32 chars), `console/operator-token-encrypt-key`, `console/cognito-client-secret` (from `aws cognito-idp describe-user-pool-client`), `stripe/restricted-read-key-live|test`, `stripe/write-key-live|test`, `site/cms-webhook-secret`, `site/posthog-key`, `site/turnstile-secret-key`, `crm/erasure-hash-key`), how to generate the keys, how to test on the CloudFront URLs, and that custom domains are Plan 6.

- [ ] **Step 1:** `npx sst install --stage production && npx tsc --noEmit`; infra unit tests (add a test for the `IAM_PRINCIPALS` builder if it is a function).
- [ ] **Step 2:** `actionlint`; README read-through.
- [ ] **Step 3:** Commit `feat(infra): platform-api, console, site, migrate and event bus on AWS`.

### Task 7: Verification

- [ ] **Step 1:** Whole repo: `pnpm test`, `pnpm typecheck`, `pnpm lint`, console and web builds, Go suites, infra checks, `actionlint`, `shellcheck`. Expected: PASS.
- [ ] **Step 2:** `IDENTITY_PROVIDER` unset + no new env → console, web and platform-api behave as on GKE today (existing suites prove it; list any test that had to change and why).
- [ ] **Step 3:** No commit unless a fix was needed.

## Not in this plan

mark8ly → platform-api over IAM and mark8ly's own changes (Plan 5); data copy, dead-table drops, custom domains and Zitadel removal (Plan 6); console → mark8ly federation over SigV4, events → read models, alarms to Slack (soak); teams access model (#691).
