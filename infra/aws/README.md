# infra/aws: Tesserix platform SST app

The `tesserix-platform` SST app for the platform AWS account (916521377677, ap-south-1).
Today it holds one thing: the invite-only Cognito user pool that signs Tesserix staff into the console.

- Pool `StaffPool`: email as username, no self-signup (admin-create only), TOTP MFA required, password policy 12+ with all character classes, temporary passwords valid 3 days, feature plan ESSENTIALS.
- Group `super-admin`: members get every capability.
- Pre-token-generation Lambda (V2, `functions/pre-token.ts`): puts `capabilities` and `super_admin` in the access token.
- Client `Console`: authorization-code flow with a secret, refresh tokens only (no direct SRP sign-in); access and ID tokens 15 minutes, refresh 12 hours.
- Managed login (Cognito hosted sign-in) at the domain below, default branding.

## One-time setup

Do these in order. Step 1 must be finished before step 2: the deploy runs on the next push to `main` once the variable is set, and GitHub creates a missing environment on first use with no protection, so `production` would deploy without approval.

1. In the GitHub repo create the `production` environment with a required reviewer, so a deploy waits for approval, and restrict its deployment branches to `main` (done 2026-12-10).
2. tesserix/aws-foundation PR #7 (applied 2026-12-10) adds this repo's `production` environment to the trust of the platform deploy role, `arn:aws:iam::916521377677:role/github-deploy` (aws-foundation module `github_platform`, role name `github-deploy`, AdministratorAccess).
3. Then set the repository variable `AWS_PLATFORM_DEPLOY_ROLE_ARN` to `arn:aws:iam::916521377677:role/github-deploy`. Until it is set, both deploy jobs are skipped.

## Deploy

There is one stage, `production` (a staff-only pool with a handful of users; a separate dev stage can be added later in the development account if needed). The `Deploy (AWS platform)` workflow runs on every push to `main` once `CI` succeeds and waits for the reviewer's approval. By hand:

```sh
pnpm install --frozen-lockfile
pnpm turbo run build --filter=@tesserix/platform-auth   # the Lambda bundles its dist
cd infra/aws
npx sst deploy --stage production
```

Check: `npx sst install --stage production && npx tsc --noEmit && npx vitest run` (CI runs the same; `sst install` needs no AWS credentials, `--stage` only satisfies the stage check).

Renaming `StaffPool` or `StaffDomain`, or changing `usernames`, replaces the pool and loses every user.

## Outputs

sst 4 has no `sst output` command. The deploy log prints them, and every one is also published as an SSM String parameter, `/tesserix-platform/<stage>/staff/<name>` with `<name>` one of `pool-id`, `pool-arn`, `console-client-id`, `issuer`, `managed-login-domain`:

```sh
aws ssm get-parameter --name /tesserix-platform/production/staff/pool-id --query Parameter.Value --output text
```

The platform stack plan will read these parameters. Do not rename them.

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

It will live in an SSM SecureString, wired by the platform stack plan.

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

## Cutover from Zitadel

Sessions minted under Zitadel stay valid for up to 7 days after `IDENTITY_PROVIDER=cognito` is set. Rotate the console session signing key at cutover to end them.
