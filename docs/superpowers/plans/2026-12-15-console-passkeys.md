# Console Passkeys Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Staff add passkeys on their profile page and sign in with Touch ID / Face ID instead of password + authenticator code; MFA stays `ON`.

**Architecture:** Cognito owns the passkeys. The console's own sign-in (server actions over `InitiateAuth`/`RespondToAuthChallenge`) gains a `USER_AUTH` + `WEB_AUTHN` path beside the password path; the browser only runs the WebAuthn ceremony on JSON options the server hands it. Registration, listing and removal use the operator's own access token (`getPlatformApiToken()`). The pool's `FactorConfiguration` is set by a one-shot Lambda (the `CimdPolicyRun` pattern) because no Pulumi AWS provider release has the field (checked up to 7.57.0).

**Tech Stack:** Next.js 16 server actions, `@aws-sdk/client-cognito-identity-provider`, browser WebAuthn JSON helpers (`PublicKeyCredential.parseCreationOptionsFromJSON` / `parseRequestOptionsFromJSON` / `credential.toJSON()`), SST v3 (sst 4.17.2, pulumi-aws 7.20.0), vitest.

**Spec:** `docs/superpowers/specs/2026-12-14-crm-team-and-agents-design.md`, Part 1b.

## Global Constraints

- Relying party ID: `console.tesserix.app` (from `CONSOLE_ORIGINS[stage]`); passkeys do not work on the raw CloudFront URL, and that is accepted.
- `WebAuthnConfiguration`: `UserVerification: "required"`, `FactorConfiguration: "MULTI_FACTOR_WITH_USER_VERIFICATION"`. MFA stays `ON` with TOTP; password + code stays the fallback.
- `AllowedFirstAuthFactors`: `["PASSWORD", "WEB_AUTHN"]`. Console client `explicitAuthFlows` adds `ALLOW_USER_AUTH`.
- A console session is minted only from an AuthenticationResult that answers `SOFTWARE_TOKEN_MFA`, `MFA_SETUP`, or `WEB_AUTHN`. Never from a password-only result.
- Spec stop rule: if Cognito does not allow passkey sign-in with MFA `ON` under that factor configuration, stop and bring it to Mahesh.
- No AI attribution in any git artefact. Secrets never printed. Production DB writes go through Mahesh. Merge only on his "merge once green".

## Review Focus

1. An address with no passkey (or no account) presses "Sign in with a passkey": one neutral message, no hint whether the account or passkey exists, and the password form still works.
2. The person cancels or times out the OS prompt (`NotAllowedError`): back to the form with a calm message, no server error logged as unexpected.
3. A browser without the WebAuthn JSON helpers: the passkey controls say so instead of throwing.
4. A session whose stored access token is missing or unrenewable: the profile's passkey section says "sign in again to manage passkeys" rather than failing the page.
5. Removing a passkey you are not holding (stale list, another tab): Cognito's refusal shows as a message and the list refreshes.

---

### Task 1: Live check on a throwaway pool (spec's first task)

Not committed: a probe script in the session scratchpad, run against a **throwaway** pool in the platform account (`ap-south-1`), deleted at the end. Needs fresh AWS credentials from Mahesh.

