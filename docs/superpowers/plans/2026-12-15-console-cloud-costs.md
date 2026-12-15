# Console Cloud Costs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Platform-rail "Cloud costs" page showing the AWS bill per account and per product (via `sst:app`), month to date, org-wide forecast and the last six months.

**Architecture:** A read-only role in the management account (aws-foundation, Terraform) lets the console server read Cost Explorer. The console assembles one snapshot (pure function over the Cost Explorer answers), stores it in `cloud_cost_snapshots`, and refreshes it on a page view once it is older than 6 hours; a failed refresh falls back to the last snapshot.

**Tech Stack:** Terraform (aws-foundation `org/`), SST v3 (`infra/aws`), Next.js 16 server components, `@aws-sdk/client-sts` / `client-cost-explorer` / `client-organizations` (^3.1188.0, matching the Cognito client), Postgres (migration in `platform-api/migrations`), vitest + PGlite.

**Spec:** `docs/superpowers/specs/2026-12-15-console-cloud-costs-design.md`

## Global Constraints

- Management account `329930151578`; role `tesserix-console-cost-reader`; trust `ArnLike aws:PrincipalArn = arn:aws:iam::916521377677:role/tesserix-platform-production-ConsoleServerApsouth1Role-*`; permissions exactly `ce:GetCostAndUsage`, `ce:GetCostForecast`, `organizations:ListAccounts`.
- Cost allocation tags activated: `sst:app`, `sst:stage`.
- Metric `UnblendedCost`, USD. Product figures exclude record types `Credit`, `Refund`, `Tax`; credits shown once as an org-level line. Forecast org-wide with the same exclusions.
- Group by `LINKED_ACCOUNT` × `TAG sst:app`; empty tag value = "Shared / untagged".
- Window: the last six full months plus the current month to date (Cost Explorer `End` is exclusive).
- Snapshot stale after 6 hours; rows older than 30 days deleted on write.
- Route `platform.costs` at `/platform/costs`, capability `billing`; Platform rail group "Costs" with item "Cloud costs".
- Unset `COST_READER_ROLE_ARN` = "not configured" state; the console must keep working.
- No AI attribution in git artefacts. aws-foundation `org/` is applied by Mahesh. Merge only on Mahesh's "merge once green".

## Review Focus

1. Cost Explorer pages its results (`NextPageToken`) once accounts × products grow: every page must be read, or a product silently disappears.
2. A month with no tagged cost (before activation/backfill) must be marked, not shown as all-shared without comment.
3. Refresh failure with an existing snapshot: the old figures show with "as of" and a notice, never an error page.
4. An account that appears in Cost Explorer but not in `ListAccounts` (closed account): shown by id, not dropped.
5. Amounts arrive as strings with many decimals: summed as numbers, rounded only for display, totals computed from unrounded values.

---

### Task 1: Management-account role and tag activation (aws-foundation)

Separate repo `/Users/mayu/Projects/tesserix/aws-foundation`, its own branch and PR.

**Files:** Create `org/console-costs.tf`; modify `org/` outputs if the stack has an outputs file (else output in the same file).

- [ ] **Step 1:** Write `org/console-costs.tf`: `aws_iam_role.console_cost_reader` (name and trust per Global Constraints, `sts:AssumeRole` action), `aws_iam_role_policy` with exactly the three actions on `*` (Cost Explorer and Organizations reads have no resource-level scoping), `aws_ce_cost_allocation_tag` for `sst:app` and `sst:stage` with `status = "Active"`, `output "console_cost_reader_role_arn"`.
- [ ] **Step 2:** `terraform fmt -check` and `terraform validate` (after `terraform init -backend=false`) in `org/`. Expected: clean.
- [ ] **Step 3:** Commit `feat(org): read-only cost role for the Tesserix console; activate SST cost tags`; push; PR with the apply and backfill commands for Mahesh:
  `terraform apply` in `org/`, then `aws ce start-cost-allocation-tag-backfill --backfill-from <first of the month 12 months ago>T00:00:00Z --profile tesserix-mgmt`.

### Task 2: Console infra and the snapshot table

**Files:** Modify `infra/aws/sst.config.ts` (Console site); create `platform-api/migrations/0063_cloud_cost_snapshots.sql`.

**Interfaces — Produces:** env `COST_READER_ROLE_ARN = "arn:aws:iam::329930151578:role/tesserix-console-cost-reader"` on the console server; table `cloud_cost_snapshots(id bigserial PK, fetched_at timestamptz NOT NULL DEFAULT now(), body jsonb NOT NULL)` with an index on `fetched_at DESC`.

- [ ] **Step 1:** Add the env var and a `permissions` entry `{ actions: ["sts:AssumeRole"], resources: [COST_READER_ROLE_ARN] }` to the Console site (constant beside the other account constants). Migration with the header-comment style of 0062.
- [ ] **Step 2:** `pnpm --filter @tesserix/infra-aws typecheck` and `test:unit`. Expected: clean.
- [ ] **Step 3:** Commit `feat(infra): let the console read the org's costs`.

