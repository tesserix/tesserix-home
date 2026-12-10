# Cognito staff sign-in — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An invite-only Cognito staff pool in the AWS platform account (Google sign-in for staff after their first sign-in), deployed from `main`, and a console and platform-api that can sign staff in and verify their tokens through it, ready to switch on at cutover.

**Architecture:** A new SST app in `infra/aws/` (account 916521377677, ap-south-1), following mark8ly's `infra/aws/sst.config.ts`, owns the pool. Staff are created by an admin only, sign in through Cognito's managed login with required TOTP, and get an access token whose `capabilities` claim is filled by a pre-token-generation Lambda (V2). The console's existing OIDC code flow (`apps/console/lib/auth/oidc.ts`, `app/auth/{login,callback,logout}`) points at Cognito when `IDENTITY_PROVIDER=cognito`. platform-auth's Go `Verifier` gains a Cognito `TokenParser` and picks the parser by the token's issuer. The Zitadel paths stay, selected by env, because `main` still deploys to GKE until cutover; deleting them is a post-cutover task.

**Tech Stack:** SST v3 (`sst@4.17.2`, Pulumi AWS provider), TypeScript Lambda (Node 22, arm64), Go (`platform-auth`, `platform-api`), Next.js 16 (`apps/console`), vitest, GitHub Actions OIDC.

**Spec:** `docs/superpowers/specs/2026-12-10-platform-access-and-deploy-design.md` §1 and §5; access model issue #691; inventory #683.

## Global Constraints

