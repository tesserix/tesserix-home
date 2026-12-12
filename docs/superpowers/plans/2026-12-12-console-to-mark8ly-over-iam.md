# Console → mark8ly over IAM (federation on AWS) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** platform-api calls mark8ly's platform-admin API again on AWS, so the console's mark8ly views work: email templates, tenants, KPIs, billing, audit, conversions, onboarding funnel, and the nightly ParityCheck.

**Architecture:** This mirrors mark8ly → platform-api (Plan 5).
- **Caller:** platform-api signs each federation request with SigV4, using its own role, against mark8ly's existing IAM-only `MarketplaceAdmin` function URL. mark8ly's account grants that one role through a cross-account resource policy.
- **Operator:** the operator's Cognito access token travels in `x-operator-token`, exactly as the console already sends it to platform-api.
- **mark8ly's check:**
  - the IAM caller must be platform-api's role;
  - the token must verify against the staff pool's JWKS;
  - operator and capability come from the token, not from headers anyone could set.
- **Machine reads:** a read with no operator (ParityCheck) is allowed only on an explicit list of GET routes.
- **HMAC:** never deployed on AWS. The HMAC code stays until a later cleanup removes it.

**Tech Stack:**
- Go (platform-api, mark8ly marketplace-api, mark8ly `packages/platformauth`), using `aws-sdk-go-v2` v4 signer and `coreos/go-oidc/v3`.
- SST v3 (`sst@4.17.2`) in both repos.

**Spec:** `docs/superpowers/specs/2026-12-10-platform-access-and-deploy-design.md` ("SigV4 + forwarded token … HMAC is never deployed on AWS", order step 8), and `docs/superpowers/specs/2026-12-10-console-aws-migration-design.md` ("platform-api → mark8ly admin API across accounts").

## Global Constraints

- **Accounts and region:** platform 916521377677; mark8ly prod 838547582458; region ap-south-1.
- **No shared secret** anywhere on this path. Unset `FEDERATION_<SLUG>[_<SVC>]_SECRET` is valid only with `_AUTH=iam`.
- **Staff pool:**
  - issuer `https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_HNHkFDM1t`
  - console client id `h9m4eev3qhsjr3kgamlv20aim`
  - token header `x-operator-token`
  - claims read: `sub`, `token_use=access`, `client_id`, `capabilities` (string array)
- **Pinned names:**
  - platform-api role `arn:aws:iam::916521377677:role/tesserix-platform-api`
  - mark8ly function `mark8ly-production-marketplace-admin`, giving ARN `arn:aws:lambda:ap-south-1:838547582458:function:mark8ly-production-marketplace-admin`
- **Resource-policy grants** carry the same conditions as Plan 5:
  - `lambda:InvokeFunctionUrl` with `functionUrlAuthType: "AWS_IAM"`;
  - `lambda:InvokeFunction` with `invokedViaFunctionUrl: true`.
- **Federation base URLs** (mark8ly admin function URL = `<u>`, no trailing slash):
  - service `marketplace-api`: `<u>/api/v1/platform`
  - service `platform-api`: `<u>/platform/api/v1/platform`
  - default service: `marketplace-api`
- **Declarations** (from the GKE values):
  - marketplace-api: entities `tenants,users`; endpoints `outbox,onboarding,billing,inbox,conversions,email-templates`
  - platform-api: endpoints `email-templates`
- **Machine GET allowlist** (no operator token): exactly `GET /admin/billing/entitlements`, recorded operator `service:tesserix-platform-api`.
- **Process:** production only; deploy via main and the existing workflows; no AI attribution in any git artefact.

## Review Focus

1. **Spoofed identity on the shared function.** mark8ly's own admin and storefront servers also call `MarketplaceAdmin` over IAM.
   - Their requests must never reach federation routes as an operator.
   - The IAM branch must match the exact platform-api role ARN, not merely "IAM-signed".
   - The `x-amzn-request-context` header must be trusted on the same conditions as `platform-auth/iam.go`.
