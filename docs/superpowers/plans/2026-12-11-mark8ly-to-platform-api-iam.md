# mark8ly → platform-api over IAM (Plan 5) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring mark8ly's platform tickets, announcement banner, plan catalog and promo catalog back. mark8ly's own AWS roles call Tesserix platform-api's IAM-only function URL with SigV4, and the Zitadel machine tokens go away.

**Architecture:** Two repos, two PRs, deployed mark8ly first, because the platform side names mark8ly's roles in a Lambda resource policy and IAM rejects principals that don't exist yet.
- **mark8ly** pins stable names on the three roles that make these calls and grants each `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction` (via URL) on platform-api's function. Next.js signs through the existing `installSignedFetch`; the Go catalog clients sign with `aws-sdk-go-v2`'s v4 signer.
- **tesserix-home** pins platform-api's function name and lists the three roles in `IAM_PRINCIPALS`. Each role is a `service` scoped to product `mark8ly` with only the capabilities it uses. It adds a cross-account resource-policy grant per role, held to function-URL calls with `AWS_IAM` auth.

**Tech Stack:** SST v3 (Pulumi AWS), Go 1.26 (`aws-sdk-go-v2`), Next.js 16, `aws4fetch`.

**Spec:** `docs/superpowers/specs/2026-12-10-platform-access-and-deploy-design.md` (§1 "Product data access", §5 "Day 1 … needs only mark8ly → platform-api over IAM", Order of work step 6).

## Global Constraints

- No shared secrets for service-to-service auth on AWS. Zitadel client credentials are removed, not kept as a fallback.
- A SigV4-signed request carries no `Authorization: Bearer …`. The function URL reads `Authorization` as the signature.
- platform-api account `916521377677`, mark8ly production account `838547582458`, region `ap-south-1` for both.
- Pinned names (exact):
  - platform-api function: `tesserix-platform-api`
  - mark8ly roles: `mark8ly-production-admin-server` (Admin Next.js server), `mark8ly-production-marketplace-admin` (MarketplaceAdmin Lambda), `mark8ly-production-backend-task` (Backend ECS task role)
- Capabilities, exactly the strings in `packages/platform-auth/src/capabilities.ts`:
  - admin-server: `product-support`, `read-announcements`
  - marketplace-admin and backend-task: `read-plan-catalog`, `read-promo-catalog`
- Every principal has `product: "mark8ly"`. `PRODUCT_SCOPE_PRODUCTS=mark8ly`.
- Production only. mark8ly `development` keeps `NEXT_PUBLIC_PLATFORM_SUPPORT_ENABLED=false` and no catalog URLs. There is no platform dev stage.
- No AI attribution in commits or PRs.

## Review Focus

1. **A mark8ly role scoped to mark8ly but naming no tenant on a ticket read.** It must be refused (existing `Scope.ForTenant`). Keep a test that sends the call signed and without `tenant_id`.
2. **A Bearer header left on a signed call.** The function URL returns 403 `IncompleteSignature`. Grep both apps and Go for `getPlatformToken` and `Authorization: \`Bearer` after Task M2.
3. **Resource-policy grant without the URL conditions.** A mark8ly role could then send a hand-made function-URL event through `Invoke` and claim another caller. Assert both conditions in the `iam.test.ts` snapshot.
4. **`PRODUCT_SCOPE_PRODUCTS=mark8ly` with only IAM subjects.** Today this refuses to boot (Task P1 fixes it). A declared product with no subject from either source must still refuse.
5. **Catalog response shape drift.** platform-api `/v1/plan-catalog` must decode with mark8ly's `consolecatalog` types. Test against a recorded platform-api response, not a hand-written one.

---

## tesserix-home (branch `mark8ly-iam`, one PR)

### Task P1: Product scope declared by IAM subjects alone

**Files:**
- Modify: `platform-api/internal/platform/productscope/registry.go`
- Modify: `platform-api/internal/platform/config/config.go:217-237`
- Test: `platform-api/internal/platform/productscope/registry_test.go`, `platform-api/internal/platform/config/config_test.go`

**Interfaces:**
- `LoadRegistry(getenv)` keeps the declared slugs on the registry and no longer refuses an empty `PRODUCT_SCOPE_<SLUG>_SUBJECTS`.
- `(*Registry).HasProduct(slug)` answers from the declared set.
- New `(*Registry).Validate() error` refuses any declared product with zero subjects, with the message naming `PRODUCT_SCOPE_<SLUG>_SUBJECTS` and `IAM_PRINCIPALS`.
- `WithSubjects` carries the declared set over.
- `config.Load` calls `Validate()` once, after IAM subjects are merged (or after `LoadRegistry` when `IAM_PRINCIPALS` is unset).

