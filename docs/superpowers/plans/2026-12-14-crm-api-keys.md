# CRM API keys Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Agent keys (Muse, Claude audit) and personal keys (one per person's Claude) that the CRM connector (next plan) will accept — random, shown once, stored hashed, revocable one by one, with last-used time, and resolving to a principal whose access is re-checked live.

**Architecture:** One table of keys, a small library that issues, verifies and revokes them, and two console pages: a super-admin "Agent keys" page and a "Claude keys" section on the profile page. A verified key resolves to a principal: an agent (`agent:muse`, `agent:claude-audit`) with a fixed tool set, or a person whose capabilities are read live from Cognito (their groups → the same mapping the pre-token trigger uses), so a removed or demoted person's key stops working at once. No connector or HTTP surface in this plan.

**Tech Stack:** Postgres migration, Next.js console (server components + actions), `@aws-sdk/client-cognito-identity-provider` (already a console dependency), SST IAM, vitest + PGlite.

**Spec:** `docs/superpowers/specs/2026-12-14-crm-team-and-agents-design.md` (Part 3: "Who connects and how", keys).

## Global Constraints

- Key format `txk_<43 chars base64url>` (32 random bytes from `crypto.randomBytes`); the prefix makes leaked keys greppable. Shown exactly once, at creation.
- Stored as `sha256(key)` hex only, plus the first 12 characters (`txk_` + 8) for display. Never logged.
- Agents are exactly `muse` ("Muse") and `claude-audit` ("Claude audit"); recorded as `agent:muse` / `agent:claude-audit`.
- Agent keys: issued and revoked on a page gated on `rotate-credentials` (super-admin only). Personal keys: issued and revoked by their owner on the profile page, gated on `crm`; a person may revoke only their own.
- A personal key resolves to its owner's **live** capabilities: Cognito `AdminGetUser` (Enabled) + `AdminListGroupsForUser` → `capabilitiesForGroups`. Cached 60 s per owner. Any Cognito error → refuse (fail closed). Owner disabled, deleted, or without `crm` → refuse.
- Revoked or unknown key → refuse; comparison by hash lookup (unique index), no timing-sensitive string compare of secrets.
- Every issue and revoke is audited (`crm.key.issue`, `crm.key.revoke`).
- No AI attribution in commits or PR text.

## Review Focus

1. A key revoked a moment ago → `verifyApiKey` refuses on the very next call (no cache on the key itself; only owner capabilities are cached) (Task 2 test).
2. A personal key whose owner was removed from every group → refused within 60 s; a disabled owner → refused (Task 2 test with a fake Cognito).
3. Cognito unreachable → personal keys refused, agent keys unaffected (Task 2 test).
4. A crm-editor opening the Agent keys page by URL → not-found; calling the issue action directly → refused (Task 3 test).
5. Person A revoking person B's personal key via the action with B's key id → refused, nothing changed (Task 4 test).

---

### Task 1: Keys table and the group → capability mapping in one place

**Files:**
- Create: `platform-api/migrations/0061_crm_api_keys.sql`
- Modify: `packages/platform-auth/src/capabilities.ts` (add `capabilitiesForGroups`), `infra/aws/functions/pre-token.ts` (use it)
- Test: `packages/platform-auth/src/capabilities.test.ts`, `infra/aws/functions/pre-token.test.ts` (must stay green unchanged), `apps/console/lib/db/crm-api-keys.integration.test.ts` (new, PGlite)

