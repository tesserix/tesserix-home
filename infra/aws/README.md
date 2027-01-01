# infra/aws: Tesserix platform SST app

The `tesserix-platform` SST app for the platform AWS account (916521377677, ap-south-1). It holds:

- the invite-only Cognito user pool that signs Tesserix staff into the console (below);
- **platform-api** on Lambda (Go, Lambda Web Adapter) behind an IAM-only function URL;
- the **console** and the **marketing site** (`apps/web`) on OpenNext (`sst.aws.Nextjs`, CloudFront);
- **Migrate**, the Lambda that creates the database and role and applies the migrations;
- **ParityCheck**, the nightly plan-catalog parity check (02:15 UTC, as the GKE CronJob; schedule enabled while `MARK8LY_ADMIN.url` is set in `iam.ts`, which also turns federation on);
- the **`tesserix-platform` event bus**, which mark8ly production (838547582458) may put events on. No rules yet.

The console is served on `console.tesserix.app` and the site on `tesserix.app` and `www.tesserix.app` (the same site, as on GKE), by their CloudFront distributions; the CloudFront URLs keep working. The `tesserix.app` zone is on Cloudflare: the deploy creates the ACM certificates (us-east-1), the validation records and the CNAMEs, DNS-only (not proxied). SST's Cloudflare DNS has no `override` option (that exists only for Route 53), so the old GKE records for `tesserix.app`, `www` and `console` must be deleted in Cloudflare before the first deploy, or it fails with "record already exists". platform-api stays on its function URL.

The staff pool:

