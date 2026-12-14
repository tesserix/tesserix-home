# CRM connector (MCP) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `https://console.tesserix.app/api/mcp` — one MCP endpoint Muse, the morning audit and people's own Claude use with a CRM key, offering only the tools each key may use, every change attributed and audited.

**Architecture:** A stateless Next.js route handler running the MCP SDK's web-standard Streamable HTTP transport (JSON responses, no sessions). The key comes from the request (see "the Authorization header" below), is verified by `verifyApiKey` (#710), and the resulting principal decides which tools are registered. Each tool is a plain function over the existing CRM writers and readers, so the connector adds no second write path; writes go through `auditedOperation` with the principal as actor and are rate-limited per key.

**Tech Stack:** Next.js 16 route handler, `@modelcontextprotocol/sdk` 1.32.x (`WebStandardStreamableHTTPServerTransport`, `McpServer`), zod 4 (already a console dependency), Postgres, SST (CloudFront viewer-request injection), vitest + PGlite.

**Spec:** `docs/superpowers/specs/2026-12-14-crm-team-and-agents-design.md` (Part 3: connector, tools, who connects and how).

## Global Constraints

- **The Authorization header:** the console's CloudFront origin access control re-signs every request to the Lambda and overwrites `Authorization` (middleware.ts notes the same for mobile Bearer). A CloudFront viewer-request injection copies the caller's `Authorization` to `x-forwarded-authorization` before signing. The connector reads, in order: `x-forwarded-authorization` (Bearer), `authorization` (Bearer; local dev), `x-crm-key`.
- Tools and who gets them (a tool not listed for a principal is not registered for it):

  | Tool | Muse | Claude audit | Personal (crm) |
  |---|---|---|---|
  | `search_leads` (name/handle/email text, review state, limit ≤ 50) | ✓ | ✓ | ✓ |
  | `get_lead` (one organisation: contacts, deals, recent activity) | ✓ | ✓ | ✓ |
  | `check_duplicate` (instagram handle / email / name → existing org in any review state, suppressed, erased) | ✓ | ✓ | ✓ |
  | `add_lead` | ✓ (stored `pending`) | — | ✓ (stored `approved`) |
  | `update_lead` (location, website, category, followers, lawful basis) | own leads while `pending` | `pending` leads only | ✓ |
  | `log_activity` (`note`, `dm_sent`, `dm_received`) | — | — | ✓ |
  | `review_lead` (approve / reject + reason) | — | ✓ | ✓ |

  No delete, erase, import, bulk send, stage change or conversion tools exist.
- `crm_activities.actor` and the audit log record `principal.actor` (`agent:muse`, `agent:claude-audit`, `<email> via Claude`).
- Rate limit: 60 write calls per key per minute, counted in Postgres (Lambda instances do not share memory); over the limit → tool error "rate limited, retry in N s", nothing written.
- `add_lead` requires an Instagram handle and refuses a handle or email that `check_duplicate` already matches (returns the existing id instead). Lawful basis: `dpdp_public_data_exempt` when the given country is `IN`, otherwise `legitimate_interests` (the audit corrects it on approval if the country changes). Muse's evidence (latest post date, where found, country evidence, follower and post counts, bio link) goes in the metadata of a `note` activity.
- `update_lead` never clears a field it was not given (the existing writers replace whole rows; the tool merges with the current values first).
- No AI attribution in commits or PR text.

## Review Focus

1. A request with no key, a malformed key or a revoked key → HTTP 401 with no tool list; never a 500 (Task 3 test).
2. Muse calling `update_lead` on an approved lead, or on a pending lead another key added → tool error, nothing written (Task 2 test).
3. The 61st write in a minute for one key → refused, the 60 before it written; a different key is unaffected (Task 2 test).
4. `add_lead` with a handle that matches a rejected or erased lead → refused with the existing id, no new row (Task 2 test).
5. A personal key's `tools/list` never includes a tool beyond its table row, and Muse's never includes `review_lead` or `log_activity` (Task 3 test).

---