**Questions it answers (each printed as PASS/FAIL):**
- Q1. On a pool with MFA `ON` (TOTP) and `WebAuthnConfiguration` still `SINGLE_FACTOR`, does `UpdateUserPool` accept `SignInPolicy.AllowedFirstAuthFactors = [PASSWORD, WEB_AUTHN]`? (Decides whether the factor configuration must land in an earlier deploy than the sign-in policy.)
- Q2. With `SetUserPoolMfaConfig` (MFA `ON`, TOTP, WebAuthn RP `console.tesserix.app`, UV required, `MULTI_FACTOR_WITH_USER_VERIFICATION`): does `InitiateAuth USER_AUTH` (`PREFERRED_CHALLENGE=WEB_AUTHN`) → `RespondToAuthChallenge WEB_AUTHN` return tokens directly, with no TOTP challenge?
- Q3. Does `USER_PASSWORD_AUTH` on the same user still return `SOFTWARE_TOKEN_MFA`?
- Q4. Can an access token refreshed through `/oauth2/token` (`grant_type=refresh_token`, the console's refresh path in `lib/auth/oidc.ts`) call `ListWebAuthnCredentials`?
- Q5. For an address with no passkey, what does `USER_AUTH` with `PREFERRED_CHALLENGE=WEB_AUTHN` return (challenge name), and for a non-existent address? (Drives Task 3's neutral message.)

**Probe mechanics:** confidential client with secret, `ALLOW_USER_AUTH`, `ALLOW_USER_PASSWORD_AUTH`, `ALLOW_REFRESH_TOKEN_AUTH`, prefix domain for Q4; a test user via `AdminCreateUser` + `AdminSetUserPassword --permanent`; TOTP enrolled with `AssociateSoftwareToken`/`VerifySoftwareToken` (RFC 6238 computed in the script); a software ES256 authenticator in the script (`none` attestation, flags UP|UV|AT, `clientDataJSON.origin = https://console.tesserix.app`).

- [ ] **Step 1:** Write the probe, run it. Expected: Q2 and Q3 PASS. Q1 and Q5 recorded either way.
- [ ] **Step 2:** If Q2 FAILS, stop and bring it to Mahesh (spec). If Q1 FAILS, ledger a ruling: this PR ships the factor-configuration Lambda and the client flow only, and a second PR adds `AllowedFirstAuthFactors` after the first is deployed. If Q4 FAILS, ledger a ruling on how registration gets a usable token.
- [ ] **Step 3:** Delete the pool (and its domain); confirm with `list-user-pools` that it is gone.

### Task 2: Infra: factor configuration, sign-in policy, client flow

**Files:**
- Create: `infra/aws/functions/passkey-config.ts`, `infra/aws/functions/passkey-config.test.ts`
- Modify: `infra/aws/sst.config.ts` (pool transform, console client, function and invocation after the pool)

**Interfaces:**
- Produces: `handler(event: { userPoolId: string; relyingPartyId: string }): Promise<void>` and `applyPasskeyConfig(client: Pick<CognitoIdentityProviderClient, "send">, event): Promise<void>`.

- [ ] **Step 1: Failing test** `passkey-config.test.ts`: `applyPasskeyConfig` sends exactly one `SetUserPoolMfaConfigCommand` whose input equals `{ UserPoolId, MfaConfiguration: "ON", SoftwareTokenMfaConfiguration: { Enabled: true }, WebAuthnConfiguration: { RelyingPartyId: "console.tesserix.app", UserVerification: "required", FactorConfiguration: "MULTI_FACTOR_WITH_USER_VERIFICATION" } }`, and rejects when `relyingPartyId` is empty.
- [ ] **Step 2:** `pnpm --filter @tesserix/infra-aws test:unit -- passkey-config`. Expected: FAIL, module not found.
- [ ] **Step 3:** Implement. In `sst.config.ts`: `sst.aws.Function("PasskeyConfig")` with `cognito-idp:SetUserPoolMfaConfig` on `pool.arn`; `aws.lambda.Invocation("PasskeyConfigRun")` with input `{ userPoolId: pool.id, relyingPartyId: new URL(origin).hostname }`, triggers `{ poolId: pool.id, mfa: pool.nodes.userPool.mfaConfiguration, code: sha256(functions/passkey-config.ts) }`. Pool transform: `args.signInPolicy = { allowedFirstAuthFactors: ["PASSWORD", "WEB_AUTHN"] }` (or deferred per Task 1's Q1 ruling). Console client: `explicitAuthFlows` adds `"ALLOW_USER_AUTH"`. One comment at the pool's `mfa: "on"` line: the passkey run re-applies the WebAuthn settings after any MFA change, because Pulumi's provider cannot carry `FactorConfiguration`.
- [ ] **Step 4:** Test passes; `npx sst install --stage production && pnpm --filter @tesserix/infra-aws typecheck` (from `infra/aws`) clean.
- [ ] **Step 5:** Commit `feat(infra): passkeys on the staff pool`.

### Task 3: Server: passkey sign-in and passkey management

**Files:**
- Modify: `apps/console/lib/auth/cognito-signin.ts`, `apps/console/lib/auth/cognito-signin.test.ts`
- Create: `apps/console/lib/auth/passkeys.ts`, `apps/console/lib/auth/passkeys.test.ts`
- Modify: `apps/console/lib/audit-describe.ts` (verbs for `auth.passkey.add`, `auth.passkey.remove`)

**Interfaces:**
- `CognitoSignInOutcome` gains `{ outcome: "passkey"; options: string }` (Cognito's `CREDENTIAL_REQUEST_OPTIONS` JSON, passed through unparsed).
- `startPasskeySignIn(input: { email: string; returnTo: string }): Promise<CognitoSignInOutcome>`: `InitiateAuth USER_AUTH` with `USERNAME`, `PREFERRED_CHALLENGE: "WEB_AUTHN"`, `SECRET_HASH`; on `WEB_AUTHN` writes the flow cookie at step `"passkey"` and returns the options; any other answer returns `{ outcome: "failed", message: PASSKEY_UNAVAILABLE }` where `PASSKEY_UNAVAILABLE = "No passkey sign-in for that address. Use your password and code."` (same words whatever Q5 showed).
- `completePasskeySignIn(input: { credential: string }): Promise<CognitoSignInOutcome>`: reads step `"passkey"`, `RespondToAuthChallenge` `WEB_AUTHN` with `{ USERNAME, CREDENTIAL, SECRET_HASH }`; an AuthenticationResult goes to `completeWith`; a further challenge goes to `advance` (a TOTP challenge here means the factor configuration is missing, and the person still gets in with their code).
- `passkeys.ts` (`"use server"`): `listPasskeys(): Promise<PasskeyList>`, `startPasskeyRegistration(): Promise<{ options: string } | { error: string }>`, `completePasskeyRegistration(credential: string): Promise<{ ok: true } | { error: string }>`, `removePasskey(credentialId: string): Promise<{ ok: true } | { error: string }>`. `PasskeyList = { state: "ok"; passkeys: { id: string; name: string; createdAt: string; kind: "platform" | "cross-platform" | null }[] } | { state: "no-token" | "unavailable" }`. All use `getPlatformApiToken()`; add and remove go through `auditedOperation` as `auth.passkey.add` / `auth.passkey.remove` with the passkey's name as target.

- [ ] **Step 1: Failing tests** (same `vi.mock` of the Cognito SDK as the existing file):
  - `startPasskeySignIn` sends `USER_AUTH` with `PREFERRED_CHALLENGE: "WEB_AUTHN"` and returns `{ outcome: "passkey", options }` on a `WEB_AUTHN` challenge; returns `PASSKEY_UNAVAILABLE` on `SELECT_CHALLENGE`, on `PASSWORD` and on `NotAuthorizedException`.
  - `completePasskeySignIn` with no flow cookie returns `restart`; with an AuthenticationResult mints (cookie set, `complete`); with a `SOFTWARE_TOKEN_MFA` answer returns `totp`; `NotAllowedError`-shaped Cognito refusal (`NotAuthorizedException`) returns `restart`.
  - `advance` still refuses a bare AuthenticationResult from the password path (existing test stays green).
  - `passkeys.test.ts`: no token → `{ state: "no-token" }`; list maps Cognito fields; register round-trip passes the credential string through untouched and writes one `auth.passkey.add` audit row; remove of an unknown id returns the error message and writes a refusal.
- [ ] **Step 2:** `pnpm --filter console test:unit -- cognito-signin passkeys`. Expected: FAIL.
- [ ] **Step 3:** Implement. Update the module header in `cognito-signin.ts`: the third proven path is `WEB_AUTHN` with user verification required by the pool.
- [ ] **Step 4:** Tests pass; `pnpm --filter console typecheck` clean.
- [ ] **Step 5:** Commit `feat(console): passkey sign-in and management actions`.

### Task 4: UI: login button and profile section

**Files:**
- Create: `apps/console/lib/auth/webauthn-browser.ts` (client-only: `getAssertion(optionsJson: string): Promise<string>`, `createCredential(optionsJson: string): Promise<string>`, `passkeysSupported(): boolean`, `isCancel(error: unknown): boolean`)
- Modify: `apps/console/app/login/cognito-login-form.tsx`, its render test
- Create: `apps/console/app/(console)/platform/profile/passkeys.tsx`, `passkeys.render.test.tsx`
- Modify: `apps/console/app/(console)/platform/profile/page.tsx` (section shown when the provider is Cognito)

- [ ] **Step 1: Failing render tests:** login form shows a "Sign in with a passkey" control on the credentials step; pressing it with an empty email shows "Enter your email first" and calls no action; a cancel (`NotAllowedError`) shows "Passkey sign-in was cancelled." Profile section lists passkeys with name and date, "Add a passkey" calls start then complete, "Remove" goes through `DestructiveConfirmDialog`; `no-token` renders "Sign in again to manage passkeys"; unsupported browser renders "This browser can't use passkeys."
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3:** Implement with `AuthPasskeyPrompt` (from `@tesserix/web`) under the credential form, and the kit components the Claude keys section already uses.
- [ ] **Step 4:** `pnpm --filter console test:unit && pnpm --filter console typecheck && pnpm --filter console lint`. Expected: green.
- [ ] **Step 5:** Commit `feat(console): passkeys on the sign-in and profile pages`.

### After merge (Mahesh)

Deploy approval in Slack; then on `https://console.tesserix.app/platform/profile` add a passkey, sign out, and sign in with it. Password + code keeps working throughout.