**Interfaces:**
- Produces table `crm_api_keys`: `id uuid PK default gen_random_uuid()`, `kind text NOT NULL CHECK (kind IN ('agent','personal'))`, `agent text CHECK (agent IN ('muse','claude-audit'))`, `owner_sub text`, `owner_email text`, `label text NOT NULL`, `key_prefix text NOT NULL`, `key_hash text NOT NULL UNIQUE`, `created_by text NOT NULL`, `created_at timestamptz NOT NULL DEFAULT now()`, `last_used_at timestamptz`, `revoked_at timestamptz`, `revoked_by text`; `CHECK ((kind='agent' AND agent IS NOT NULL AND owner_sub IS NULL) OR (kind='personal' AND agent IS NULL AND owner_sub IS NOT NULL))`; index on `(owner_sub) WHERE revoked_at IS NULL`.
- Produces `export function capabilitiesForGroups(groups: readonly string[]): Capability[]` — the `GROUP_CAPABILITIES` map moves here from pre-token (super-admin → every non-machine capability; crm-editor → read, crm); union in vocabulary order; `export const SUPER_ADMIN_GROUP = "super-admin"`.

- [ ] **Step 1:** Tests: `capabilitiesForGroups(["crm-editor"])` equals `["read","crm"]`; `(["super-admin","crm-editor"])` equals `(["super-admin"])`; `(["nope"])` equals `[]`. Integration: a personal row without `owner_sub` and an agent row with `owner_sub` are both refused by the CHECK; a duplicate `key_hash` is refused. Run → FAIL.
- [ ] **Step 2:** Implement; pre-token imports `capabilitiesForGroups` (its own tests unchanged → PASS). Build platform-auth. Run all three suites → PASS.
- [ ] **Step 3:** Commit `feat(crm): api keys table; group capabilities in platform-auth`.

### Task 2: Issue, verify and revoke

**Files:**
- Create: `apps/console/lib/crm-keys/keys.ts`, `apps/console/lib/crm-keys/owner.ts`
- Modify: `infra/aws/sst.config.ts` (console `permissions` += `cognito-idp:AdminGetUser`, `cognito-idp:AdminListGroupsForUser` on the staff pool ARN; env `COGNITO_USER_POOL_ID`)
- Test: `apps/console/lib/crm-keys/keys.integration.test.ts`, `apps/console/lib/crm-keys/owner.test.ts`

**Interfaces:**
- `type AgentId = "muse" | "claude-audit"`; `export const AGENTS: Record<AgentId, { label: string }>`.
- `type KeyPrincipal = { kind: "agent"; agent: AgentId; keyId: string; actor: `agent:${AgentId}` } | { kind: "personal"; keyId: string; ownerSub: string; ownerEmail: string; capabilities: Capability[]; actor: string /* "<email> via Claude" */ }`.
- `issueAgentKey(agent: AgentId, createdBy: string): Promise<{ id: string; key: string; prefix: string }>`
- `issuePersonalKey(owner: { sub: string; email: string }, label: string): Promise<{ id; key; prefix }>`
- `revokeKey(id: string, by: string, ownerSub?: string): Promise<boolean>` — with `ownerSub`, only that owner's personal key; returns false when nothing matched.
- `listKeys(filter: { kind: "agent" } | { ownerSub: string }): Promise<KeyRow[]>` (no hashes).
- `verifyApiKey(raw: string, deps?: { ownerCapabilities?: OwnerCapabilities }): Promise<KeyPrincipal | null>` — format check, hash, lookup non-revoked row, update `last_used_at` (at most once a minute: `WHERE last_used_at IS NULL OR last_used_at < now() - interval '1 minute'`), and for personal keys call `ownerCapabilities(sub)`; null when the owner lacks `crm` or the lookup fails.
- `owner.ts`: `type OwnerCapabilities = (sub: string) => Promise<Capability[] | null>`; `cognitoOwnerCapabilities(client?: CognitoIdentityProviderClient): OwnerCapabilities` — `AdminGetUser` (null when not Enabled or not found), `AdminListGroupsForUser`, `capabilitiesForGroups`; 60 s in-memory cache keyed by sub; any thrown error → null and not cached.

