# Console cloud costs — design

## Why

Mahesh wants to see what each product costs to run, across every AWS account,
in the console: mark8ly in development and production, the platform itself,
and eventually each mark8ly tenant. The console's Billing surfaces show money
coming in (plans, Stripe); this adds money going out, so cost sits next to
revenue.

## Two parts

- **A. Cloud costs (this spec, build now).** A Platform-rail page with the AWS
  bill per account and per product, this month and the last six.
- **B. Per-tenant cost estimates (outline only).** On mark8ly's Billing page,
  an estimated cost per tenant beside its revenue. Waits on mark8ly#1339
  (`GET /admin/usage`); gets its own spec and plan when that lands.

## Goals (A)

- One page answers "what did each product cost, per environment, per month".
- Month to date, AWS's org-wide forecast for the month end, and the last six full
  months.
- Honest about what it cannot attribute: cost with no product tag shows as
  "Shared / untagged" per account, never spread silently.

## Non-goals

- Budgets and alerts (aws-foundation `org/cost.tf` already has them).
- Per-resource drill-down, Cost and Usage Reports, Athena.
- Non-AWS costs (Stripe fees, Anthropic, Apify, domains).
- Helivanta and co-parenting product attribution: they are not deployed with
  SST, so they carry no `sst:app` tag and land in "Shared / untagged" until
  they are tagged. Noted on the page, fixed later by a cost category if wanted.

## Anti-goals

- A Cost Explorer call on every page view (each call costs USD 0.01 and the
  data only changes about daily).
- Showing an estimate as if it were a bill.

## Decisions

**Data source.** AWS Cost Explorer `GetCostAndUsage` in the management
account (329930151578), which sees the whole organisation. Metric
`UnblendedCost`, USD as AWS bills it. Usage only: record types `Credit`,
`Refund` and `Tax` are excluded from the product figures; credits applied in a
month are shown once as an org-level line, so the page still reconciles with
the invoice. Month end forecast from `GetCostForecast`, same metric and the same record
types excluded. It cannot be grouped, so it is one org-wide figure and is
labelled that way; the table's current-month column is month to date, never
projected.

**Grouping.** `LINKED_ACCOUNT` × `TAG sst:app`. SST already stamps every
resource it deploys with `sst:app` and `sst:stage` (checked: 44 mark8ly
resources in production, 49 in development). Stage follows from the account
(production account → production, development → development; the platform
account runs production only), so the second tag is not needed for grouping.
Account names come from AWS Organizations `ListAccounts`. Every account with
cost in the window is listed (Cost Explorer only returns those); the
management account's own spend is its "Shared / untagged" row like any other.

**Tag activation.** `sst:app` and `sst:stage` are known to Billing but
`Inactive` (last used 2026-12-01). They are activated with
`aws_ce_cost_allocation_tag` in aws-foundation `org/`. Tags count only from
activation, so a one-time backfill request
(`StartCostAllocationTagBackfill`, up to 12 months) follows the apply. Per month
column: a month with no tagged cost at all is marked "no product tags" in its
header; a footnote says product tags were switched on in December 2026 and
backfilled, so a month split oddly is a tagging artefact, not a real shift.

**Access.** A role in the management account, `tesserix-console-cost-reader`,
in aws-foundation `org/`:
- permissions: `ce:GetCostAndUsage`, `ce:GetCostForecast`,
  `organizations:ListAccounts`; nothing else.
- trust: the platform account (916521377677), with `ArnLike` on
  `aws:PrincipalArn` =
  `arn:aws:iam::916521377677:role/tesserix-platform-production-ConsoleServerApsouth1Role-*`
  (checked live: SST names the role that and appends a random suffix). If SST
  ever renames it, AssumeRole fails, the page shows "unavailable" and the
  server log names the error; the fix is this one pattern.

The console server role gets `sts:AssumeRole` on that one ARN; the ARN reaches
the console as `COST_READER_ROLE_ARN`. Unset means the page says costs are not
configured (the console must keep working without it).

aws-foundation `org/` is applied by hand (no CI for it); Mahesh runs the apply
and the backfill request.

**Network.** The console server runs in the platform VPC's private subnets,
whose default route is the `platform-nat` instance, so STS and the Cost
Explorer endpoint (us-east-1 only) are reachable; no network change.

**Snapshot, not cache.** The assembled result (the table, the three figures,
the credits line) is stored as one row in the console database
(`cloud_cost_snapshots`: `fetched_at`, `body jsonb`). A page view reads the
latest row; if it is older than 6 hours the server refreshes it first (a few
Cost Explorer calls) and, should the refresh fail, shows the previous snapshot
with "as of <time>" and a notice. No snapshot and a failed refresh is the
"unavailable" state. Survives deploys and cold Lambdas; concurrent refreshes
at worst cost a few extra cents. Old rows are kept for 30 days.

**Placement and access.** Platform rail, a new "Costs" group with one item,
"Cloud costs", at `/platform/costs`. Capability `billing` (super-admin only
today), the same one mark8ly's Billing uses. Reads are not audited, as with
other console reads.

**The page.**
- Three figures across the top: month to date, forecast for the month end (org-wide),
  last month.
- A table: one row per product and account (e.g. "mark8ly · production",
  "mark8ly · development", "tesserix-platform · production"), plus one
  "Shared / untagged" row per account; columns for the last six full months
  and the current month to date; a total row; and a credits line when any were
  applied.
- Rows sorted by month-to-date cost, highest first.
- States: not configured; Cost Explorer unavailable (with the time of the last
  good read if any); no tagged cost yet (explains activation and backfill).
- Built from the console kit (page header, summary fields, table, surface
  states), no new chart dependency.

## Part B outline (for its own spec)

mark8ly production cost for a month = its `sst:app=mark8ly` cost in the
production account, plus a share of that account's untagged cost (the RDS
instance and network are foundation-owned and untagged). Split across tenants
by the drivers mark8ly#1339 returns (requests, media bytes, emails, custom
domains), each driver weighted by the AWS service it drives. Shown as an
estimate, next to the tenant's revenue on mark8ly's Billing page. Open
questions for that spec: the weights, and how to share the RDS cost with the
other products in the production account.

## Left to the builder

File layout, the cache mechanism's exact form, table component choice within
the kit, copy wording beyond what is fixed above.