- Pool `StaffPool`: email as username, no self-signup (admin-create only), TOTP MFA required, password policy 12+ with all character classes, temporary passwords valid 3 days, feature plan ESSENTIALS.
- Group `super-admin`: members get every capability except `kill-switch`.
- Group `kill-switch`: Mahesh and Samyak only; the one grant of `kill-switch` (Billing's switches).
- Pre-token-generation Lambda (V2, `functions/pre-token.ts`): puts `capabilities` and `super_admin` in the access token.
- Client `Console`: authorization-code flow with a secret, refresh tokens only (no direct SRP sign-in); access and ID tokens 15 minutes, refresh 12 hours.
- Managed login (Cognito hosted sign-in) at the domain below, default branding.

## One-time setup

Do these in order. Step 1 must be finished before step 2: the deploy runs on the next push to `main` once the variable is set, and GitHub creates a missing environment on first use with no protection, so `production` would deploy without approval.

1. In the GitHub repo create the `production` environment with a required reviewer, so a deploy waits for approval, and restrict its deployment branches to `main` (done 2026-12-10).
2. tesserix/aws-foundation PR #7 (applied 2026-12-10) adds this repo's `production` environment to the trust of the platform deploy role, `arn:aws:iam::916521377677:role/github-deploy` (aws-foundation module `github_platform`, role name `github-deploy`, AdministratorAccess).
3. Then set the repository variable `AWS_PLATFORM_DEPLOY_ROLE_ARN` to `arn:aws:iam::916521377677:role/github-deploy`. Until it is set, both deploy jobs are skipped.

## Before the first platform deploy

### SSM parameters

Create every one of these before the first deploy, as SecureStrings in ap-south-1. A missing one stops the Lambda that reads it at start-up (the console and the site answer 500, platform-api does not start), and Migrate fails the deploy job without `db/app-password`. Pipe values in through stdin so they stay out of shell history:

```sh
put() { aws ssm put-parameter --region ap-south-1 --type SecureString --name "/tesserix-platform/production/$1" --value file:///dev/stdin; }
openssl rand -base64 24 | tr -d '\n' | put console/session-encrypt-key
```

| Parameter (`/tesserix-platform/production/…`) | Read by | Value |
| --- | --- | --- |
| `db/app-password` | Migrate (sets it on `tesserix_app`), platform-api, console, ParityCheck | New: `openssl rand -hex 32`. Migrate sets the role's password from it on every run, so rotating is: update the parameter, deploy. |
| `crm/erasure-hash-key` | platform-api, console | **Copy, byte for byte**, the GKE console's key (OpenBao `console/app/console-crm-erasure-hash-key`). A different key cannot recognise addresses already erased, and site intake answers 500 once any erasure exists without the key. Do not add a trailing newline. |
| `console/session-encrypt-key` | console | New, exactly 32 characters: `openssl rand -base64 24 \| tr -d '\n'`. Sessions are not shared with GKE. |
| `console/operator-token-encrypt-key` | console | New, any length (the console SHA-256s it into the AES-256 key, `lib/auth/operator-token-store.ts`): `openssl rand -base64 32 \| tr -d '\n'`. Changing it later only makes operators sign in again for platform-api access. |
| `console/login-throttle-hash-key` | console | New: `openssl rand -base64 32 \| tr -d '\n'` (the HMAC key of the sign-in throttle; GKE has its own). |
| `console/cognito-client-secret` | console | The staff pool's console client secret, from `aws cognito-idp describe-user-pool-client` (see "Outputs" below). |
| `stripe/restricted-read-key-test`, `stripe/restricted-read-key-live` | console, ParityCheck | Copy from OpenBao `console/app/console-stripe-restricted-read-key-test` / `-live` (read-only restricted keys). |
| `stripe/write-key-test` | console | Copy from OpenBao `console/app/console-stripe-write-key-test`. `stripe/write-key-live` is added at cutover (Plan 6), not before: until then this console's database is not the real one (see "First deploy"), and its live Stripe write paths refuse with `StripeWriteUnavailableError`. |
| `github/dev-runtime-token` | console | A fine-grained GitHub token, resource owner `tesserix`, repository `tesserix/mark8ly` only, permission **Actions: read and write** and nothing else. The Maintenance page's Development tab uses it to start, stop and list mark8ly's "Development start / stop" workflow. Create it before the deploy that adds it: the console fails closed without it. |
| `site/turnstile-secret-key` | site | The Turnstile widget's secret key (see "Turnstile" below). |
| `site/form-secret` | site | New: `openssl rand -base64 32 \| tr -d '\n'` (signs the forms' fill-time stamp). |
| `site/cms-webhook-secret` | site | Copy from OpenBao `tesserix-cms/app/tesserix-cms-tesserix-webhook-secret` (the CMS sends it on `POST /api/revalidate`). |
| `site/posthog-key` | site | The PostHog project key the GKE site uses (`POSTHOG_KEY`). Optional (`?` in `SSM_ENV`): missing, the site runs without analytics instead of failing. |

The stack writes the String parameters `platform-api/url`, `console/url`, `console/redirect-uri` and `site/url` itself, and the apps read them (with `staff/console-client-id`) through `SSM_ENV` at start-up rather than as env: that is what lets one deploy create the distributions and the apps that need their URLs. A cold start before a parameter exists fails closed, and the next request reads again.

### Turnstile

1. In Cloudflare, create a Turnstile widget (Managed). Allowed hostnames: `tesserix.app`, `www.tesserix.app` and the site's CloudFront host (`<id>.cloudfront.net`, from `/tesserix-platform/production/site/url` after the first deploy; add it then).
2. Secret key → `site/turnstile-secret-key` (above).
3. Site key → the GitHub repository variable `NEXT_PUBLIC_TURNSTILE_SITE_KEY`. The deploy passes it to the site's build, which inlines it into the forms; the deploy refuses to run without it (export it for a deploy by hand).

### First deploy

One deploy creates everything. Migrate runs inside `sst deploy` (the `MigrateRun` invocation), before any app function takes new code; a failed migration fails the deploy, and the app functions keep their previous code. Then add the site's CloudFront host (`/tesserix-platform/production/site/url`) to the Turnstile widget's hostnames: until then the site's forms are refused by Turnstile.

Until cutover (Plan 6) the AWS database is **throwaway**: it holds migrations and seed rows, no real data, and the Plan 6 copy replaces it. Anything created on the AWS console or site before then is discarded, and the AWS console has no live Stripe write key.

### First deploy smoke test

- Forged identity: from the console's server role, send a SigV4-signed request to platform-api with a hand-set `x-amzn-request-context` naming another role (e.g. the site's). platform-api must see the console's own identity, not the forged one (the Lambda Web Adapter builds the header from the invoke event).
- Unsigned: `curl -i <platform-api url>/health` answers 403.
- Turnstile: `curl -i -X POST <site url>/api/contact -H 'content-type: application/json' -d '{}'` without a Turnstile token answers 400.
- Logs: in CloudWatch, search the Migrate and platform-api log groups for the values of `db/app-password` and `crm/erasure-hash-key` (and the RDS admin password); none may appear.

### Testing on the CloudFront URLs

- Console: open the console URL, sign in with a staff account (password, then TOTP). Check CRM and audit load (database) and a page that calls platform-api (e.g. tickets).
- Site: open the site URL, send the contact form and join a product waitlist; each should succeed and appear in the console's CRM. `GET <site>/api/form-stamp` must answer with `cache-control: no-store` and a new stamp each time (no `x-cache: Hit from cloudfront`).
- platform-api is not reachable without SigV4 from one of the roles below: `curl <platform-api url>/health` answers 403.
- ParityCheck: its schedule is created **disabled** whenever `MARK8LY_ADMIN.url` is empty in `iam.ts` (the entitlement pass needs federation into mark8ly, which that also turns on). To try it, `aws lambda invoke --function-name <ParityCheck function> /tmp/parity.json` and look for today's rows in `plan_catalog_parity_runs`; each invocation writes a row per pair, so do it once a day at most.

- mark8ly (once its production stack has platform-api's URL): in the mark8ly admin, the platform support pages list and open tickets and a reply posts as the merchant; an active announcement shows in the banner; `marketplace-api` logs `consolecatalog: platform-admin billing amounts resolve from the console catalog`. platform-api's logs show the `iam:arn:aws:iam::838547582458:role/mark8ly-production-…` subjects. A ticket read that names no `tenant_id` is refused.

The custom domains are on these distributions (see the top of this file). `console/url`, `site/url` and `console/redirect-uri` hold the custom domains, and the Cognito client lists the CloudFront URL as a second callback and logout entry. The site's origin check reads `site/url` at runtime, so it follows.

### Website contacts and marketing

Contact and waitlist submissions from the site are recorded with lawful basis **consent**, for replying to that person about what they asked. That is not marketing consent: outbound marketing must not treat these contacts as opted in.

## How the pieces trust each other

- platform-api's function URL is IAM-only, and is pinned as function `tesserix-platform-api` so its ARN is known in mark8ly's account. Six roles may call it. Every grant covers `lambda:InvokeFunctionUrl` (URL auth type `AWS_IAM`) and `lambda:InvokeFunction`, the latter only via the function URL (`lambda:InvokedViaFunctionUrl`).
  - Its IAM role is likewise pinned, as `tesserix-platform-api` (`PLATFORM_API_ROLE_ARN`), because mark8ly's account grants it by ARN; renaming it replaces the role.
  - In this account, through identity policies: the console's server (`operator-proxy`: it forwards the signed-in operator's Cognito token in `x-operator-token`), the site's server (service, `site-intake`) and ParityCheck (service, `read-entitlements`).
  - mark8ly production (838547582458), through this function's resource policy, because those roles are in another account. Each is a service scoped to product `mark8ly` (`PRODUCT_SCOPE_PRODUCTS=mark8ly`):
    - `mark8ly-production-admin-server` (`product-support`, `read-announcements`);
    - `mark8ly-production-marketplace-admin` and `mark8ly-production-backend-task` (`read-plan-catalog`, `read-promo-catalog`).
    - mark8ly pins those names. Its stack must deploy them before this one, because a resource policy refuses a principal that doesn't exist.
  - `IAM_PRINCIPALS` is built from these ARNs. platform-api trusts the caller identity in the request context only because nothing else can invoke it (see `platform-auth/iam.go`). Add no event source, no other front, and no grant without both conditions. Any principal with an unconditioned `lambda:InvokeFunction` on it (today only account admins, the `github-deploy` role included) can invoke it with a made-up function-URL event and act as any service role, though never as an operator, which still needs a real Cognito token.
- The console and platform-api run in the private subnets with the `tesserix` Postgres client group (`/platform/postgres/clients/tesserix/security-group-id`), and so does ParityCheck. The site is not in the VPC.
- The console's and the site's server functions only accept their own CloudFront distribution (`protection: "oac-with-edge-signing"`): their function URLs are IAM-only and a Lambda@Edge function in **us-east-1** signs each request at the edge. Request bodies are capped at 1 MB there; the console's largest (a CRM import of up to 500 rows through a server action) is already held to 1 MB by Next's server-action limit. The signing also replaces the request's `Authorization` header, so `Authorization` headers from browsers and other clients never reach the console on AWS: its Bearer paths (`/api/v1/plan-catalog`, `/api/v1/promo-catalog`, the mobile session) work only on GKE. On AWS, machine and mobile callers use platform-api (mark8ly reads `/v1/plan-catalog` and `/v1/promo-catalog` there from Plan 5), and those console routes go in Plan 6. Removing the stack takes 5 to 10 minutes longer while AWS deletes the edge replicas.
- The console's distribution uses the platform edge ACL (`/platform/waf/cloudfront-web-acl-arn`). The site's has its own (`tesserix-site-production`, us-east-1): `POST` to `/api/contact` and `/api/waitlist` is limited to 100 per 5 minutes per IP and blocked above that; the AWS IP reputation, known bad inputs and common rule sets only count for now. After a week or so of sampled requests without false positives, switch them to blocking (remove their `overrideAction: { count: {} }`).
- Federation into mark8ly (platform-api's `FEDERATION_*`, and the ParityCheck schedule, whose entitlement pass asks mark8ly through platform-api) is gated on `MARK8LY_ADMIN.url` in `iam.ts`. It is set to mark8ly's generated production admin function name and URL (no trailing slash); if mark8ly ever replaces that function, both change and must be copied into `iam.ts`. The invoke policy on that function's ARN is granted regardless.

## Deploy

There is one stage, `production` (a staff-only pool with a handful of users; a separate dev stage can be added later in the development account if needed). The `Deploy (AWS platform)` workflow follows both `CI` and `Platform API` on `main`: whenever either finishes, it deploys the newest commit on `main` that started a run of either, provided the latest run of each workflow for that commit or its ancestors succeeded (`scripts/deploy-gate.mjs`). A commit that is already deployed (`/tesserix-platform/production/deployed-sha`, a String parameter the workflow writes) is skipped, unless the workflow is run by hand. It waits for the reviewer's approval; Migrate runs inside `sst deploy`. By hand (needs Go for platform-api and Migrate):

```sh
pnpm install --frozen-lockfile
pnpm --filter './packages/*' build          # the Lambdas and the console bundle their dist
cd infra/aws
CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_DEFAULT_ACCOUNT_ID=6fe6e1aa18c221b529ce76c9631ba4e0 NEXT_PUBLIC_TURNSTILE_SITE_KEY=<site key> npx sst deploy --stage production
```

The deploy needs `CLOUDFLARE_API_TOKEN` (the GitHub secret of that name; a Cloudflare API token with DNS edit and Zone read on `tesserix.app`; the workflow names the account in `CLOUDFLARE_DEFAULT_ACCOUNT_ID`, since a zone-scoped token cannot read it) for the custom domains' DNS records. Outside the stack, by hand: add `www.tesserix.app` to the Turnstile widget's hostnames, point any Stripe webhook endpoint (and other third-party callbacks) at the new hosts' certificates only if their URLs change, and expect the first deploy to take a few minutes longer while ACM validates.

Migrate re-runs on a deploy when its binary (which embeds the migrations) or the version of `db/app-password` changes. To run it again otherwise:

```sh
aws lambda invoke --function-name "$(aws ssm get-parameter --name /tesserix-platform/production/migrate/function-name --query Parameter.Value --output text)" --cli-read-timeout 330 /tmp/migrate.json
```

Check: `npx sst install --stage production && npx tsc --noEmit && npx vitest run` (CI runs the same; `sst install` needs no AWS credentials, `--stage` only satisfies the stage check).

Renaming `StaffPool` or `StaffDomain`, or changing `usernames`, replaces the pool and loses every user.

## Outputs

sst 4 has no `sst output` command. The deploy log prints them, and every one is also published as an SSM String parameter, `/tesserix-platform/<stage>/staff/<name>` with `<name>` one of `pool-id`, `pool-arn`, `console-client-id`, `issuer`, `managed-login-domain`:

```sh
aws ssm get-parameter --name /tesserix-platform/production/staff/pool-id --query Parameter.Value --output text
```

The platform stack reads these parameters. Do not rename them.

The platform outputs are published the same way, as `/tesserix-platform/<stage>/<name>` with `<name>` one of `platform-api/url` (no trailing slash), `console/url`, `console/redirect-uri`, `site/url`, `event-bus/arn`, `migrate/function-name`.

| Output | Feeds |
| --- | --- |
| `issuer` | console `COGNITO_ISSUER`, platform-api `COGNITO_ISSUER` |
| `consoleClientId` | console `COGNITO_CLIENT_ID`, platform-api `COGNITO_CONSOLE_CLIENT_ID` |
| `managedLoginDomain` | console `COGNITO_DOMAIN` |
| `staffPoolId` | `invite-staff.sh`, IAM policies |
| `staffPoolArn` | IAM policies that administer the pool |

The client secret is not an SST output. Read it with:

```sh
aws cognito-idp describe-user-pool-client --user-pool-id <staffPoolId> --client-id <consoleClientId> \
  --region ap-south-1 --query UserPoolClient.ClientSecret --output text
```

Store it as the SecureString `console/cognito-client-secret` (see "SSM parameters").

Console settings: `IDENTITY_PROVIDER=cognito`, `COGNITO_ISSUER`, `COGNITO_DOMAIN`, `COGNITO_CLIENT_ID`, `COGNITO_CLIENT_SECRET`, `COGNITO_REDIRECT_URI` (`<console origin>/auth/callback`).
platform-api settings: `COGNITO_ISSUER`, `COGNITO_CONSOLE_CLIENT_ID`.

## Inviting staff

```sh
infra/aws/scripts/invite-staff.sh production mahesh@example.com --super-admin
```

The script reads the pool id from the SSM parameter `/tesserix-platform/<stage>/staff/pool-id` (or take `--pool-id`), asks `y/N`, creates the user with a verified email and Cognito emails a temporary password, valid 3 days. Without `--super-admin` the user gets no capabilities. Needs AWS credentials for the account. Invite Mahesh and Sam as super admins on `production`.

Cognito's default email sender is capped at about 50 emails a day, which is plenty for staff invites.

First sign-in: open the console, sign in with the email and temporary password, set a new password (12+ characters), then enrol an authenticator app for TOTP.

## Google sign-in (optional, off by default)

Staff who already exist and have finished their first sign-in (status `CONFIRMED`, TOTP enrolled) can sign in with Google. A pre-sign-up Lambda (`functions/pre-sign-up.ts`) links the Google identity to that user and rejects every other Google sign-up, so Google cannot create accounts. A Google sign-in does not ask for the Cognito TOTP; Google's own 2-step verification applies. Linking also needs Google to report the email as verified and the user to have TOTP enrolled. The invite script lowercases emails; the lookup queries the lowercased email.

1. In Google Cloud, create an OAuth client (type Web application). Authorised redirect URI: `<managed-login-domain>/oauth2/idpresponse`, where the domain is the SSM parameter `/tesserix-platform/<stage>/staff/managed-login-domain` (for example `https://tesserix-staff-production.auth.ap-south-1.amazoncognito.com`).
2. Store the client id and secret before turning the flag on (a missing parameter fails the deploy):
   ```sh
   aws ssm put-parameter --name /tesserix-platform/<stage>/google/client-id --type SecureString --value <id>
   aws ssm put-parameter --name /tesserix-platform/<stage>/google/client-secret --type SecureString --value <secret>
   ```
3. Set the stage to `true` in `GOOGLE_SIGNIN` in `sst.config.ts` and deploy. The flag adds the Google provider, lists `Google` on the console client and attaches the pre-sign-up trigger. With it off, none of those exist.

The first Google sign-in for a staff member links the account and then shows Cognito's error page once (the pre-sign-up trigger links the identity and refuses to create a second user). Sign in with Google again: the second attempt works, and later ones go straight through.

## Billing switches

The Billing page's switches, what each touches, and where its state lives. Every switch and Restore records a row in `billing_switches` (who, when, why) and an audit entry.

| Switch | YES Hospital (clients account) | mark8ly |
|---|---|---|
| Cut AI | its caller on the agentgateway denylist (SSM) | its caller on the denylist |
| Offline | key `tesserix:offline` = `1` in the site's CloudFront KeyValueStore; the viewer-request function serves a 503 page | maintenance on for storefront, admin and onboarding |
| Stop spend | Offline, plus reserved concurrency 0 on the functions tagged `sst:app=yes-hospital` except the revalidation seeder | development only: Offline, plus mark8ly's dev-runtime workflow `stop` (its own snapshot in SSM) |

Offline and Bring back online reach most CloudFront edges in about 20 s and all of them within about a minute (YES Hospital, 2027-01-01): allow a minute before checking from outside, and expect a mix of old and new answers until then.

A deploy resets a stopped app's reserved concurrency while the page keeps saying Stopped: on YES Hospital (2027-01-01) the first deploy after Stop spend left 0, the second reset every function to unreserved. The Offline key survives deploys, so visitors still see the offline page. YES Hospital's deploy now refuses while its server function is at 0 (yes-hospital#13): restore from this page first.

Stop spend saves each function's previous reserved concurrency in the row's `saved_state` before changing anything, and each step's outcome in `steps`. Restore puts every saved value back, so it can be retried. The console reaches the clients account through the `tesserix-console-switch` role (aws-foundation `security/clients/console-switch.tf`).

**By hand, if the console is down** (profile `tesserix-clients`):

```sh
# Bring YES Hospital back online
aws cloudfront-keyvaluestore describe-key-value-store --kvs-arn <arn>   # note the ETag
aws cloudfront-keyvaluestore delete-key --kvs-arn <arn> --key tesserix:offline --if-match <etag>
# Resume its spend: for each function in the row's saved_state
aws lambda delete-function-concurrency --function-name <name> --region ap-south-1        # saved reserved: null
aws lambda put-function-concurrency --function-name <name> --reserved-concurrent-executions <n> --region ap-south-1
```

Then mark the rows restored (`UPDATE billing_switches SET restored_at = now(), restored_by = '<you>', restore_reason = '<why>' WHERE app_id = '<id>' AND restored_at IS NULL`), or the page keeps showing them on.

## Cutover from Zitadel

Sessions minted under Zitadel stay valid for up to 7 days after `IDENTITY_PROVIDER=cognito` is set. Rotate the console session signing key at cutover to end them.