### Task 1: Plumbing — the header, the path, and who added a lead

**Files:**
- Modify: `infra/aws/sst.config.ts` (Console `edge.viewerRequest.injection`)
- Modify: `apps/console/middleware.ts` (`/api/mcp`, `/api/mcp/` in `MACHINE_AUTH_PATHS`), `packages/platform-auth/src/csrf.ts` (exempt `/api/mcp`, like `/api/internal/`)
- Create: `platform-api/migrations/0062_crm_connector.sql` — `crm_organisations.added_by text` (nullable; the principal that created the row when it was a key), table `crm_key_usage (key_id uuid, minute timestamptz, writes int, PRIMARY KEY (key_id, minute))`
- Create: `apps/console/lib/crm-keys/presented.ts` — `presentedKey(headers: Headers): string | null`
- Modify: `apps/console/lib/db/crm-writes.ts` — `CreateOrganisationInput.addedBy?: string`
- Test: `middleware.test.ts`, `packages/platform-auth/src/csrf.test.ts`, `presented.test.ts`, `crm-writes.integration.test.ts` (or the review test file)

- [ ] **Step 1: Tests:** `presentedKey` prefers `x-forwarded-authorization: Bearer k1` over `authorization: Bearer k2` over `x-crm-key: k3`; ignores a non-Bearer `authorization` (a SigV4 header) and returns null with none. CSRF: `POST /api/mcp` without Origin → not blocked. Middleware: `POST /api/mcp` with no session reaches the handler (not 401). `createOrganisation({…, addedBy: "agent:muse"})` stores it.
- [ ] **Step 2–4:** FAIL → implement → PASS. Injection (CloudFront Functions JS, runs before OAC signs):
  ```js
  if (event.request.headers.authorization) {
    event.request.headers["x-forwarded-authorization"] = event.request.headers.authorization;
  }
  ```
  Add `0062` to the review/keys integration tests' migration lists.
- [ ] **Step 5:** Commit `feat(crm): connector plumbing — forwarded key header, path, added_by`.

### Task 2: The tools

**Files:**
- Create: `apps/console/lib/crm-connector/tools.ts`, `apps/console/lib/crm-connector/rate-limit.ts`
- Test: `apps/console/lib/crm-connector/tools.integration.test.ts` (PGlite, migrations 0019 → 0062), `rate-limit.integration.test.ts`