- [ ] **Step 1: Tests** (keys with a fake `ownerCapabilities`; owner with a mocked Cognito client):
  - issued key matches `/^txk_[A-Za-z0-9_-]{43}$/`; table holds its sha256 and prefix, never the key.
  - `verifyApiKey` on an agent key → agent principal, actor `agent:muse`; `last_used_at` set; a second call within a minute does not rewrite it.
  - revoke, then verify → null (Review Focus 1); wrong-format, unknown → null.
  - personal key: owner capabilities `["read","crm"]` → principal with actor `"ops@tesserix.app via Claude"`; `["read"]` → null; `null` (lookup failed) → null (Review Focus 3).
  - `revokeKey(id, by, otherSub)` on someone else's key → false, still active (Review Focus 5).
  - owner: disabled user → null; groups `["crm-editor"]` → `["read","crm"]`; second call within 60 s does not call Cognito; Cognito throws → null and the next call retries.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(crm): issue, verify and revoke CRM keys`.

### Task 3: Agent keys page

**Files:**
- Modify: `packages/console-core/src/routes.ts` (`"platform.agentKeys": { mobile: "/platform/agent-keys", capability: "rotate-credentials" }`), `packages/console-core/src/nav.ts` (Admin group: "Agent keys")
- Create: `apps/console/app/(console)/platform/agent-keys/page.tsx`, `actions.ts`, `agent-keys-view.tsx`
- Test: `actions.test.ts`, `page.test.tsx`, `packages/console-core/src/route-access.test.ts` (extend)

**Interfaces:**
- Actions: `issueAgentKeyAction(agent: AgentId): Promise<{ ok: true; key: string } | { ok: false; message: string }>`, `revokeAgentKeyAction(id: string)` — both `checkOperatorCapabilityLive(session, "rotate-credentials")`, audited (`crm.key.issue` / `crm.key.revoke`, target `agent:<id>`).
- Page: per agent, its active keys (prefix, created by/at, last used) with Revoke, and "Create key". After create, the key is shown once with a copy button and "You won't see this again".

- [ ] **Step 1: Tests:** `capabilityForPath("/platform/agent-keys") === "rotate-credentials"`; a crm-editor's rail has no "Agent keys" (Review Focus 4); actions refuse `["read","crm"]` and call nothing; with `rotate-credentials` they issue/revoke and audit; the page renders the one-time key after issue and never renders a stored key.
- [ ] **Step 2–4:** FAIL → implement → PASS; console suite, lint, tsc.
- [ ] **Step 5:** Commit `feat(console): agent keys page`.

### Task 4: Claude keys on the profile page

**Files:**
- Modify: `apps/console/app/(console)/platform/profile/page.tsx`
- Create: `apps/console/app/(console)/platform/profile/claude-keys.tsx`, `claude-key-actions.ts`
- Test: `claude-key-actions.test.ts`, profile page test

**Interfaces:**
- `issuePersonalKeyAction(label: string)` (label trimmed, 1–60 chars, default "Claude"), `revokePersonalKeyAction(id: string)` — both gated on `crm`; revoke passes the session's `sub` as `ownerSub`.
- Section "Claude keys" (only for `crm` holders): the person's active keys, Create, Revoke, and a one-time display of a new key with setup lines for Claude Code (`claude mcp add --transport http crm https://console.tesserix.app/api/mcp --header "Authorization: Bearer <key>"`) and the desktop app (`mcp-remote` config). The URL answers once the connector plan (3c) deploys; this plan's PR and 3c's ship back to back, so no interim wording.

- [ ] **Step 1: Tests:** a `["read"]` session sees no section and the actions refuse; a crm session issues a key labelled as typed and sees it once; revoking another person's key id → refused, nothing changed (Review Focus 5).
- [ ] **Step 2–4:** FAIL → implement → PASS; full console suite, lint, tsc.
- [ ] **Step 5:** Commit `feat(console): personal Claude keys on the profile page`.

### Task 5: Verify after deploy

- [ ] Migration 0061 applied; `/platform/agent-keys` reachable by Mahesh, not-found for a crm-editor.
- [ ] Mahesh creates one key per agent and stores them where Muse / the audit Lambda will read them (Muse: its connector form; audit: SSM, next plan).
