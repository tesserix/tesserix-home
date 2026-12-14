# 30-day console sessions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Cognito console session lasts 30 days per browser instead of 12 hours, while a removed or demoted user still loses access within minutes.

**Architecture:** The Cognito refresh token, the console's session cookie and the token-store fallback all move from 12 h to 30 days together. Offboarding already works by revalidation: every console page load runs `checkOperatorCapabilityLive`, which refreshes against Cognito at most every 5 minutes; a refused refresh ends the session. This plan pins that behaviour with tests before lengthening the session.

**Tech Stack:** SST v3 (Pulumi aws provider), Next.js console, vitest.

**Spec:** `docs/superpowers/specs/2026-12-14-crm-team-and-agents-design.md` (Part 1a).

## Global Constraints

- Session length: 30 days. Access/id token: 15 minutes (unchanged). Capability re-check: `CAPABILITY_REVALIDATE_SECONDS = 300` (unchanged).
- A 30-day cookie must not outlive a removed user: disabled, deleted, signed-out-everywhere, or removed from every group → refused within 5 minutes.
- MFA stays `ON`. No change to sign-in flows.
- No AI attribution in commits or PR text.

## Review Focus

1. A user disabled in Cognito while their session cookie is still valid → the next page load after 5 minutes redirects to `/auth/logout` (Task 1 pins it).
2. A user removed from `super-admin` → the next revalidation yields no capabilities and pages are refused, not served from the 30-day cookie snapshot (Task 1).
3. Revalidation *unavailable* (database down) falls back to the cookie snapshot — with 30-day cookies that window is longer; it must stay limited to "store unavailable", never "Cognito refused" (Task 1).
4. The token-store prune must not delete a live 30-day session's tokens because its fallback still assumes 7 days (Task 2).
5. Sessions minted before the deploy keep their 12 h refresh token and expire normally — no crash on the shorter one (Task 2 note).

---

### Task 1: Pin offboarding under Cognito

**Files:**
- Test: `apps/console/lib/auth/platform-token.capabilities.test.ts` (extend)
- Test: `apps/console/lib/auth/operator.test.ts` (extend, or the existing test file for `checkOperatorCapabilityLive`)

**Interfaces:**
- Consumes: `resolveLiveCapabilities(session)` → `{source:"store"|"unavailable"|"ended", …}` (`platform-token.ts:571`), `checkOperatorCapabilityLive(session, required)` (`operator.ts:144`).
- Produces: nothing new; tests only. If a test fails, fixing the code it exposes is part of this task.

- [ ] **Step 1: Write the tests** (with `IDENTITY_PROVIDER=cognito`, provider config `cognito`, stored capabilities checked more than 300 s ago):
  - `"cognito: a refused refresh (invalid_grant / NotAuthorized) ends the session"` → `resolveLiveCapabilities` returns `{ source: "ended" }`, and `checkOperatorCapabilityLive(session, "read")` throws `SessionEndedError`.
  - `"cognito: a refresh whose token carries no capabilities refuses the gate"` → refresh succeeds, verified access token has `capabilities: []`; `checkOperatorCapabilityLive(session, "read")` throws `CapabilityError` (not `SessionEndedError`), even though the session's own `roles` still hold `read`.
  - `"cognito: only store-unavailable falls back to the cookie snapshot"` → when the token store read throws, the gate passes on `session.roles`; when the refresh is refused, it does not.
- [ ] **Step 2: Run** `pnpm --filter console exec vitest run lib/auth/platform-token.capabilities.test.ts lib/auth/operator.test.ts`. Expected: PASS if today's code already behaves (the earlier "ended" test at line 416 suggests it does); any FAIL is a real gap — fix it in `platform-token.ts`/`operator.ts`, then re-run to PASS.
- [ ] **Step 3: Commit** `test(console): pin Cognito offboarding before longer sessions`.

### Task 2: Lengthen the session to 30 days

**Files:**
- Modify: `infra/aws/sst.config.ts:342-345` (StaffConsole client)
- Modify: `packages/platform-auth/src/session-jwt.ts:142-151`
- Modify: `apps/console/lib/auth/platform-token.ts:441-458` (`sessionExpiry` fallback)
- Test: `packages/platform-auth/src/session-jwt.test.ts:299-301`, `apps/console/lib/auth/platform-token*.test.ts`

**Interfaces:**
- Consumes: `sessionCookieOptions()` (`session-jwt.ts:282`).
- Produces: `sessionCookieOptions().maxAge === 30 * 24 * 3600` under `IDENTITY_PROVIDER=cognito`.

- [ ] **Step 1: Update the tests first:** `session-jwt.test.ts:301` expects `30 * 24 * 3600` under cognito (non-cognito stays `7 * 24 * 3600`). Add a `sessionExpiry` fallback test: with no `exp`, the fallback is `30 * 24 * 3600` s ahead (the longest a session can now live).
- [ ] **Step 2: Run** `pnpm --filter @tesserix/platform-auth test` and the console test. Expected: FAIL (12 h / 7 d).
- [ ] **Step 3: Implement:**
  - `session-jwt.ts`: `COGNITO_TOKEN_LIFETIME_SECONDS = 30 * 24 * 60 * 60`; comment: matches the Cognito refresh token (30 d, `infra/aws/sst.config.ts`); offboarding is bounded by the 5-minute revalidation, not by this.
  - `platform-token.ts`: the fallback becomes the longest possible session — `Math.max` of the 7-day and 30-day lifetimes (keep it a mirrored constant as the file already does; update the comment).
  - `sst.config.ts`: `tokenValidityUnits.refreshToken = "days"`, `refreshTokenValidity = 30`. Access/id stay 15 minutes.
- [ ] **Step 4: Run** both test suites → PASS; `pnpm --filter console lint`; `pnpm --filter console exec tsc --noEmit` shows no new errors.
- [ ] **Step 5: Commit** `feat(console): 30-day sessions on Cognito`.

Note for the PR body: refresh tokens issued before the deploy keep their 12 h life, so each person signs in once more and then gets 30 days.

### Task 3: Verify after deploy

- [ ] After merge and the approved production deploy: `aws cognito-idp describe-user-pool-client` on the Console client shows `RefreshTokenValidity: 30`, unit `days`.
- [ ] Mahesh signs in once; the `tx_session` cookie's expiry in the browser is ~30 days out.
