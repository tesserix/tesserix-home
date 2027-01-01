# Billing page, Plan 1 of 4: registry, true cost, kill-switch capability

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A read-only Platform → Billing page listing client and Tesserix apps with their estimated true cost, plus the `kill-switch` capability held only by a dedicated Cognito group.

**Architecture:** A `billing_apps` registry table (migration-seeded) joined in a pure function with the stored Cloud costs snapshot and the gateway's AI usage by product. No new AWS calls. The new capability is defined now so Plans 2–4 only add actions behind it.

**Tech Stack:** Next.js console (`apps/console`), vitest, pglite integration tests, platform-api SQL migrations, `@tesserix/platform-auth`, `@tesserix/console-core`, SST (`infra/aws`).

**Spec:** `docs/superpowers/specs/2027-01-01-billing-kill-switches-design.md`

**The four plans:**
1. This plan: registry, page (read-only), capability and group.
2. Cut AI and the AI cap: aws-foundation SSM denylist and switch role (platform account), agentgateway denylist read, console switch actions, audit, a calendar-month AI window in platform-api.
3. Offline: KeyValueStore check in YES Hospital's SST config, mark8ly via maintenance mode.
4. Stop spend, Full freeze, Restore: per-account switch roles, saved previous state.

## Global Constraints

- Capability strings are a contract: add `kill-switch` once and never rename it.
- `kill-switch` is NOT granted to `super-admin`; only the `kill-switch` Cognito group grants it.
- Costs are labelled "estimate" with the snapshot's "as of" time; no Cost Explorer call on page view.
- Page gate: `billing` capability, as Cloud costs.
- Migrations must be idempotent (`IF NOT EXISTS`, `ON CONFLICT DO NOTHING`); the runner halts on the first failing file.
- Console kit components only; no new UI or chart dependency.
- Git: no AI attribution in commits or PRs.

## Review Focus

1. An app whose `cost_key` has no row in the snapshot (new app, no spend yet) shows $0.00 hosting, not an error or a missing row.
2. The clients account's untagged cost when the client apps' tagged cost is $0: split evenly across client apps, never divided by zero.
3. AI usage unavailable (platform-api down): the page still renders costs, with the AI column showing "unavailable".
4. A snapshot in the "not-configured" or "unavailable" state: the page shows that state, not an empty table that looks like $0.
5. An operator holding `super-admin` alone must not hold `kill-switch`.

---

### Task 1: `kill-switch` capability and Cognito group

**Files:**
- Modify: `packages/platform-auth/src/capabilities.ts` (CAPABILITIES, RISK_CAPABILITIES, GROUP_CAPABILITIES)
- Modify: `packages/platform-auth/src/capabilities.test.ts` (contract list; new group tests)
- Modify: `infra/aws/sst.config.ts` (new `aws.cognito.UserGroup("KillSwitch")` beside `CrmEditor`)
- Modify: `infra/aws/scripts/invite-staff.sh` (`--kill-switch` flag adds the group), `infra/aws/README.md` (group line)

**Interfaces:**
- Produces: capability `"kill-switch"`; exported const `KILL_SWITCH_GROUP = "kill-switch"`.

- [ ] **Step 1: Write the failing tests** in `capabilities.test.ts`:

```ts
describe("kill-switch", () => {
  it("is not held by super-admin alone", () => {
    expect(capabilitiesForGroups(["super-admin"])).not.toContain("kill-switch");
  });
  it("is granted by its own group, and only that", () => {
    expect(capabilitiesForGroups(["kill-switch"])).toEqual(["kill-switch"]);
    expect(capabilitiesForGroups(["super-admin", "kill-switch"])).toContain("kill-switch");
  });
  it("is a risk verb", () => {
    expect(RISK_CAPABILITIES).toContain("kill-switch");
  });
});
```

Add `"kill-switch"` to the expected list in "the capability set is a contract with Zitadel".

- [ ] **Step 2: Run, expect FAIL**: `pnpm --filter @tesserix/platform-auth test:unit -- capabilities` → fails on `kill-switch` not in the type/lists.