- [ ] Tests first:
  - `TestDeclaredProductWithOnlyIAMSubjectsBoots`: declared `mark8ly`, no `_SUBJECTS`, then `WithSubjects({"iam:arn…":"mark8ly"})`; `Validate()` is nil and `ProductFor` returns `mark8ly`.
  - `TestDeclaredProductWithNoSubjectsRefuses`: `Validate()` errors and the message contains `PRODUCT_SCOPE_MARK8LY_SUBJECTS`.
  - config test: `PRODUCT_SCOPE_PRODUCTS=mark8ly` plus an `IAM_PRINCIPALS` service entry with `product:"mark8ly"` loads.
  - The existing "declared but empty" test moves to `Validate`.
- [ ] Implement; `cd platform-api && go test ./internal/platform/... ./cmd/...` passes.
- [ ] Commit `feat(platform-api): a product may be declared by its IAM roles alone`.

### Task P2: Pinned function name, mark8ly principals and cross-account grants

**Files:**
- Modify: `infra/aws/sst.config.ts` (PlatformApi function, `IAM_PRINCIPALS`, new grants, ParityCheck schedule)
- Modify: `infra/aws/iam.ts` (add `crossAccountUrlGrants`), `infra/aws/iam.test.ts`
- Modify: `infra/aws/README.md`

**Interfaces:**
- `export const MARK8LY_PRODUCTION = { account: "838547582458", roles: { adminServer: "mark8ly-production-admin-server", marketplaceAdmin: "mark8ly-production-marketplace-admin", backendTask: "mark8ly-production-backend-task" } }` in `iam.ts`.
- `export function accountRoleArn(account: string, name: string): string` (not `roleArn`: sst.config.ts already has a local of that name)
- `export function crossAccountUrlGrants(roleArn: string): { action: string; principal: string; functionUrlAuthType?: "AWS_IAM"; invokedViaFunctionUrl?: true }[]` returns two entries:
  - `lambda:InvokeFunctionUrl` with `functionUrlAuthType: "AWS_IAM"`;
  - `lambda:InvokeFunction` with `invokedViaFunctionUrl: true`.
  - Both use the role ARN as principal.

- [ ] Tests first in `iam.test.ts`:
  - `crossAccountUrlGrants` returns exactly the two entries with both conditions.
  - `iamPrincipals` accepts the three mark8ly role ARNs with `{kind:"service", capabilities:[…], product:"mark8ly"}`.
- [ ] PlatformApi: SST's own `name: "tesserix-platform-api"` argument (it also names the log group; a `transform` would not).
  - Env: `PRODUCT_SCOPE_PRODUCTS: "mark8ly"`.
  - Add the three entries to `IAM_PRINCIPALS` with the capabilities from Global Constraints. Remove the comment at sst.config.ts:527-529 that said scoping stays off.
- [ ] One `aws.lambda.Permission` per (role, grant): name `Mark8ly<Role><Action>`, `function: platformApi.name`, plus the fields from `crossAccountUrlGrants`.
- [ ] ParityCheck stays **disabled**. Its entitlement pass asks mark8ly through platform-api (console → mark8ly federation, after cutover). Update its comment to say so.
- [ ] README:
  - Replace "Exactly three roles may call it … add no event source, resource-policy grant" with the five same-account callers' identity policies plus the three mark8ly roles' resource-policy grants (both conditions), and the reason they are cross-account.
  - Replace line 96 (scoping off) with what is on.
  - Add to the smoke list:
    - from the mark8ly admin, the platform support page lists tickets;
    - the banner shows an active announcement;
    - `marketplace-api` logs `consolecatalog: … resolve from the console catalog`.
- [ ] `cd infra/aws && npx tsc --noEmit && npx vitest run` passes.
- [ ] Commit `feat(infra): mark8ly production roles call platform-api over IAM`.

## mark8ly (repo `../mark8ly`, branch `tesserix-platform-iam`, one PR, merged and deployed before tesserix-home's)

### Task M1: Pinned role names and invoke permission

**Files:** Modify `infra/aws/sst.config.ts`, `infra/aws/README.md`, `docs/aws-migration.md`.

- [ ] Constants:
  - `TESSERIX_PLATFORM_API = { functionArn: "arn:aws:lambda:ap-south-1:916521377677:function:tesserix-platform-api", url: "<filled after the first platform deploy>" }`.
  - The URL is not secret. Production only. Until the URL is known, use an empty string, which keeps the features off (next step).
- [ ] Production only, pin role names through SST transforms:
  - Admin `Nextjs` server function role `mark8ly-production-admin-server`;
  - `MarketplaceAdmin` function role `mark8ly-production-marketplace-admin`;
  - `Backend` service `taskRole` `mark8ly-production-backend-task`.
  - Verify each with `sst diff --stage production`: a role replacement, nothing else replaced.
