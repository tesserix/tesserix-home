# Billing page, Plan 2 of 4: Cut AI and the monthly AI cap

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mahesh or Samyak can cut one app's AI from the Billing page, and a client app that reaches its monthly AI cap is cut automatically, both within about a minute and without a deploy.

**Architecture:** The gateway re-reads a denylist of caller names from SSM every 60 s and answers a blocked caller 403, keeping the last good list if SSM fails. The list is always derived from one table, `billing_switches` (active `cut-ai` rows → their app's `gateway_actor`), and written by whoever changes that table: the console's switch actions, and the AI usage collector's cap check after each 15-minute copy. Both sit in the platform account with the gateway, so no cross-account role is needed for this switch.

**Tech Stack:** aws-foundation Terraform + the gateway runtime (Node, `node --test`); tesserix-home platform-api (Go), console (Next.js, vitest, pglite), SST infra.

**Spec:** `docs/superpowers/specs/2027-01-01-billing-kill-switches-design.md` (sections "What each switch does" → Cut AI, "The AI cap", "Access and safety"). Plan 1: `docs/superpowers/plans/2027-01-01-billing-kill-switches-1.md`.

## Global Constraints

- Denylist parameter: `/platform/agentgateway/blocked-actors`, type String, a JSON array of caller names, sorted, initial `[]`.
- The gateway never goes down because of the denylist: a missing parameter, an SSM error or bad JSON keeps the last good list (empty at start).
- Cut AI stops one caller; nothing here touches another caller or the gateway's own config.
- Switch actions need `billing` and `kill-switch`, checked live (`checkOperatorCapabilityLive`); a reason of at least 10 characters; production apps also need the app's `id` typed.
- Audit actions: `billing.switch.apply`, `billing.switch.restore`; target `billing/<app id>`; automatic cuts have actor `system:ai-cap` and reason `monthly AI cap of $<cap> reached`.
- A new month does not restore a cut app. A human restore of an app still at or over its cap needs "allow over cap this month" (caps change only by migration).
- `billing_apps` rows and caps change only by migration.
- Git: no AI attribution in commits or PRs.

## Rulings in this plan (from facts found while planning)

1. **No switch role for Cut AI.** The console, the collector and the gateway all run in the platform account (916521377677). They get `ssm:PutParameter` / `ssm:GetParameter` on the one parameter ARN directly. The cross-account `tesserix-console-switch` role is Plan 4's, where it's needed.
2. **The cap check runs in the Go collector** (`platform-api/cmd/aiusagecollect`), not the console: it is the thing that runs every 15 minutes, and it writes to the same database as `billing_apps`.
3. **AI is keyed by caller (`gateway_actor`), not product.** The usage ledger's `service_name` is the full caller name (`collect.go` `attribute`), so the breakdown axis `service` is per caller. Plan 1's `ai_product` stops being read; the column stays (no destructive migration).
4. **A `mtd` window** (calendar month to date, UTC) is added to platform-api's usage API, so the Billing AI column and the cap use the same month.
5. **Notifications are deferred.** The console has no email sender and its bell is ticket-derived. No registry app has an AI cap at launch, so the cap cannot fire yet. This plan shows "near cap" (≥ 80%) and "AI cut by the monthly cap" on the Billing page; email and bell are a follow-up before the first client gets a cap.
6. **`gateway_actor` seeds stay null** until confirmed live. The gateway's code names fe3dr, kora, mothersden, pawsense and roamie callers, none of them in the registry yet, and mark8ly is not among them. Cut AI shows disabled, "no AI caller", for an app without one.

## Review Focus

1. SSM throttled or down for 10 minutes: the gateway keeps serving everyone, and keeps blocking whoever was blocked.
2. Two switches at once (a console cut while the collector's cap check writes): the parameter ends equal to the table's active rows, never missing one.
3. A cut on an app whose caller is also used by another registry row: blocked once; restoring one app doesn't unblock a caller another active cut still needs.
4. The SSM write fails after the row is recorded: the operator sees the failure and the row is rolled back, so the page never says "AI cut" while the gateway still serves.
5. The first collector run of a new month for an app cut last month: it stays cut (no restore), and no duplicate cut row is added.

---

### Task 1: Denylist parameter and gateway read access (aws-foundation)

**Files:**
- Modify: `shared/agentgateway/solo/main.tf` (new `aws_ssm_parameter.blocked_actors`; task role policy; container env)
- Modify: `shared/agentgateway/solo/tests/ecs.tftest.hcl` (assertions)

**Interfaces:**
- Produces: parameter `/platform/agentgateway/blocked-actors`; env `BLOCKED_ACTORS_PARAMETER` on the adapter container.

- [ ] **Step 1: Write the failing Terraform test**: in `ecs.tftest.hcl` (plan-mode run, pattern of the file's existing runs) assert the parameter's name and `type = "String"`, that the adapter container's environment has `BLOCKED_ACTORS_PARAMETER` = that name, and that the task role policy allows `ssm:GetParameter` on exactly that parameter's ARN.
- [ ] **Step 2: Run, expect FAIL**: `cd shared/agentgateway/solo && terraform test` → the new assertions fail.
- [ ] **Step 3: Implement.** `aws_ssm_parameter "blocked_actors"`: value `"[]"`, `lifecycle { ignore_changes = [value] }` (the console and collector own the value), tags as the module's. Add `ssm:GetParameter` on its ARN to the task role's policy. Add the env var to the `adapter` container.
- [ ] **Step 4: Run, expect PASS**: `terraform test`; `terraform validate`.
- [ ] **Step 5: Commit**: `feat(agentgateway): blocked-actors denylist parameter, readable by the gateway`

### Task 2: The gateway honours the denylist (aws-foundation runtime)

**Files:**
- Modify: `shared/agentgateway/runtime/controls.mjs` (`blockedActors`), `controls.test.mjs`
- Modify: `shared/agentgateway/runtime/solo.mjs` (new last `handler` parameter, check after `identify`), `solo.test.mjs`
- Modify: `shared/agentgateway/runtime/package.json`, `package-lock.json` (`@aws-sdk/client-ssm`, pinned exactly like the other `@aws-sdk` entries)

**Interfaces:**
- Consumes: env `BLOCKED_ACTORS_PARAMETER` (Task 1).
- Produces:
```js
// Returns isBlocked(actor) => Promise<boolean>. read() => Promise<string|undefined> (the parameter's value).
export function blockedActors({ read = readParameter, ttlMs = 60_000, now = Date.now } = {})
```

- [ ] **Step 1: Write the failing tests** in `controls.test.mjs`:
  - a listed actor is blocked, an unlisted one is not
  - the list is re-read after `ttlMs` and not before (count `read` calls with a fake `now`)
  - `read` throwing, resolving `undefined`, or returning invalid JSON or a non-array keeps the last good list (start: nothing blocked)
  - no `BLOCKED_ACTORS_PARAMETER` → the default reader returns `undefined` and calls no AWS API

  In `solo.test.mjs` (pattern of the existing `handler(false, …)` tests, passing an `identify` that returns `'roamie-api-production'` and `isBlocked` as the new last argument):
  - a blocked caller gets 403 with body `{"error":{"type":"blocked","message":"This app's AI access is switched off."}}`, the upstream `send` is never called, and the written event has `guard: 'blocked'` and `blockedBy: 'kill-switch'`
  - an unblocked caller proceeds as before
- [ ] **Step 2: Run, expect FAIL**: `cd shared/agentgateway/runtime && npm test`.
- [ ] **Step 3: Implement** `blockedActors` (one cached `Set`, a refresh promise shared by concurrent callers so one TTL expiry makes one SSM call) and `readParameter` (`GetParameterCommand`; `ParameterNotFound` → `undefined`). In `solo.mjs`, after `eventLog.actor = actor;`: if `await isBlocked(actor)`, set the two event fields and return the 403. The `solo.mjs` module-level `handler(true)` / `handler(false)` calls keep working through the default.
- [ ] **Step 4: Run, expect PASS**: `npm test`; `node --input-type=module -e "await import('./solo.mjs')"` (the Dockerfile's smoke check, which needs no new file in its `COPY` list since the code lives in `controls.mjs`).
- [ ] **Step 5: Commit and open the aws-foundation PR**: `feat(agentgateway): 403 callers on the blocked-actors denylist`. PR body: deploy order, Terraform apply (parameter and permission) before the adapter image rolls out; the runtime treats a missing parameter as empty either way.

### Task 3: A month-to-date usage window (platform-api + console types)

**Files:**
- Modify: `platform-api/internal/modules/aiusage/internal/domain/query.go` (+ its test file), `apps/console/lib/ai-usage.ts` (`AiUsageWindow`, and the parser's accepted windows), `apps/console/lib/ai-usage.test.ts`

**Interfaces:**
- Produces: window key `"mtd"`; `Window.Since(now)` = first instant of `now`'s UTC month; bucket 24h.

- [ ] **Step 1: Write the failing tests**: Go, `ParseWindow("mtd")` succeeds and `.Since(2027-01-15T10:30Z)` is `2027-01-01T00:00Z`, and `.Since(2027-03-01T00:00Z)` is `2027-03-01T00:00Z`; the error message lists `mtd`. Console, a breakdown body with `window: "mtd"` parses.
- [ ] **Step 2: Run, expect FAIL**: `cd platform-api && go test ./internal/modules/aiusage/...`; `cd apps/console && npx vitest run lib/ai-usage.test.ts`.
- [ ] **Step 3: Implement**: a `MonthToDate bool` on `Window` (set only for `mtd`) that `Since` checks; add the key to the console's window union and validator.
- [ ] **Step 4: Run, expect PASS** (same commands).
- [ ] **Step 5: Commit**: `feat(ai-usage): month-to-date window`

### Task 4: Switch records and the caller column (migration + console registry)

**Files:**
- Create: `platform-api/migrations/0073_billing_switches.sql`
- Modify: `apps/console/lib/app-costs/registry.ts` (+ `registry.integration.test.ts`)

**Interfaces:**
- Produces:
```sql
ALTER TABLE billing_apps ADD COLUMN IF NOT EXISTS gateway_actor text UNIQUE;
CREATE TABLE IF NOT EXISTS billing_switches (
  id bigserial PRIMARY KEY,
  app_id text NOT NULL REFERENCES billing_apps (id),
  switch text NOT NULL CHECK (switch IN ('cut-ai')),   -- Plans 3–4 widen this
  actor text NOT NULL, reason text NOT NULL CHECK (length(reason) >= 10),
  applied_at timestamptz NOT NULL DEFAULT now(),
  restored_at timestamptz, restored_by text, restore_reason text,
  over_cap_month text CHECK (over_cap_month ~ '^\d{4}-\d{2}$')  -- set by a restore that allows over cap
);
CREATE UNIQUE INDEX IF NOT EXISTS billing_switches_one_active ON billing_switches (app_id, switch) WHERE restored_at IS NULL;
```
```ts
// BillingApp gains: readonly gatewayActor: string | null;
export interface ActiveSwitch { appId: string; switch: "cut-ai"; actor: string; reason: string; appliedAt: string }
export async function listActiveSwitches(): Promise<ActiveSwitch[]>;
```

- [ ] **Step 1: Write the failing integration test**: load 0072 then 0073 twice each. `listBillingApps()` rows carry `gatewayActor: null`. A second active `cut-ai` row for the same app violates `billing_switches_one_active`; after setting `restored_at` on the first, a new one inserts. `listActiveSwitches()` returns only unrestored rows.
- [ ] **Step 2: Run, expect FAIL**: `cd apps/console && npx vitest run lib/app-costs/registry.integration.test.ts`.
- [ ] **Step 3: Implement** the migration (header comment: switch rows are the source of truth for the gateway denylist) and the two reads.
- [ ] **Step 4: Run, expect PASS**, plus `npx vitest run lib/db/migration-idempotency`.
- [ ] **Step 5: Commit**: `feat(console): billing_switches, and the gateway caller per app`

### Task 5: Writing the denylist from the table (console)

**Files:**
- Create: `apps/console/lib/app-switches/denylist.ts`, `denylist.test.ts`
- Modify: `apps/console/package.json`, `pnpm-lock.yaml` (`@aws-sdk/client-ssm`)
- Modify: `infra/aws/sst.config.ts` (console site: env `BLOCKED_ACTORS_PARAMETER`; `ssm:GetParameter`, `ssm:PutParameter` on that parameter's ARN)

**Interfaces:**
- Produces:
```ts
/** The denylist the table implies: every gateway_actor with an active cut-ai row, sorted, unique. */
export function blockedList(rows: readonly { gatewayActor: string | null }[]): string[];
/** Inside the caller's transaction: read the active rows, PutParameter (Overwrite) the list. Throws on SSM failure. */
export async function writeDenylist(query: TxQuery, put?: (value: string) => Promise<void>): Promise<string[]>;
```

- [ ] **Step 1: Write the failing tests**: `blockedList` sorts, dedupes, and drops null actors. `writeDenylist` with a fake `put` writes `JSON.stringify(blockedList(...))`. With no `BLOCKED_ACTORS_PARAMETER` set, the default `put` throws `DenylistNotConfiguredError`.
- [ ] **Step 2: Run, expect FAIL**: `npx vitest run lib/app-switches`.
- [ ] **Step 3: Implement** with `@aws-sdk/client-ssm`, added to `apps/console/package.json` at the same `^3.1190.0` range as the console's other `@aws-sdk/client-*` dependencies (Cost Explorer, STS). Add the infra env and permissions.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit**: `feat(console): write the gateway denylist from active switches`

### Task 6: Cut AI and Restore actions (console)

**Files:**
- Create: `apps/console/app/(console)/platform/billing/actions.ts`, `actions.test.ts`

**Interfaces:**
- Consumes: `listBillingApps`, `writeDenylist`, `tesserixTx`, `auditedOperation`, `checkOperatorCapabilityLive`.
- Produces:
```ts
export type SwitchResult = { ok: true } | { ok: false; message: string };
export async function cutAiAction(input: { appId: string; reason: string; confirm: string }): Promise<SwitchResult>;
export async function restoreAiAction(input: { appId: string; reason: string; confirm: string; allowOverCap: boolean }): Promise<SwitchResult>;
```

- [ ] **Step 1: Write the failing tests** (pattern of `mark8ly/maintenance/actions.test.ts`), one per rule:
  - Refused without `billing` or without `kill-switch`, with a refusal audited.
  - A reason under 10 characters (trimmed) is refused: "Give a reason of at least 10 characters."
  - A production app with `confirm !== app.id` is refused: "Type <id> to confirm."
  - An app with no `gatewayActor` is refused: "This app has no AI caller to cut."
  - A cut inserts the row, writes the list, and audits `billing.switch.apply` with target `billing/<id>` and summary `{ switch: "cut-ai", reason }`.
  - A second cut of a cut app is refused: "AI is already cut for this app."
  - The SSM write failing rolls the row back and returns "The gateway's list wasn't updated, so nothing was switched. Try again."
  - Restore sets `restored_at`, `restored_by` and `restore_reason`, writes the list, and audits `billing.switch.restore`.
  - Restore of an app at or over its cap this month without `allowOverCap` is refused: "This app is over its AI cap this month. Tick allow over cap to restore it."
  - With `allowOverCap`, the restore sets `over_cap_month` to the current UTC month.
- [ ] **Step 2: Run, expect FAIL**: `npx vitest run "app/(console)/platform/billing/actions.test.ts"`.
- [ ] **Step 3: Implement.** Row change and `writeDenylist` in one `tesserixTx`, so an SSM failure aborts the transaction. Month-to-date cost for the cap check: `fetchAiUsageBreakdown("service", { window: "mtd" })`, the row keyed by `gatewayActor`. `revalidatePath("/platform/billing")` on success.
- [ ] **Step 4: Run, expect PASS**, plus `npx vitest run capability-coverage` (the guard must see both actions gated).
- [ ] **Step 5: Commit**: `feat(console): Cut AI and Restore on the Billing page`

### Task 7: Status, AI this month and the switch dialog (console UI)

**Files:**
- Modify: `apps/console/lib/app-costs/true-cost.ts` (+ test: `ai` keyed by `gatewayActor` from a `service`/`mtd` breakdown; `ai.thisMonth`, `ai.capUsd`, `ai.capUsedPct`)
- Modify: `apps/console/app/(console)/platform/billing/page.tsx`, `billing-view.tsx`, `billing-table.tsx`, `billing-view.render.test.tsx`
- Create: `apps/console/app/(console)/platform/billing/switch-dialog.tsx` (+ render test)

**Interfaces:**
- Consumes: `listActiveSwitches`, `cutAiAction`, `restoreAiAction`, `DestructiveConfirmDialog`.

- [ ] **Step 1: Write the failing tests:**
  - The AI column reads "AI · this month". A capped app shows `$12.00 of $50.00 (24%)` and "near cap" at ≥ 80%.
  - An app with an active cut shows status "AI cut" with who, when and the reason. A `system:ai-cap` cut reads "AI cut by the monthly cap".
  - Without `canSwitch`, no switch controls render.
  - With `canSwitch`, the row offers "Cut AI…" or "Restore AI…". It's disabled with "no AI caller" when `gatewayActor` is null.
  - The dialog's confirm is disabled until the reason has 10 characters and, for production, the typed id matches. It describes the action exactly: `Block <gatewayActor> at the AI gateway; its calls get 403 within a minute.`
  - The summary tiles add "Apps switched off" (the active-switch count).
- [ ] **Step 2: Run, expect FAIL**: `npx vitest run "app/(console)/platform/billing" lib/app-costs`.
- [ ] **Step 3: Implement.** The page adds `listActiveSwitches()` to its parallel reads, fetches `("service", { window: "mtd" })` in place of `("product", { window: "30d" })`, and passes `canSwitch` from the session's capabilities. Update the footnote: AI is this month to date, and is now included in the total (same window as hosting MTD).
- [ ] **Step 4: Run, expect PASS**, then the full `pnpm --filter console test:unit`.
- [ ] **Step 5: Commit**: `feat(console): switch status and Cut AI controls on Billing`

### Task 8: The automatic cap (platform-api collector)

**Files:**
- Create: `platform-api/internal/modules/aiusage/internal/capcheck/capcheck.go`, `capcheck_db_test.go` (pattern of the module's existing `_db_test.go` files)
- Modify: `platform-api/internal/modules/aiusage/collect.go` (export `EnforceCaps`), `platform-api/cmd/aiusagecollect/main.go` (call it after `Collect`; log its error, don't fail the copy)
- Modify: `infra/aws/sst.config.ts` (collector: env `BLOCKED_ACTORS_PARAMETER`, `ssm:GetParameter` + `ssm:PutParameter` on it)

**Interfaces:**
- Produces:
```go
type Put func(ctx context.Context, value string) error
// EnforceCaps cuts every capped app at or over its cap this UTC month, audits each cut, then writes the denylist.
func EnforceCaps(ctx context.Context, db *pgxpool.Pool, put Put, now time.Time) (cut []string, err error)
```

- [ ] **Step 1: Write the failing DB tests**, one per rule:
  - Seed an app with `gateway_actor` and a cap of $10, plus `ai_usage_events` rows with that `service_name` this month totalling $10.00. Expect one active `cut-ai` row with actor `system:ai-cap` and reason `monthly AI cap of $10.00 reached`, one `console_audit_log` row (`billing.switch.apply`, target `billing/<id>`), and `put` called with `["<actor>"]`.
  - $9.99 this month plus $50 last month: no cut.
  - Already cut: no second row, and `put` still writes the same list.
  - `over_cap_month` equal to this month on its last restore: no cut. Last month's value: cut.
  - An app with no cap, or no actor: ignored.
  - `put` failing rolls back the new rows and returns the error.
- [ ] **Step 2: Run, expect FAIL**: `cd platform-api && go test ./internal/modules/aiusage/...` (with the module's test database, as its other `_db_test.go` files need).
- [ ] **Step 3: Implement** in one transaction: select capped apps, sum `cost_usd` from `ai_usage_events` by `service_name` since the month start, insert cuts, insert audit rows, derive the list exactly as Task 5's `blockedList` does (the same `SELECT`), then `put`, then commit. `put` in `main.go` uses the SDK's SSM client.
- [ ] **Step 4: Run, expect PASS**; `go vet ./...`.
- [ ] **Step 5: Commit and open the tesserix-home PR**: `feat(ai-usage): cut an app's AI when it reaches its monthly cap`. PR body:
  - Depends on the aws-foundation PR being applied.
  - Follow-up before any client gets a cap: email and bell notifications (Ruling 5), and setting `gateway_actor` and `ai_cap_usd` by migration once each caller is confirmed live (Ruling 6).
