# Per-store cost estimates — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** mark8ly's Billing page shows each store's estimated AWS cost (this month to date and last month) beside its revenue, split by the weights Mahesh approved on 2026-12-15 (issue #721).

**Architecture:** The cloud cost snapshot gains mark8ly production's cost **by AWS service** for the current and previous month. A new platform-api module proxies mark8ly's `GET /admin/usage?month=` (live in mark8ly production since `3cbaab70`). A pure console function allocates the service costs across tenants by usage. The Billing page renders a "Cost per store" section.

**Tech Stack:** Go (platform-api), Next.js 16 console, Cost Explorer via the existing cost role, vitest.

**Spec:** Part B of `docs/superpowers/specs/2026-12-15-console-cloud-costs-design.md`, with the weights decided in chat 2026-12-15:

## Allocation (exact rules)

- mark8ly production cost for a month = **every** cost in mark8ly's production account (`MARK8LY_PRODUCTION.account`, 838547582458) for that month: tagged `mark8ly` and untagged alike. Assumption, shown on the page: mark8ly is the only product live in that account.
- Costs are taken **per AWS service** (Cost Explorer `SERVICE` dimension, usage only: record types Credit, Refund, Tax excluded — as the snapshot already does).
- Drivers per tenant, from mark8ly's `/admin/usage` for the same month: `mediaBytes`, `emailsSent`, `customDomains`, `orders`. (`requests` is absent today; when it appears it is ignored by this version.)
- Service → driver:
  - `Amazon Simple Storage Service` → `mediaBytes`
  - `Amazon Simple Email Service` → `emailsSent`
  - `Amazon CloudFront`, `Amazon Route 53`, `AWS Certificate Manager` → `customDomains`
  - every other service → **50 %** split evenly across **active** tenants (`status === "active"`) + **50 %** by `orders`.
- A driver whose total across tenants is 0 falls back to an even split across active tenants. If there are no active tenants, nothing is allocated and the page says so.
- Result per tenant: estimated cost (USD, unrounded until display) for the month, and the per-driver numbers shown beside it.

## Global Constraints

- Snapshot: `CostSnapshot` gains optional `mark8lyByService?: { accountId: string; months: Record<string, Record<string, number>> }` for the current month and the previous full month. Read with one extra `GetCostAndUsage` (filter LINKED_ACCOUNT = the account, usage-only filter, group by SERVICE, all pages). An older snapshot without the field shows "estimates appear after the next cost refresh (within 6 hours)". The account id reaches the console as env `MARK8LY_PRODUCTION_ACCOUNT_ID`, set in `infra/aws/sst.config.ts` from `MARK8LY_PRODUCTION.account` (`infra/aws/iam.ts`); unset → no estimates, page says not configured.
- Infra: add `usage` to `FEDERATION_MARK8LY_MARKETPLACE_API_ENDPOINTS`.
- platform-api: new module `tenantusage` (model on `modules/delivery` / `emailtemplates`): `GET /v1/tenant-usage?source=<slug>&month=YYYY-MM` → mark8ly `GET /admin/usage?month=`, capability `billing`, `source` required and not forwarded, unknown params 400, `month` must match `^\d{4}-\d{2}$` (400), mark8ly `invalid_month` → 400, bare 404 → 501, no slugs → 501. Data passed through as `{ month, generatedAt, tenants: [...] }`.
- Console: `lib/tenant-usage.ts` (types + parser, no imports), `fetchTenantUsage(month)` in `lib/platform-api.ts`, `lib/costs/allocate.ts` (`allocateTenantCosts(serviceCosts: Record<string, number>, tenants: TenantUsage[]): TenantCost[]`, pure).
- Billing page (`app/(console)/mark8ly/billing/`): a "Cost per store" section below the existing views — table: Store (name), Status, Revenue (the store's subscription amount and period from the existing subscriptions read, or "—"), Est. AWS cost this month to date, Est. last month, Orders, Emails, Media (MB), Domains. Sorted by this month's estimate, highest first. A line above: "Estimates: mark8ly production's AWS bill split across stores by usage (storage by media, email by sends, domains by custom domains, everything else half evenly and half by orders). Costs in USD before credits; revenue in its own currency — not converted." Best-effort: failure of the usage or cost read shows a calm note, never breaks the Billing page.
- No AI attribution in git artefacts. Merge only on Mahesh's "merge once green".

## Review Focus

1. A tenant with zero usage still gets its even share of the base (if active); a suspended/archived tenant gets only driver-based shares.
2. All tenants with zero orders: the "by orders" half falls back to even, not to nothing and not NaN.
3. Sum of all tenants' estimates equals the account's cost for the month (within a cent) whenever there is at least one active tenant.
4. A snapshot predating `mark8lyByService` and an unset account env each show their own message, not an error.
5. Revenue and cost currencies are never added or converted.

---

### Task 1: snapshot by service + infra

- [ ] Tests first: `assemble` keeps `mark8lyByService` from a by-service response (pages merged, empty service → skipped); `aws.ts` sends the extra query only when the account env is set (fake client); snapshot type round-trips.
- [ ] Implement in `lib/costs/{assemble,aws}.ts`; `infra/aws/sst.config.ts`: env `MARK8LY_PRODUCTION_ACCOUNT_ID` on the Console, `usage` in the mark8ly endpoints list. Infra typecheck + unit; console checks. Commit `feat(console): mark8ly production costs by AWS service in the cost snapshot`.

### Task 2: platform-api `tenantusage` module

- [ ] Tests first (route table + capability test + handler tests as in `modules/delivery`). Implement; register in `cmd/server/main.go` with `SlugsImplementing("usage")`. `go vet ./...`, `go test ./...` (migrate's Postgres tests may fail locally without a socket — report). Commit `feat(platform-api): tenant usage read for cost estimates`.

### Task 3: allocation + Billing page

- [ ] Tests first: `allocateTenantCosts` (each Review Focus case, the service map, sum-equals-total), parser, `fetchTenantUsage`, Billing page section (render, sort, labels, both failure notes, no currency mixing).
- [ ] Implement; console unit/tsc/lint, console-core tests. Commit `feat(console): estimated AWS cost per store on mark8ly's Billing page`.