2. **Capability escalation.** `X-Platform-Capability` names what the caller asks for. mark8ly must reject it when it isn't in the token's `capabilities`, so a forwarded token can't claim more than the operator holds.
3. **Expired or foreign tokens.** Each must answer 401 with no detail:
   - a token from another pool or client, or an id token (`token_use=id`);
   - an expired token.
4. **Path prefix on the platform half.** `/platform` is stripped before the router. Requests to `<u>/platform/api/v1/platform/admin/email-templates` must reach the email-templates handler (no HMAC path check remains to break).
5. **Machine path width.** A request with no token on any route other than the allowlisted GET (including writes) must be refused.

---

### Task 1: Pin platform-api's role name (tesserix-home)

**Files:** Modify `infra/aws/sst.config.ts` (the `PlatformApi` function), `infra/aws/README.md` (trust section).

**Interfaces:** Produces the role ARN `arn:aws:iam::916521377677:role/tesserix-platform-api`, which Task 3 names.

- [ ] **Step 1:** Name the role in the function's `transform.role`.
  - Set `args.name = "tesserix-platform-api"` (the log group is already pinned by `name`).
  - Confirm the role's policies stay attached: they are inline or attached by reference, not by name.
- [ ] **Step 2:** Add a test to `infra/aws/iam.test.ts` asserting `PLATFORM_API_ROLE_ARN` equals the pinned ARN. Export the constant from `infra/aws/iam.ts`.
- [ ] **Step 3:** Run `npx tsc --noEmit && npx vitest run` in `infra/aws`. Expected: pass.
- [ ] **Step 4:** Open the PR, merge it once green, and deploy production.
  - Approve only if the deploy log shows the role **replaced**, not the function.
  - Then check: `aws iam get-role --role-name tesserix-platform-api` (platform profile) exists.

### Task 2: mark8ly accepts IAM + operator token (mark8ly `packages/platformauth`)

**Files:**
- Create `packages/platformauth/iam.go`
- Create `packages/platformauth/iam_test.go`
- Modify `packages/platformauth/middleware.go` (`RequirePlatformAuth`)

**Interfaces:**
- Produces `type IAMConfig struct { CallerRoleARN, Issuer, ClientID string; MachineGETs []string }`.
- Produces `func NewIAMAuth(ctx context.Context, cfg IAMConfig) (*IAMAuth, error)`, built on `go-oidc` `NewRemoteKeySet(issuer+"/.well-known/jwks.json")`. Model it on tesserix `platform-auth/cognito.go`, `Parse`.
- Consumes the existing context keys `platform_operator_id` / `platform_capability` (middleware.go:18-19). Handlers are unchanged.

- [ ] **Step 1: Write failing tests** in `iam_test.go`, using an in-test RSA JWKS server and a fake `x-amzn-request-context`:

```go
func TestPlatformAPIRoleWithValidTokenIsAnOperator(t *testing.T)          // operator = sub, capability = header value
func TestOtherIAMRolesAreRefused(t *testing.T)                            // mark8ly admin-server role → 401
func TestCapabilityNotInTokenIsRefused(t *testing.T)                      // header "delete-tenant", claim lacks it → 403
func TestIdTokenOrOtherClientIsRefused(t *testing.T)                      // token_use=id, client_id=other → 401
func TestExpiredTokenIsRefused(t *testing.T)                              // → 401
func TestNoTokenOnlyOnAllowlistedGET(t *testing.T)                        // GET /admin/billing/entitlements → ok, operator "service:tesserix-platform-api"; POST same path → 401; GET /admin/tenants → 401
func TestHMACPathUnchangedWhenIAMAuthIsNil(t *testing.T)                  // existing vectors still pass
```

