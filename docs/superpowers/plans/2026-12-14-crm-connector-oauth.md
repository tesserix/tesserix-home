# CRM connector OAuth Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Claude Duet (and the Claude apps and Claude Code) connect to `https://console.tesserix.app/api/mcp` with OAuth: the person adds the URL, signs in with their staff account, and Claude then works as them ("<email> via Claude") with no key to paste.

**Architecture:** The staff Cognito pool is the authorization server. Claude identifies itself with its published Client ID Metadata Document (CIMD), which Cognito accepts through a CIMD policy mapped to a new public app client; nobody registers a client. The console becomes an OAuth resource server: an unauthenticated call gets a 401 pointing at protected-resource metadata; that names an authorization-server metadata document the console serves (Cognito's endpoints, plus the two values Claude needs to pick CIMD, which Cognito's own discovery omits once CIMD is on — anthropics/claude-ai-mcp#1372). A bearer that is not a `txk_` key is verified as a Cognito access token for that client; the owner's live groups decide what it can do, exactly like a personal key.

**Tech Stack:** SST v3 (`aws.cognito.UserPoolClient`, `ManagedLoginBranding`, an `aws.lambda.Invocation` that applies the CIMD policy), `@aws-sdk/client-cognito-identity-provider` ≥ 3.1189 (CIMD commands), `jose`, Next.js route handlers, vitest.

**Spec:** Mahesh (2026-12-14, chat): Duet cannot use a key, so the connector needs OAuth; Duet acts as the person who connects. Claude's requirements: claude.com/docs/connectors/building/authentication. Cognito CIMD: docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-client-id-metadata.html.

## Global Constraints

- Claude's CIMD URLs: `https://claude.ai/oauth/mcp-oauth-client-metadata` (claude.ai, Desktop, mobile, Duet) and `https://claude.ai/oauth/claude-code-client-metadata` (Claude Code). Callback `https://claude.ai/api/mcp/auth_callback`; Claude Code uses loopback on any port (Cognito allows any port for loopback).
- New app client `ClaudeConnector`: public (no secret), code grant only, scopes `openid email profile`, access/id token 15 min, refresh token 30 days with rotation enabled, token revocation on. Same pre-token trigger as the console, so tokens carry the same `capabilities` claim.
- Resource URL exactly `https://console.tesserix.app/api/mcp`. A token with an `aud` must have that `aud`.
- An OAuth principal is a personal principal: capabilities narrowed to `read` + `crm`, refused unless the owner holds `crm`, owner checked live (Cognito, 60 s cache), actor `<email> via Claude`, rate-limit key derived from the owner's `sub`.
- `txk_` keys keep working unchanged.
- No AI attribution in commits or PR text.

## Review Focus

1. A Cognito token for the console's own app client (a stolen session token) → refused at `/api/mcp` (Task 2 test).
2. A token whose owner was disabled or removed from every group → refused within 60 s even though the token is still valid (Task 2 test).
3. An expired, wrongly signed, or id (not access) token → 401 with the `WWW-Authenticate` pointer, never 500 (Task 2/3 test).
4. The metadata documents are reachable without a session and with CORS (`Access-Control-Allow-Origin: *`) (Task 3 test).
5. A deploy where the CIMD policy already exists → updated in place, not duplicated or failed (Task 1 test).

---

### Task 1: Cognito — the app client and the CIMD policy

**Files:** `infra/aws/sst.config.ts`; create `infra/aws/functions/cimd-policy.ts` + `cimd-policy.test.ts`; `infra/aws/package.json` (bump `@aws-sdk/client-cognito-identity-provider` to ^3.1189.0; also `apps/console/package.json` if the console imports it).

- [ ] **Step 1 (test):** `cimd-policy.test.ts` with a fake client: no policy named `claude` → `CreateCIMDPolicy` with the two URL patterns and the client id; an existing `claude` policy → `UpdateCIMDPolicy` on its id; the handler returns `{ policyId }` and throws on an unexpected API error (so the deploy fails loudly).
- [ ] **Step 2:** implement `handler(event: { userPoolId: string; clientId: string })`.
- [ ] **Step 3 (infra):** `pool.addClient("ClaudeConnector", …)` with the constraint values; `new aws.cognito.ManagedLoginBranding("ClaudeConnectorBranding", { userPoolId, clientId, useCognitoProvidedValues: true })`; a `sst.aws.Function("CimdPolicy")` with `cognito-idp:ListCIMDPolicies|CreateCIMDPolicy|UpdateCIMDPolicy` on the pool ARN, invoked by `aws.lambda.Invocation("CimdPolicyRun", { functionName, input: JSON.stringify({ userPoolId, clientId }), triggers: { clientId, patterns } })` (the `MigrateRun` pattern already in this file); console env `CLAUDE_CONNECTOR_CLIENT_ID: connectorClient.id`; console IAM already has `AdminGetUser`, add `AdminListGroupsForUser` if missing (it is present from #710).
- [ ] **Step 4:** infra vitest passes. Commit `feat(infra): Cognito client and CIMD policy for Claude's connector`.

### Task 2: Accept Claude's OAuth tokens

**Files:** create `apps/console/lib/crm-keys/oauth.ts` + `oauth.test.ts`; modify `apps/console/lib/crm-keys/owner.ts` (owner lookup also returns email).

**Interfaces:**
- `owner.ts`: `cognitoOwner(sub) → Promise<{ email: string | null; capabilities: Capability[] } | null>` (same cache/timeout/fail-closed rules as today; `cognitoOwnerCapabilities` becomes a thin wrapper so `verifyApiKey` is unchanged).
- `oauth.ts`: `verifyConnectorToken(token: string, deps?: { verify?: (token) => Promise<JWTPayload>; owner?: typeof cognitoOwner }): Promise<KeyPrincipal | null>` — verifies signature and issuer against `COGNITO_ISSUER` JWKS, `token_use === "access"`, `client_id` is `CLAUDE_CONNECTOR_CLIENT_ID` or one of Claude's CIMD URLs, `aud` (if present) equals the resource URL; then the owner lookup; returns a `personal` principal with `keyId = uuidFromSub(sub)` (sha256 → UUID v4 layout) or null. Never throws.
- `RESOURCE_URL = "https://console.tesserix.app/api/mcp"`.

- [ ] **Step 1 (tests):** valid connector token + crm owner → principal with actor `x@y via Claude`, capabilities `["read","crm"]` even when the owner holds more; a token for the console's client id → null (Review Focus 1); `token_use: "id"` → null; wrong `aud` → null; verify throws (expired/bad signature) → null; owner null or without crm → null (Review Focus 2); `uuidFromSub` stable and UUID-shaped.
- [ ] **Step 2–4:** FAIL → implement → PASS. Commit `feat(crm): accept Claude's OAuth tokens at the connector`.

### Task 3: Discovery and the 401

**Files:** `apps/console/app/api/mcp/route.ts` (+ test); create `apps/console/app/.well-known/oauth-protected-resource/route.ts`, `apps/console/app/.well-known/oauth-protected-resource/api/mcp/route.ts`, `apps/console/app/.well-known/oauth-authorization-server/route.ts` (+ tests); `apps/console/middleware.ts` (+ test: `/.well-known/*` public).

- [ ] **Route:** a bearer starting `txk_` → `verifyApiKey`; anything else → `verifyConnectorToken`. Every 401 carries `WWW-Authenticate: Bearer resource_metadata="https://console.tesserix.app/.well-known/oauth-protected-resource/api/mcp", scope="openid email profile"`.
- [ ] **Protected-resource metadata** (both paths): `{ resource: RESOURCE_URL, authorization_servers: ["https://console.tesserix.app"], scopes_supported: ["openid","email","profile"], bearer_methods_supported: ["header"], resource_name: "Tesserix CRM" }`.
- [ ] **Authorization-server metadata:** Cognito's discovery (fetched, cached 1 h; on fetch failure built from the known domain) with `issuer: "https://console.tesserix.app"`, `authorization_endpoint`/`token_endpoint`/`revocation_endpoint`/`jwks_uri` from Cognito, `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code","refresh_token"]`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, `client_id_metadata_document_supported: true`, `scopes_supported: ["openid","email","profile"]`, no `registration_endpoint`.
- [ ] All three: `Access-Control-Allow-Origin: *`, `Cache-Control: public, max-age=300`, `GET` only.
- [ ] Middleware: `/.well-known` added to the public prefixes.
- [ ] Tests for each document's fields, the 401 header, the JWT branch, the middleware, CORS (Review Focus 3, 4). Full console suite, lint, `tsc`, `next build`. Commit `feat(crm): OAuth discovery for the CRM connector`.

### Task 4: Tell people how to connect

- [ ] Profile "Claude keys" section: a line above the keys — "Claude Duet, desktop and web: add a custom connector with URL https://console.tesserix.app/api/mcp, sign-in OAuth, and Claude's published identity; you sign in with your console account." Keys remain for Claude Code and Muse.
- [ ] Commit `docs(console): connecting Claude with OAuth`.

### Task 5: Verify after deploy

- [ ] `curl /.well-known/oauth-protected-resource/api/mcp` and `/.well-known/oauth-authorization-server` → JSON; `aws cognito-idp list-cimd-policies` shows `claude`.
- [ ] Mahesh adds the connector in Duet (OAuth, Claude's published identity), signs in, asks Claude to search the CRM.