**Interfaces:**
- `type ToolName = "search_leads" | "get_lead" | "check_duplicate" | "add_lead" | "update_lead" | "log_activity" | "review_lead"`
- `toolsFor(principal: KeyPrincipal): ToolName[]` — the table above.
- One exported function per tool, `(principal: KeyPrincipal, input: <zod-inferred type>) => Promise<ToolResult>` where `ToolResult = { ok: true; data: unknown } | { ok: false; error: string }`; plus `export const TOOL_INPUTS: Record<ToolName, z.ZodObject>` (the schemas the MCP layer registers) and short descriptions written for an agent reader.
- `consumeWrite(keyId: string, now?: Date): Promise<{ ok: true } | { ok: false; retryAfterSeconds: number }>` — upsert into `crm_key_usage` for the current minute, refuse above 60.
- Writes call: `createOrganisation` (+ `reviewState`, `addedBy`), the activity insert used by `crm-outreach`/`logActivity`, `updateOrganisation` (merged), `setFollowersCount`, `setLawfulBasis`, `reviewOrganisation` (#709), wrapped in `auditedOperation({ actor: auditActor(principal), target, operation, describe })` with actions `crm.connector.<tool>`; `auditActor` = owner `sub` for personal keys, `agent:<id>` for agents. Reads call `listOrganisations`, `organisationDetail`, `findMatchingOrganisationId`, `isSuppressed`, `isErased`.

- [ ] **Step 1: Tests (one `describe` per tool):**
  - `toolsFor`: matches the table exactly for each principal kind (Review Focus 5 at the function level).
  - `add_lead` as Muse → org `pending`, `added_by='agent:muse'`, contact with handle and followers, opportunity product `mark8ly`, one `note` with `metadata.evidence`; as personal → `approved`. Duplicate handle (including a rejected org, and an erased identifier) → `{ ok:false }` naming the existing id, no new row (Review Focus 4). Missing handle → refused. `country: "IN"` → `dpdp_public_data_exempt`.
  - `update_lead`: Muse on its own pending lead → applied, other fields unchanged; on an approved lead or another key's lead → refused, unchanged (Review Focus 2). Audit key on pending → applied; on approved → refused. Personal → applied.
  - `log_activity` `dm_sent` as personal → activity with actor `<email> via Claude`; a suppressed contact → refused (the existing gate).
  - `review_lead` as audit → approved, `reviewed_by='agent:claude-audit'`; reject without reason → refused.
  - `search_leads` default returns approved only; `review:"pending"` returns the holding area.
  - `consumeWrite`: 60 calls ok, 61st refused with `retryAfterSeconds` in 1..60; another key fine; next minute fine (Review Focus 3).
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5:** Commit `feat(crm): connector tools`.

### Task 3: The MCP endpoint

**Files:**
- Modify: `apps/console/package.json` (add `@modelcontextprotocol/sdk` ^1.32.2)
- Create: `apps/console/app/api/mcp/route.ts`
- Test: `apps/console/app/api/mcp/route.test.ts`

**Interfaces:**
- `POST(request: Request): Promise<Response>`: `presentedKey` → `verifyApiKey` → 401 JSON `{ error: "invalid or missing CRM key" }` when null. Otherwise a fresh `McpServer({ name: "tesserix-crm", version: "1" })` registering `toolsFor(principal)` with `TOOL_INPUTS`, each handler calling the Task 2 function (writes first `consumeWrite`) and returning `{ content: [{ type: "text", text: JSON.stringify(data) }] }` or `isError: true` with the error text; connect a `WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })` and return `transport.handleRequest(request)`.
- `GET` / `DELETE` → 405 (stateless server; no SSE stream).
- `export const dynamic = "force-dynamic"; export const runtime = "nodejs";`

- [ ] **Step 1: Tests** (route called directly with `new Request(...)`, `verifyApiKey` and the tools mocked):
  - no key / bad key → 401, body has no `tools` (Review Focus 1); `verifyApiKey` throwing → 503, not 500.
  - `initialize` then `tools/list` with a Muse principal → exactly `search_leads, get_lead, check_duplicate, add_lead, update_lead`; audit → without `add_lead`/`log_activity`, with `review_lead`; personal → all seven (Review Focus 5).
  - `tools/call add_lead` → calls the tool with the principal and parsed input; a tool `{ok:false}` → `isError: true`; a rate-limit refusal → `isError: true` mentioning the retry.
  - invalid tool input (e.g. `limit: 500`) → a JSON-RPC/tool error, tool not called.
- [ ] **Step 2–4:** FAIL → implement → PASS; full console suite, lint, `tsc`, `pnpm build` (the route bundles the SDK).
- [ ] **Step 5:** Commit `feat(crm): MCP connector at /api/mcp`.

### Task 4: Small fixes found in production

**Files:** `apps/console/app/(console)/platform/crm/organisations/page.tsx`, `apps/console/app/(console)/platform/profile/page.tsx`, their tests.

- [ ] Empty review lists say "Nothing is awaiting review." / "Nothing has been rejected." instead of "No organisations yet. Import some leads to get started."
- [ ] The profile's provenance line names Cognito, not Zitadel, when `IDENTITY_PROVIDER=cognito`.
- [ ] Commit `fix(console): review-list empty states; Cognito on the profile page`.

### Task 5: Verify after deploy

- [ ] `curl -s -X POST https://console.tesserix.app/api/mcp` → 401.
- [ ] Mahesh creates a personal key, runs the Claude Code line from the profile page, and asks Claude to `search_leads` — results come back; `tools/list` matches the table.
- [ ] Then Mahesh creates the Muse and Claude audit keys (audit key → SSM for the next plan).