- [ ] **Step 2:** Run `go test ./packages/platformauth/...`. Expected: FAIL (`NewIAMAuth` undefined).
- [ ] **Step 3: Implement.**
  - `RequirePlatformAuth` takes an optional `*IAMAuth`. When it is non-nil and a request context is present, it uses the IAM branch.
  - The caller role comes from `requestContext.authorizer.iam.userArn`. Normalise `assumed-role/<name>/<session>` to the role ARN, and require an exact match with `CallerRoleARN`. Mirror tesserix `platform-auth/iam.go:14-29` for when the header is trusted.
  - With a token: verify it. The operator is `sub`. `X-Platform-Capability` must be present in `capabilities`.
  - Without a token: allow only `MachineGETs` (method + path after the mount prefix).
  - No nonce or timestamp checks on this branch: SigV4 carries its own 5-minute window.
  - Responses: 401/403 opaque, as the HMAC branch already does.
- [ ] **Step 4:** Run `go test ./packages/platformauth/...`. Expected: PASS.
- [ ] **Step 5:** Wire `NewIAMAuth` into both mounts:
  - `services/marketplace-api` (platformadmin at `/api/v1/platform`)
  - the in-process platform half (`internal/platform/server/main.go` around :435, email templates)

  Config comes from env:
  - `PLATFORM_FEDERATION_ROLE_ARN`
  - `PLATFORM_COGNITO_ISSUER`
  - `PLATFORM_COGNITO_CLIENT_ID`

  When `PLATFORM_FEDERATION_ROLE_ARN` is unset, the IAM branch is off and behaviour is exactly as today (503 without the HMAC secret).
- [ ] **Step 6:** Run `go test ./...` in `services/marketplace-api`. Expected: PASS. Commit: `feat(platformauth): accept platform-api over IAM with the operator's Cognito token`.

### Task 3: mark8ly infra grants platform-api (mark8ly `infra/aws/sst.config.ts`)

**Files:** Modify `infra/aws/sst.config.ts` and `docs/aws-migration.md`.

**Interfaces:** Consumes the Task 1 role ARN. Produces the function URL `<u>` (printed as a stack output) for Task 5.

- [ ] **Step 1:** Add `TESSERIX_FEDERATION = { callerRoleArn, issuer, clientId }` next to `TESSERIX_PLATFORM_API`, using the values from Global Constraints.
- [ ] **Step 2:** Pin the admin function: `name: \`mark8ly-${$app.stage}-marketplace-admin\`` in `api()` for the admin mode.
- [ ] **Step 3:** Production only:
  - Add two `aws.lambda.Permission`s (`TesserixPlatformApiUrl`, `TesserixPlatformApiInvoke`) on that function, with principal `callerRoleArn` and the Plan 5 conditions.
  - Set the three env vars from Task 2, Step 5 on the admin function.
  - Add a `marketplaceAdminUrl` stack output.
- [ ] **Step 4:** Run `npx tsc --noEmit` in `infra/aws`. Expected: clean. Commit: `feat(infra): let tesserix platform-api call the platform-admin API over IAM`.
- [ ] **Step 5:** Ship Tasks 2 and 3 as one PR. Merge it once green, deploy to development, then promote to production.
  - Check: `aws lambda get-policy --function-name mark8ly-production-marketplace-admin` (prod profile) shows both statements.
  - Check: an unsigned `curl <u>/api/v1/platform/admin/tenants` returns 403.

### Task 4: platform-api signs federation with SigV4 and forwards the token (tesserix-home `platform-api`)

**Files:**
- Create `platform-api/internal/platform/federation/sigv4.go`, ported from mark8ly `services/marketplace-api/internal/awssign/transport.go`: service `lambda`; skips `x-forwarded-*|forwarded|x-amzn-*`; sets `X-Amz-Content-Sha256`.
- Create `platform-api/internal/platform/federation/sigv4_test.go`.
- Modify:
  - `federation/registry.go`: `FEDERATION_<SLUG>[_<SVC>]_AUTH=hmac|iam`, default `hmac`; SECRET required only for hmac.
  - `federation/client.go`: `Operator` gains `Token string`; `sign()` is skipped for iam services, which set `X-Platform-Operator`, `X-Platform-Capability` and `x-operator-token` instead.
  - `cmd/server/main.go:152`: pass an `http.Client{Timeout: 8s, Transport: sigv4}` when any service is iam.
  - Every module call site that builds an `Operator` (audit, tenants, billing, emailtemplates, onboardingfunnel, conversions, entities, kpis, tenants lifecycle and reason codes, billing discount, announcement audience): fill `Token` from the request principal.