- [ ] **Step 3: Implement.** Add `"kill-switch"` after `"manage-development"` in CAPABILITIES with a doc comment (flips an app off; two named people; not super-admin) and to RISK_CAPABILITIES. In GROUP_CAPABILITIES, exclude it from super-admin's filter alongside MACHINE_CAPABILITIES, and add `[KILL_SWITCH_GROUP]: ["kill-switch"]`. Export `KILL_SWITCH_GROUP` beside `SUPER_ADMIN_GROUP` (the package index re-exports the module).

- [ ] **Step 4: Run, expect PASS**: same command; then `pnpm --filter console test:unit -- capability-coverage` still passes.

- [ ] **Step 5: Infra.** Add the Cognito group (`name: "kill-switch"`, description "Mahesh and Samyak: may switch apps off from Billing") in `sst.config.ts`; `--kill-switch` in `invite-staff.sh` (same pattern as `--crm-editor`); README line under the groups. Check: `cd infra/aws && npx tsc --noEmit` passes.

- [ ] **Step 6: Commit**: `git commit -m "feat(auth): kill-switch capability, held only by its own Cognito group"`

### Task 2: `billing_apps` registry

**Files:**
- Create: `platform-api/migrations/0072_billing_apps.sql`
- Create: `apps/console/lib/app-costs/registry.ts`, `apps/console/lib/app-costs/registry.integration.test.ts`

**Interfaces:**
- Produces:
```ts
export interface BillingApp {
  id: string; name: string; kind: "client" | "tesserix"; clientName: string | null;
  accountId: string; costKey: string | null; aiProduct: string | null;
  production: boolean; aiCapUsd: number | null; hostingFeeUsd: number | null;
}
export async function listBillingApps(): Promise<BillingApp[]>; // ordered kind ('client' first), then name
```

- [ ] **Step 1: Write the failing integration test** (pglite, pattern of `lib/costs/snapshot.integration.test.ts`): load `0072_billing_apps.sql` twice (idempotency), then assert `listBillingApps()` returns `yes-hospital` first with `{ kind: "client", clientName: "YES Hospital & Research Centre", accountId: "326820228159", costKey: "yes-hospital", aiProduct: null, production: true, aiCapUsd: null }`, followed by the Tesserix rows.

- [ ] **Step 2: Run, expect FAIL**: `pnpm --filter console test:unit -- registry.integration` → file/table missing.

- [ ] **Step 3: Write the migration.** `CREATE TABLE IF NOT EXISTS billing_apps` with the spec's columns except `targets` and `gateway_actor` (Plans 2–4 add them): `id text PRIMARY KEY`, `name text NOT NULL`, `kind text NOT NULL CHECK (kind IN ('client','tesserix'))`, `client_name text`, `account_id text NOT NULL`, `cost_key text`, `ai_product text`, `production boolean NOT NULL DEFAULT true`, `ai_cap_usd numeric(10,2)`, `hosting_fee_usd numeric(10,2)`, `created_at timestamptz NOT NULL DEFAULT now()`. Seed with `INSERT … ON CONFLICT (id) DO NOTHING`:
  - `yes-hospital`, client, "YES Hospital & Research Centre", `326820228159`, cost_key `yes-hospital`
  - `mark8ly-production`, tesserix, `838547582458`, cost_key `mark8ly`, ai_product `mark8ly`
  - `mark8ly-development`, tesserix, `737498657979`, cost_key `mark8ly`, ai_product null, production false
  - `tesserix-platform`, tesserix, `916521377677`, cost_key `tesserix-platform`
  - `tesserix-cms`, tesserix, `916521377677`, cost_key `tesserix-cms`

  Header comment: rows change only by migration, so a switch target cannot be edited from the UI (spec, "The app registry").

- [ ] **Step 4: Implement `listBillingApps`** with `tesserixQuery`, mapping snake_case to the interface and `numeric` strings to numbers.

- [ ] **Step 5: Run, expect PASS**; also `pnpm --filter console test:unit -- migration-idempotency`.

- [ ] **Step 6: Commit**: `git commit -m "feat(console): billing_apps registry of client and Tesserix apps"`

### Task 3: True cost per app (pure)

**Files:**
- Create: `apps/console/lib/app-costs/true-cost.ts`, `apps/console/lib/app-costs/true-cost.test.ts`