- Work in a new branch `cognito-staff-signin` from `origin/main` in `/Users/mayu/Projects/tesserix/tesserix-aws`. Never push.
- **No AWS calls** from implementers: no `sst deploy`, `sst diff`, or `aws` commands against real accounts. Everything is verified by unit tests, typecheck and `sst` type generation only. Deploying is Mahesh's step.
- No secrets in the repo. Stage values that are not secret (account id, region, console origins) may be literal.
- Invite-only: self-signup is off; there is no "sign up" link anywhere.
- Google sign-in (Mahesh): allowed only for staff who already exist and have completed their first sign-in (status `CONFIRMED`, TOTP enrolled). A pre-sign-up Lambda links the Google identity to that user (`AdminLinkProviderForUser`) and rejects every other Google sign-up. The Google identity provider is off until a stage's `googleSignin` flag is set, because it needs a Google OAuth client whose id and secret live in SSM (`/tesserix-platform/<stage>/google/client-id`, `.../client-secret`), created by Mahesh. Note: a Google sign-in does not ask for the Cognito TOTP; Google's own 2-step verification applies.
- Hosted sign-in (Cognito managed login) for now; Mahesh will judge it. Own sign-in pages are a possible follow-up, not in this plan.
- `main` is the AWS line: the deploy workflow runs on every push to `main` after CI succeeds — `dev` automatically, then `production` behind the `production` environment's required reviewer.
- Zitadel code paths remain and keep passing their tests; they are selected when `IDENTITY_PROVIDER` is unset or `zitadel`.
- Token claims: access token carries `capabilities` (array of capability strings from `packages/platform-auth/src/capabilities.ts` `CAPABILITIES`) and `super_admin` (boolean). Group `super-admin` ⇒ every capability. No group ⇒ no capabilities. (#691 later changes the Lambda's source to the platform database.)
- Stages: `dev` and `production`, both in account `916521377677`, region `ap-south-1`. Console origins: `dev` → `http://localhost:3003`, `production` → `https://console.tesserix.app`.
- Commits: Conventional Commits, no AI attribution.
- Commands: `pnpm -C apps/console test:unit`, `pnpm -C packages/platform-auth test:unit`, `cd platform-auth && go test ./...`, `cd platform-api && go build ./... && go vet ./... && go test ./...`, `pnpm typecheck`, `pnpm lint`; infra: `cd infra/aws && npm ci && npx tsc --noEmit` (after `npx sst install` generates `.sst/platform` types — needs network to npm only, no AWS).
- Baseline: console 4407, web 106, core 133, platform-auth 149 pass; Go green.

## Review Focus

1. A Cognito user in no group signs in successfully but gets zero capabilities and sees no protected page — never "all access by default". Pinned in Task 1 and Task 3.
2. A token from the wrong pool, wrong client, expired, or an ID token presented as an access token is rejected by platform-api. Pinned in Task 3.
3. With `IDENTITY_PROVIDER` unset, the console and platform-api behave exactly as today (Zitadel). Pinned in Tasks 3 and 4.
4. Sign-out ends the Cognito session too, so the next sign-in asks for the password and TOTP again. Pinned in Task 4.
5. The invite script cannot add someone to `super-admin` by accident (explicit flag, confirmation of email). Pinned in Task 5.

---

### Task 1: Pre-token-generation Lambda

**Files:**
- Create: `infra/aws/package.json` (private, `sst@4.17.2`, `@tesserix/platform-auth` workspace dep or a copied capability list — see Step 3), `infra/aws/tsconfig.json`, `infra/aws/functions/pre-token.ts`, `infra/aws/functions/pre-token.test.ts`, `infra/aws/vitest.config.ts`
- Modify: `pnpm-workspace.yaml` (add `infra/aws`)

**Interfaces:**
- Produces: `handler(event: PreTokenGenerationV2TriggerEvent): Promise<PreTokenGenerationV2TriggerEvent>` exported from `infra/aws/functions/pre-token.ts`; sets `event.response.claimsAndScopeOverrideDetails.accessTokenGeneration.claimsToAddOrOverride = { capabilities: string[], super_admin: boolean }` and leaves ID token untouched except `super_admin`.

- [ ] **Step 1:** Tests in `pre-token.test.ts`: (a) groups `["super-admin"]` → `capabilities` equals `CAPABILITIES` (same order) and `super_admin: true`; (b) no groups → `capabilities: []`, `super_admin: false`; (c) unknown group `["marketing"]` → `[]`, `false`; (d) the handler returns the same event object with `response` populated and does not throw when `request.groupConfiguration` is missing.
- [ ] **Step 2:** Run `npx vitest run` in `infra/aws`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement. Import `CAPABILITIES` from `@tesserix/platform-auth` (built `dist`) so the list has one source; if bundling the workspace package into the Lambda is not possible with SST's esbuild, state why and use a generated copy with a test asserting equality with `packages/platform-auth`.
- [ ] **Step 4:** Run tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(infra): pre-token Lambda putting staff capabilities in the access token`.

### Task 2: The platform SST app and staff pool

**Files:**
- Create: `infra/aws/sst.config.ts`, `infra/aws/README.md`, `infra/aws/.gitignore` (`.sst/`, `node_modules/`)

**Interfaces:**
- Consumes: Task 1's handler at `functions/pre-token.handler`.
- Produces (SST outputs): `staffPoolId`, `staffPoolArn`, `consoleClientId`, `issuer` (`https://cognito-idp.ap-south-1.amazonaws.com/<poolId>`), `managedLoginDomain` (`https://tesserix-staff-<stage>.auth.ap-south-1.amazoncognito.com`).

- [ ] **Step 1:** Write `sst.config.ts`: app `tesserix-platform`, `home: "aws"`, stages map `{ dev: "916521377677", production: "916521377677" }` with the same unknown-stage guard as mark8ly, `removal`/`protect` retained for production.
- [ ] **Step 2:** `StaffPool` (`sst.aws.CognitoUserPool`, `usernames: ["email"]`) with transforms: `adminCreateUserConfig.allowAdminCreateUserOnly = true`; `mfaConfiguration = "ON"` with software token MFA enabled and SMS off; password policy min 12 with upper/lower/number/symbol, temporary password valid 3 days; `accountRecoverySetting` verified email; `userPoolTier = "ESSENTIALS"` (required for access-token customisation); `deletionProtection` ACTIVE on production; pre-token-generation trigger V2 (`lambdaVersion: "V2_0"`) pointing at Task 1's function (arm64). Verify each property name against the SST/Pulumi AWS docs for the pinned versions and note any that differ.
- [ ] **Step 3:** Group `super-admin` (`aws.cognito.UserGroup`).
- [ ] **Step 4:** Console client (`pool.addClient("Console")`): secret generated; `allowedOauthFlows: ["code"]`, `allowedOauthFlowsUserPoolClient: true`, scopes `openid email profile`, `supportedIdentityProviders: ["COGNITO"]`, `callbackUrls: [<origin>/auth/callback]`, `logoutUrls: [<origin>/login]`, access token 15 minutes, ID token 15 minutes, refresh token 12 hours, `preventUserExistenceErrors: "ENABLED"`, `enableTokenRevocation: true`.
- [ ] **Step 5:** Managed login: `aws.cognito.UserPoolDomain` with prefix `tesserix-staff-<stage>` and managed login version 2, plus the managed-login branding resource with default style for the console client.
- [ ] **Step 6:** Outputs as listed. README: what the stack is, deploy commands, outputs and which console/platform-api env vars they feed (Task 4/3 names).
- [ ] **Step 7:** `npx sst install && npx tsc --noEmit` in `infra/aws`. Expected: PASS. (No deploy.)
- [ ] **Step 8:** Commit `feat(infra): invite-only Cognito staff pool for the platform account`.

### Task 3: platform-auth (Go) verifies Cognito access tokens

**Files:**
- Create: `platform-auth/cognito.go`, `platform-auth/cognito_test.go`
- Modify: `platform-auth/oidc.go` (`Config`, `NewVerifierFromConfig`), `platform-auth/verify.go` only if multi-parser dispatch lives there, `platform-api/internal/platform/config/config.go` (env), its test

**Interfaces:**
- Produces: `NewCognitoParser(ctx context.Context, issuer, clientID string) (*CognitoParser, error)` implementing `TokenParser`; `Config` gains `CognitoIssuer`, `CognitoClientID`; env `COGNITO_ISSUER`, `COGNITO_CONSOLE_CLIENT_ID`.
- Behaviour: token must be RS256, signed by a key in `<issuer>/.well-known/jwks.json`, `iss == issuer`, `token_use == "access"`, `client_id == clientID`, not expired (60 s leeway as the Zitadel parser uses, if it does). `Subject = sub`; `Capabilities = toCapabilities(capabilities claim)` (unknowns dropped); `Kind = operator`.
- Dispatch: when both Zitadel and Cognito are configured, choose the parser by the unverified `iss` claim and reject any other issuer; when only one is configured, use it.

- [ ] **Step 1:** Tests with an `httptest` JWKS server and a locally generated RSA key: valid access token → principal with subject and capabilities; `token_use: "id"` → error; wrong `client_id` → error; wrong `iss` → error; expired → error; unknown capability strings dropped; missing `capabilities` → empty, not error; signature by an unknown `kid` → error. Config tests: only Zitadel env → Zitadel-only verifier (existing tests unchanged); only Cognito env → Cognito-only; both → dispatch by issuer.
- [ ] **Step 2:** Run `go test ./...` in `platform-auth`. Expected: FAIL.
- [ ] **Step 3:** Implement with the JWKS library the Zitadel parser already uses (no new dependency unless none exists; justify any).
- [ ] **Step 4:** `go test ./...` in `platform-auth`; `go build ./... && go vet ./... && go test ./...` in `platform-api`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(platform-auth): verify Cognito staff access tokens alongside Zitadel`.

### Task 4: Console sign-in through Cognito

**Files:**
- Modify: `apps/console/lib/auth/oidc.ts` (`getOidcConfig` by `IDENTITY_PROVIDER`), `app/auth/login/route.ts`, `app/auth/callback/route.ts`, `app/auth/logout/*`, `app/login/page.tsx` (when Cognito: redirect straight to `/auth/login`, render no custom form), `lib/auth/platform-token.ts` / `operator-token-store.ts` `readCapabilities` (read `capabilities` from the Cognito access token), `.env.development` example values, `README.md`
- Test: `lib/auth/oidc.test.ts`, callback/login route tests, a new `lib/auth/cognito.test.ts` if helpers are added

**Interfaces:**
- Consumes: Task 2 outputs via env: `IDENTITY_PROVIDER=cognito`, `COGNITO_ISSUER`, `COGNITO_DOMAIN` (managed login base URL), `COGNITO_CLIENT_ID`, `COGNITO_CLIENT_SECRET`, `COGNITO_REDIRECT_URI`.
- Produces: unchanged session shape for the rest of the console.

- [ ] **Step 1:** Tests: with `IDENTITY_PROVIDER=cognito`, `buildAuthorizationUrl` targets `${COGNITO_DOMAIN}/oauth2/authorize` with `response_type=code`, the client id, redirect uri, scopes `openid email profile`, PKCE and state (whatever the existing flow sends); `exchangeCode` posts to `${COGNITO_DOMAIN}/oauth2/token` with client secret basic auth; capabilities come from the access token's `capabilities` claim; a token with no capabilities yields an empty set and protected pages deny; `/login` redirects to `/auth/login` and renders no password field; logout redirects to `${COGNITO_DOMAIN}/logout?client_id=…&logout_uri=<origin>/login` after clearing the console session and revoking the refresh token. With `IDENTITY_PROVIDER` unset, every existing Zitadel test passes unchanged.
- [ ] **Step 2:** Run focused tests. Expected: FAIL.
- [ ] **Step 3:** Implement. Keep the Zitadel code untouched behind the switch.
- [ ] **Step 4:** Full console suite, `pnpm typecheck`, `pnpm lint`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(console): sign staff in through Cognito when IDENTITY_PROVIDER=cognito`.

### Task 5: Inviting staff and deploying the stack

**Files:**
- Create: `infra/aws/scripts/invite-staff.sh`, `.github/workflows/deploy-aws-platform.yml`
- Modify: `infra/aws/README.md`

- [ ] **Step 1:** `invite-staff.sh <stage> <email> [--super-admin]`: reads the pool id from `npx sst output` (or `--pool-id`), runs `aws cognito-idp admin-create-user` with `email` and `email_verified=true` attributes and `--desired-delivery-mediums EMAIL`, then `admin-add-user-to-group super-admin` only with `--super-admin`, after printing the email and asking `y/N`. `set -euo pipefail`; refuses an unknown stage; never takes a password argument. `shellcheck` clean.
- [ ] **Step 2:** Workflow `deploy-aws-platform.yml`: triggers `workflow_run` of the CI workflow on `main` with `conclusion == success` and `event == push` (same guard as mark8ly's `deploy-aws.yml`), plus `workflow_dispatch`; job `dev` then job `production` (`needs: dev`); `permissions: id-token: write, contents: read`; `environment: dev` / `environment: production` (production gets a required reviewer in repo settings — README says so); checkout at `github.event.workflow_run.head_sha || github.sha`; `aws-actions/configure-aws-credentials` pinned by SHA (same pin as mark8ly) assuming `${{ vars.AWS_PLATFORM_DEPLOY_ROLE_ARN }}`; `npm ci && npx sst deploy --stage <stage>` in `infra/aws`. `actionlint` clean if available.
- [ ] **Step 3:** README: one-time setup (create the GitHub environments, set `AWS_PLATFORM_DEPLOY_ROLE_ARN` from aws-foundation's `github_platform` role), deploy, invite Mahesh and Sam as super admins, first sign-in (temporary password by email, set a password, enrol TOTP), and the env values to give the console and platform-api.
- [ ] **Step 4:** Commit `feat(infra): staff invite script and platform deploy workflow`.

### Task 6: Google sign-in after first login

**Files:**
- Create: `infra/aws/functions/pre-sign-up.ts`, `infra/aws/functions/pre-sign-up.test.ts`
- Modify: `infra/aws/sst.config.ts` (stage flag `googleSignin`, default `false`; when true: Google identity provider on the pool reading SSM `/tesserix-platform/<stage>/google/client-id` and `.../client-secret`, scopes `openid email profile`, attribute mapping `email → email`, `sub → username`; add `Google` to the console client's `supportedIdentityProviders`; pre-sign-up trigger with permission `cognito-idp:ListUsers` and `cognito-idp:AdminLinkProviderForUser` on the pool), `infra/aws/README.md` (creating the Google OAuth client, its redirect URI `<managedLoginDomain>/oauth2/idpresponse`, the two SSM parameters, turning the flag on)

**Interfaces:**
- Produces: `handler(event: PreSignUpTriggerEvent): Promise<PreSignUpTriggerEvent>`.
- Behaviour: for `triggerSource === "PreSignUp_ExternalProvider"` with a Google `userName`: look up a native user by the event's email (`ListUsers` filter `email = "<email>"`). If exactly one exists with `UserStatus === "CONFIRMED"` → `AdminLinkProviderForUser` (provider `Google`, attribute `Cognito_Subject`, value = Google sub from `userName`) and then throw `Error("linked")`. That is the documented way to stop Cognito creating a second user; the next Google sign-in resolves to the linked native user. Otherwise throw `Error("Not invited")`. Any other `triggerSource` (admin create) passes through unchanged.

- [ ] **Step 1:** Tests with a mocked Cognito client: confirmed native user → link called with the right arguments, sign-up rejected with "linked"; user in `FORCE_CHANGE_PASSWORD` → rejected "Not invited", no link; no user → rejected, no link; two users with the email → rejected, no link; `PreSignUp_AdminCreateUser` → returns event unchanged; email compared case-insensitively.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement; wire into `sst.config.ts` behind `googleSignin`.
- [ ] **Step 4:** Tests and `npx tsc --noEmit` in `infra/aws`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(infra): Google sign-in for staff who already signed in once`.

### Task 7: Spec correction and verification

**Files:**
- Modify: `docs/superpowers/specs/2026-12-10-console-aws-migration-design.md` (replace "Cognito machine client(s)" for product backends with "AWS IAM (see the access design)")

- [ ] **Step 1:** Edit the spec lines; `grep -n "machine client" docs/superpowers/specs/*.md` shows no remaining claim that products authenticate with Cognito machine clients.
- [ ] **Step 2:** Whole repo: `pnpm test`, `pnpm typecheck`, `pnpm lint`, console build, Go tests in both modules, `infra/aws` vitest + tsc. Expected: PASS.
- [ ] **Step 3:** Commit `docs: products reach platform-api over IAM, not Cognito machine clients`.

## After cutover (not in this plan)

Delete the Zitadel login client (`app/login` form, TOTP, IdP handoff, login throttle), `ZITADEL_*` config, the Zitadel parser and `IDENTITY_PROVIDER`; rewrite actors in the copied data (#686).