**Interfaces:** Consumes the principal's raw operator token. `platform-api/internal/platform/auth/middleware.go:52` already reads `OperatorTokenHeader`; store the raw token on the principal for this.

- [ ] **Step 1: Write failing tests:**

```go
func TestIAMServiceRequestIsSigV4SignedWithTheOperatorToken(t *testing.T) // Authorization starts "AWS4-HMAC-SHA256", signed headers include x-operator-token; no X-Platform-Signature
func TestHMACServiceUnchanged(t *testing.T)                               // testdata/vectors.json still pass
func TestIAMServiceNeedsNoSecret(t *testing.T)                            // LoadRegistry with _AUTH=iam and no SECRET → ok; _AUTH=hmac without SECRET → error
func TestOperatorTokenReachesFederationFromTheRequest(t *testing.T)       // handler-level: incoming x-operator-token → outgoing x-operator-token
```

- [ ] **Step 2:** Run `go test ./internal/platform/federation/... ./cmd/server/...`. Expected: FAIL.
- [ ] **Step 3:** Implement as listed under **Files**.
- [ ] **Step 4:** Run `go test -race ./...` in `platform-api` (Postgres 17 on `TESSERIX_TEST_DB_HOST`). Expected: PASS. Commit: `feat(federation): call mark8ly over SigV4 with the operator's token`.

### Task 5: Turn federation on (tesserix-home infra)

**Files:** Modify `infra/aws/sst.config.ts` (PlatformApi env and permissions, ParityCheck schedule), `infra/aws/iam.ts` and `iam.test.ts`, and `infra/aws/README.md`.

- [ ] **Step 1:** Add `MARK8LY_ADMIN = { functionArn, url }` to `iam.ts`, from Task 3's output. Test it the same way as `MARK8LY_PRODUCTION`.
- [ ] **Step 2:** On PlatformApi, add the identity policy `lambda:InvokeFunctionUrl` + `lambda:InvokeFunction` on `MARK8LY_ADMIN.functionArn`.
- [ ] **Step 3:** Set the federation env from Global Constraints:
  - `FEDERATION_PRODUCTS=mark8ly`
  - `FEDERATION_MARK8LY_SERVICES=marketplace-api,platform-api`
  - `FEDERATION_MARK8LY_DEFAULT_SERVICE=marketplace-api`
  - per service: `_BASE_URL`, `_AUTH=iam`, `_ENTITIES`, `_ENDPOINTS`
- [ ] **Step 4:** Set the ParityCheck schedule `enabled: true`. Update the comments at sst.config.ts:266 and :508 and README:104.
- [ ] **Step 5:** Run `npx tsc --noEmit && npx vitest run`. Expected: pass. Commit: `feat(infra): console → mark8ly federation over IAM, ParityCheck on`.
- [ ] **Step 6:** Ship Tasks 4 and 5 as one PR. Merge it once green and deploy production.

### Task 6: Verify end to end

- [ ] Console → **Email templates** lists templates from both mark8ly services. Opening one shows its body. (No edit or test-send unless asked.)
- [ ] Console → **Tenants** lists mark8ly stores, including The Bondi Store. The dashboard KPIs and the onboarding funnel load.
- [ ] Invoke ParityCheck by hand (`aws lambda invoke` on `tesserix-platform-production-ParityCheckFunction-*`). The newest `plan_catalog_parity_runs` row is `live` with no failed entitlement pass.
- [ ] mark8ly logs show the requests authenticated by the IAM branch with operator = your Cognito `sub`. platform-api logs show no federation errors.
- [ ] Update memory `console-aws-migration.md`: federation is on over IAM; HMAC removal is the remaining cleanup.
