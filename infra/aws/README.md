# infra/aws: Tesserix platform SST app

The `tesserix-platform` SST app for the platform AWS account (916521377677, ap-south-1).
Today it holds one thing: the invite-only Cognito user pool that signs Tesserix staff into the console.

- Pool `StaffPool`: email as username, no self-signup (admin-create only), TOTP MFA required, password policy 12+ with all character classes, temporary passwords valid 3 days, feature plan ESSENTIALS.
- Group `super-admin`: members get every capability.
- Pre-token-generation Lambda (V2, `functions/pre-token.ts`): puts `capabilities` and `super_admin` in the access token.
- Client `Console`: authorization-code flow with a secret; access and ID tokens 15 minutes, refresh 12 hours.
- Managed login (Cognito hosted sign-in) at the domain below, default branding.

## Deploy

Stages are `dev` and `production`, both in the same account. CI deploys from `main`; by hand:

```sh
pnpm install
pnpm turbo run build --filter=@tesserix/platform-auth   # the Lambda bundles its dist
cd infra/aws
npx sst deploy --stage dev
```

Check: `npx sst install && npx tsc --noEmit && npx vitest run`.

## Outputs

| Output | Feeds |
| --- | --- |
| `staffPoolId` | console `COGNITO_USER_POOL_ID` |
| `consoleClientId` | console `COGNITO_CLIENT_ID` (the client secret goes in as `COGNITO_CLIENT_SECRET`, read from the Cognito console or `aws cognito-idp describe-user-pool-client`) |
| `managedLoginDomain` | console `COGNITO_DOMAIN` |
| `issuer` | platform-api `COGNITO_ISSUER` (token verification) |
| `staffPoolArn` | IAM policies that administer the pool |

The env var names are the ones Tasks 3 (platform-api) and 4 (console) read; adjust here if they settle differently.

## Inviting staff

Create the user in the pool (console or `admin-create-user`) and add them to `super-admin`. They get a temporary password by email, set a new one and enrol TOTP on first sign-in.