### Task 3: Assemble, store and refresh

**Files:** Create `apps/console/lib/costs/assemble.ts` (+ `.test.ts`), `apps/console/lib/costs/aws.ts`, `apps/console/lib/costs/snapshot.ts` (+ `.test.ts`, `.integration.test.ts`); modify `apps/console/package.json` (three SDK clients).

**Interfaces — Produces:**
- `type CostRow = { accountId: string; accountName: string; product: string | null; months: Record<string, number>; monthToDate: number }` (`product` null = shared/untagged; `months` keyed `YYYY-MM`).
- `type CostSnapshot = { generatedAt: string; months: string[]; currentMonth: string; untaggedMonths: string[]; rows: CostRow[]; totals: Record<string, number>; monthToDate: number; lastMonth: number; forecast: number | null; credits: Record<string, number> }`.
- `assembleSnapshot(input: { now: Date; usage: GetCostAndUsageResponse[]; credits: GetCostAndUsageResponse[]; forecast: GetCostForecastResponse | null; accounts: { id: string; name: string }[] }): CostSnapshot` (pure).
- `costWindow(now: Date): { start: string; end: string; months: string[]; currentMonth: string }`.
- `fetchCostInputs(now: Date): Promise<Omit<Parameters<typeof assembleSnapshot>[0], "now">>` in `aws.ts` (assumes the role, pages through every `NextPageToken`, Cost Explorer client in `us-east-1`).
- `getCostSnapshot(deps?): Promise<{ state: "not-configured" } | { state: "unavailable" } | { state: "ok"; snapshot: CostSnapshot; fetchedAt: string; stale: boolean }>` in `snapshot.ts` (`stale` true when a refresh failed and an older row is shown).

- [ ] **Step 1: Failing tests** `assemble.test.ts`: `costWindow(2026-12-15)` = start `2026-06-01`, end `2026-12-16`, months `2026-06..2026-11`, current `2026-12`; two pages of usage merge; a `sst:app$` (empty) key becomes `product: null`; amounts sum from strings without rounding; an account missing from `accounts` keeps its id as name; a month whose tagged total is 0 is in `untaggedMonths`; rows sort by `monthToDate` descending; credits come out positive per month; `lastMonth` = total of `2026-11`.
  `snapshot.test.ts` (fake store and fetch): fresh row returned without fetching; stale row refreshed and saved; refresh failure with an old row → `stale: true`; failure with none → `unavailable`; unset env → `not-configured` with no fetch.
  `snapshot.integration.test.ts` (PGlite + migration 0063): save then read latest; rows older than 30 days pruned on save.
- [ ] **Step 2:** Run them. Expected: FAIL (modules missing).
- [ ] **Step 3:** Install the three SDK clients (`pnpm --filter console add @aws-sdk/client-sts@^3.1188.0 @aws-sdk/client-cost-explorer@^3.1188.0 @aws-sdk/client-organizations@^3.1188.0`). Implement. Usage query: `Granularity MONTHLY`, `Metrics ["UnblendedCost"]`, `GroupBy [{DIMENSION LINKED_ACCOUNT},{TAG sst:app}]`, `Filter Not RECORD_TYPE in [Credit, Refund, Tax]`. Credits query: same window, `Filter RECORD_TYPE = Credit`, no group. Forecast: current day to first of next month, `MONTHLY`, same exclusion filter; `null` on the last day of a month or on `DataUnavailableException`.
- [ ] **Step 4:** Tests pass; `pnpm --filter console exec tsc --noEmit` clean.
- [ ] **Step 5:** Commit `feat(console): cloud cost snapshots from Cost Explorer`.

### Task 4: Route, rail and page

**Files:** Modify `packages/console-core/src/routes.ts`, `nav.ts`, `nav.test.ts`, `routes.console.test.ts`, `route-access.test.ts`; create `apps/console/app/(console)/platform/costs/page.tsx`, `costs-view.tsx`, `costs-view.render.test.tsx`.

- [ ] **Step 1: Failing tests:** route `platform.costs` → `/platform/costs`, capability `billing`; Platform rail has group "Costs" (icon `bar-chart`) with "Cloud costs" before "Admin"; render tests for `CostsView`: three figures (month to date, forecast labelled "all accounts", last month), rows "mark8ly · production" and "Shared / untagged · <account>", a column header marked "no product tags" for an untagged month, the credits line, "as of" notice when `stale`, and the not-configured and unavailable states.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement with kit components (page header, summary fields, a table as other platform pages use). Stage label from the account name (`production`/`development`/`platform` → as named). Amounts formatted USD with 2 decimals.
- [ ] **Step 4:** `pnpm --filter console test:unit`, `tsc --noEmit`, `lint`; console-core tests. Expected: green.
- [ ] **Step 5:** Commit `feat(console): cloud costs page on the Platform rail`.

### After merge (Mahesh)

1. Merge and apply the aws-foundation PR, then run the backfill command.
2. Approve the console deploy. The page shows data straight away; the product split fills in as the backfill completes (usually within a day).