**Interfaces:**
- Consumes: `BillingApp` (Task 2); `CostSnapshot` from `lib/costs/assemble.ts`; `AiUsageBreakdownRow` from `lib/ai-usage.ts`.
- Produces:
```ts
export interface AppCostRow {
  app: BillingApp;
  hosting: { monthToDate: number; lastMonth: number; sharedMonthToDate: number; sharedLastMonth: number };
  ai: { last30Days: number } | "unavailable" | null; // null = app has no aiProduct
  totalMonthToDate: number; // hosting MTD + shared MTD (AI excluded: different window)
}
export function appCosts(apps: BillingApp[], snapshot: CostSnapshot, ai: AiUsageBreakdownRow[] | "unavailable"): AppCostRow[];
```

- [ ] **Step 1: Write the failing tests**, one per rule:
  - hosting = snapshot row (`accountId`, `product === costKey`), MTD and last full month; an app with no matching row gets 0.
  - clients account (`326820228159`) untagged row (`product === null`) is split across `kind === "client"` apps in proportion to their tagged MTD (and separately last month); when every client app's tagged cost is 0, split evenly.
  - Tesserix apps get `shared* = 0` (shared cost stays on Cloud costs).
  - `ai` is the breakdown row whose `key === aiProduct` (`costUsd`), 0 if none; `null` when `aiProduct` is null; `"unavailable"` passes through for apps with an `aiProduct`.
  - `totalMonthToDate = hosting.monthToDate + hosting.sharedMonthToDate`.

- [ ] **Step 2: Run, expect FAIL**: `pnpm --filter console test:unit -- true-cost`.

- [ ] **Step 3: Implement `appCosts`**; last full month is `snapshot.months[snapshot.months.length - 1]`.

- [ ] **Step 4: Run, expect PASS.**

- [ ] **Step 5: Commit**: `git commit -m "feat(console): true cost per app from the cost snapshot and AI usage"`

### Task 4: Route, rail entry and the Billing page

**Files:**
- Modify: `packages/console-core/src/routes.ts` (`"platform.billing": { mobile: "/platform/billing", capability: "billing" }`), `packages/console-core/src/nav.ts` (Costs group items: Billing first, then Cloud costs), and the route/nav tests that enumerate entries (`nav.test.ts`, `routes.console.test.ts`, `route-access.test.ts`)
- Create: `apps/console/app/(console)/platform/billing/page.tsx`, `billing-view.tsx`, `billing-view.render.test.tsx`

**Interfaces:**
- Consumes: `getCostSnapshot()` (`lib/costs/snapshot.ts`), `fetchAiUsageBreakdown("product", { window: "30d" })` (`lib/platform-api.ts`), `listBillingApps()`, `appCosts()`.

- [ ] **Step 1: Write the failing render tests** (`billing-view.render.test.tsx`, pattern of `costs-view.render.test.tsx`):
  - "ok" state renders a **Client apps** table before **Tesserix apps**; the YES Hospital row shows hosting MTD, last month, shared share and total, each formatted as USD, and "estimate · as of <time>".
  - AI "unavailable" renders the word "unavailable" in the AI column and still renders hosting figures.
  - `not-configured` and `unavailable` snapshot states render their notices (reuse Cloud costs' copy), not a table.
  - Each row links to `/platform/costs?account=<accountId>&product=<costKey>`.
  - Status column shows "Running" for every row (switches arrive in Plans 2–4).

- [ ] **Step 2: Run, expect FAIL**: `pnpm --filter console test:unit -- billing-view`.

- [ ] **Step 3: Add the route and nav entry**; update the enumerating tests. Run `pnpm --filter @tesserix/console-core test:unit` → PASS.

- [ ] **Step 4: Implement `page.tsx`** (server component, `dynamic = "force-dynamic"`): read snapshot, apps and AI in parallel; AI failure → `"unavailable"` (log the error name only). Header "Billing", description "What each app costs to run, client apps and Tesserix apps. Switches to take an app offline arrive here." Implement `billing-view.tsx` with the console kit's page header, summary fields (this month's total across apps, count of client apps) and table.

- [ ] **Step 5: Run, expect PASS**: `pnpm --filter console test:unit -- billing-view` and the full `pnpm --filter console test:unit`.

- [ ] **Step 6: Commit and open the PR**: `git commit -m "feat(console): Platform Billing page with true cost per app"`. PR body lists the deploy precondition: create the `kill-switch` group (SST deploy) and add Mahesh and Samyak to it with `invite-staff.sh … --kill-switch` or the Cognito console.