- [ ] `tesserixInvoke` permission `{actions:["lambda:InvokeFunctionUrl","lambda:InvokeFunction"], resources:[functionArn]}` (same shape as `invokeApis`, :708) on those three, production only.
- [ ] When `prod && url`:
  - Admin site gets `TESSERIX_PLATFORM_API_URL=url`, the URL host appended to its `API_SIGV4_HOSTS`, and `NEXT_PUBLIC_PLATFORM_SUPPORT_ENABLED="true"`.
  - MarketplaceAdmin and the Backend workers container get `CONSOLE_CATALOG_URL=${url}/v1/plan-catalog`, `CONSOLE_PROMO_CATALOG_URL=${url}/v1/promo-catalog` and `CONSOLE_CATALOG_MODE=live`.
- [ ] `docs/aws-migration.md:44`: the console catalog is no longer "dropped". Say it is read from platform-api over IAM.
- [ ] Commit `feat(infra): production roles that call Tesserix platform-api over IAM`.

### Task M2: Next.js calls signed, Zitadel token removed

**Files:**
- Modify: `apps/admin/lib/api/tesserix.ts`, `apps/admin/app/api/platform-announcements/route.ts` and its test
- Delete: `apps/admin/lib/api/platform-token.ts` and its tests
- Modify: `apps/admin/.env.example`

- [ ] `platformHeaders()` returns only `Content-Type`; the announcements fetch sends no headers.
- [ ] `PLATFORM_API_URL` has no default. Unset means the support feature is off (the config flag already gates the pages).
- [ ] Rewrite the comments that explain the GKE ClusterIP and Bearer: the call is signed by `installSignedFetch` because the host is in `API_SIGV4_HOSTS`.
- [ ] Tests:
  - the announcements route sends no `Authorization` header;
  - the tickets client sends no `Authorization` header;
  - existing envelope tests still pass.
- [ ] `grep -rn "getPlatformToken\|TESSERIX_PLATFORM_OIDC" apps packages` finds nothing.
- [ ] `pnpm --filter admin test && pnpm --filter admin typecheck` pass.
- [ ] Commit `feat(admin): platform tickets and banner over IAM, no Zitadel token`.

### Task M3: Go catalog clients signed with SigV4

**Files:**
- Modify: `services/marketplace-api/internal/billing/consolecatalog/client.go`, `.../consolepromo/client.go` and their tests
- Modify: `services/marketplace-api/pkg/config/config.go:138-180`, `cmd/gencatalog`
- Create: `services/marketplace-api/internal/awssign/transport.go` and its test

**Interfaces:**
- `awssign.NewTransport(base http.RoundTripper, creds aws.CredentialsProvider, region string) http.RoundTripper` signs every request for service `lambda`:
  - body hashed (`x-amz-content-sha256` set);
  - headers matching `^(x-forwarded-.*|forwarded|x-amzn-.*)$` excluded from signing, same as the TS `UNSIGNED` list.
- Clients take an `*http.Client` built with it, from `config.LoadDefaultConfig`.

- [ ] Tests first:
  - `awssign`: a request through the transport carries `Authorization: AWS4-HMAC-SHA256 … /ap-south-1/lambda/aws4_request` and `x-amz-content-sha256`, and no Bearer.
  - consolecatalog: `Configured()` is true with only `CatalogURL`. Decode `testdata/platform-api-plan-catalog.json`, recorded from platform-api's catalog handler test output (`platform-api/internal/modules/catalog`), and assert the same plan amounts as today's fixture.
  - Same for promo with `testdata/platform-api-promo-catalog.json`.
- [ ] Remove `TokenURL`, `ClientID`, `ClientSecret`, `Scope` and the `client_credentials` grant, from both clients and from config (`CONSOLE_CATALOG_TOKEN_URL`, `_CLIENT_ID`, `_CLIENT_SECRET`, `_SCOPE`) and `gencatalog`.
- [ ] Mode goes in the query as `?mode=test|live`, matching platform-api's catalog routes.
- [ ] If platform-api's response differs from the old console shape, adapt mark8ly's decoder, not platform-api: the platform owns the contract.
- [ ] `cd services/marketplace-api && go test ./... && go vet ./...` pass.
- [ ] Commit `feat(marketplace-api): console catalogs read from platform-api over IAM`.

## Rollout (after both PRs merge)

1. mark8ly deploys production. The roles are pinned and the URL is still empty, so the features stay off.
2. tesserix-home deploy (needs Plan 4's SSM parameters): pinned function, mark8ly grants, scoping on.
3. Put platform-api's function URL into mark8ly's `TESSERIX_PLATFORM_API.url` (one-line PR) and deploy mark8ly. Tickets, banner and catalogs come back.
4. Run the README smoke list.
