# Console Billing page with kill switches — design

Status: draft from the owner's earlier decisions (aws-foundation clients-account
brainstorm, 2027-01-01). The owner chose to skip further questions; calls made
by the writer are marked **(writer's call)**.

## Why

Tesserix now hosts apps for clients (YES Hospital first, then Beauty & Cruor,
Mothers Den, co-parenting, HMS client sites) in a shared AWS `clients` account
(326820228159), next to its own products. Mahesh wants one place that shows what
each app really costs and lets him stop an app that is running away with money,
without opening the AWS console or Cloudflare.

Later, the same page is where clients get charged: a flat monthly hosting fee
plus AI usage on top. Nobody is charged yet.

## Goals

1. One page, **Platform → Billing**, listing every app: client apps and Tesserix
   apps, each with its true monthly cost (AWS hosting + AI usage).
2. Kill switches per app: **Offline**, **Stop spend**, **Cut AI**,
   **Full freeze**, and **Restore**.
3. A monthly AI spend cap per client app that cuts its AI automatically when
   hit. This is the only automatic switch.
4. Every switch, manual or automatic, records who, when, which app, which
   switch and a reason in the audit log.
5. Each row links to its entry on the existing **Cloud costs** page.

## Non-goals (this spec)

- Invoicing, payment collection, Stripe products for clients. Cost must be
  shown so that charging can be added later, nothing more.
- Automatic switches other than the AI cap (no "stop spend when AWS cost
  exceeds X").
- Per-tenant cost inside a product (mark8ly stores): that is the Cloud costs
  spec's Part B.
- Replacing the Cloud costs page. It stays as the report and history; Billing is
  the control page.

## Anti-goals (failure even if it works)

- **A kill switch on the shared agent gateway itself**, or anything that can
  take the gateway down for every app. Cut AI stops one app's access, never the
  gateway.
- Anyone other than Mahesh and Samyak able to flip a switch.
- A switch on a Tesserix production app that fires on one mis-click.
- A switch that destroys data. Every switch is reversible by Restore; nothing
  deletes a database, bucket or distribution.
- New Cost Explorer calls on page view (reuse the stored cost snapshot).
- Showing an estimate as if it were a bill.

## Decisions taken by the owner

- One Billing page for client apps **and** Tesserix apps.
- Switches: offline / stop spend / cut AI / full freeze / restore.
- Only Mahesh and Samyak may use them; Tesserix production apps need
  type-to-confirm (type the app name).
- Cloud costs page stays; Billing reuses its `cloud_cost_snapshots` (no extra
  Cost Explorer calls), adds AI spend from gateway usage, links rows to Costs.
- True cost per client, including a share of shared costs, labelled as an
  estimate.
- Pricing model for later: flat monthly hosting fee + AI usage. Not charging
  yet.
- Monthly AI cap per client; hitting it cuts that client's gateway access
  automatically.
- One CMS (platform account), shared by clients; one Postgres in the clients
  account with a database and login per client is recommended but not yet
  built (its cost would be split by database size).

## The app registry

The page needs to know, per app, what it is and how to switch it. A new console
table `billing_apps` **(writer's call: a table seeded by migration, edited only
by migration, not from the UI, so a switch target can't be changed by a click)**:

| field | meaning |
|---|---|
| `id` | slug, e.g. `yes-hospital` |
| `name` | display name |
| `kind` | `client` or `tesserix` |
| `client_name` | for client apps, who it is for |
| `account_id` | AWS account it runs in |
| `cost_key` | the `sst:app` tag value Cloud costs groups by; null for untagged apps |
| `gateway_actor` | agentgateway machine-client name (key of the gateway's `clients` map); null = no AI |
| `production` | true → type-to-confirm |
| `targets` | JSON: what each switch acts on (below) |
| `ai_cap_usd` | monthly AI cap; null = no cap (Tesserix apps) |
| `hosting_fee_usd` | for later charging; null now |

Seed rows at launch: `yes-hospital` (client, clients account, no AI, no cap)
and the Tesserix apps already on Cloud costs (`mark8ly` production and
development, `tesserix-platform`). Kora, Roamie, pawsense, fe3dr, Mothers Den
are added when their AWS targets are confirmed **(writer's call: start small,
add rows as each app's switch targets are checked live)**.

## What each switch does

All AWS actions go through one new role per account,
`tesserix-console-switch`, assumed by the console server role, the same pattern
as `tesserix-console-cost-reader` (aws-foundation `accounts/` creates one per
member account; trust is the console server role's ARN pattern). Its
permissions are limited to the actions below on resources tagged with the
app's `sst:app` **(writer's call: tag-conditioned IAM so a role in the clients
account can only touch client apps' resources it is told about)**.

- **Offline** — visitors get a "temporarily unavailable" page; nothing is
  stopped or deleted. For an SST site, set a flag the site's CloudFront
  function already reads: a CloudFront KeyValueStore key `offline=1` checked
  at the top of the viewer-request function, answering 503 with a short page.
  This needs a one-time SST change per site (add the KV check); until a site
  has it, Offline is shown disabled with "not wired". For mark8ly, Offline
  calls the existing maintenance mode (`manage-maintenance`).
- **Stop spend** — stop what costs money per hour or per request, keep data:
  set reserved concurrency 0 on the app's Lambda functions (server, image
  optimiser, revalidation), scale ECS services to 0, stop RDS instances that
  belong only to this app. Also sets Offline, so visitors see the page rather
  than errors. The previous values (concurrency, desired counts) are saved in
  the switch record for Restore.
- **Cut AI** — stop this app's calls through agentgateway. The gateway gets a
  denylist it re-reads every minute (SSM parameter
  `/platform/agentgateway/blocked-actors`, a JSON list of actor names); a
  blocked actor gets HTTP 403 with a `blocked` reason, and the gateway keeps
  serving everyone else. The console writes the list through the switch role
  in the platform account. **(writer's call: a runtime denylist rather than
  removing the client ID from Terraform, because a kill switch must take
  effect in a minute without a deploy.)**
- **Full freeze** — Stop spend + Cut AI together.
- **Restore** — undo the app's active switches using the saved previous state,
  in reverse order, then clear Offline. Restore never exceeds what was saved
  (it does not guess concurrency or counts).

A switch that fails part-way records which steps succeeded, shows the app as
"partially switched" with the failed step, and Restore undoes the succeeded
steps. No retries in the background.

## The AI cap (automatic)

- The console already copies agentgateway's request log every 15 minutes
  (`lib/ai-usage.ts`). After each copy, for each client app with an
  `ai_cap_usd`, sum this calendar month's estimated cost for its
  `gateway_actor`.
- At 80% of the cap: notify Mahesh and Samyak (console notification + email)
  once per month.
- At 100%: apply Cut AI automatically, actor recorded as `system:ai-cap`,
  reason "monthly AI cap of $X reached", notify both.
- Restore by a human clears it for the rest of the month only if they also
  raise the cap or tick "allow over cap this month"; otherwise the next copy
  cuts it again **(writer's call)**.
- A new month does not automatically restore; a cut app stays cut until a human
  restores it **(writer's call: no surprise spend on the 1st)**.

## True cost per app

Per app, per month (this month to date, last month):

- **Hosting** = Cloud costs' snapshot row for (`account_id`, `cost_key`)
  **plus a share of that account's untagged cost**. In the clients account the
  untagged share is split across client apps by their tagged cost
  **(writer's call; once the shared Postgres exists it is split by database
  size instead, as the owner decided)**. In Tesserix accounts the untagged cost
  is not split (shown once per account as "shared"), because the Cloud costs
  page already presents it that way.
- **AI** = the gateway usage estimate for `gateway_actor` over the same period.
- **Total** = hosting + AI, labelled "estimate" everywhere, with the snapshot's
  "as of" time.
- Shared CMS: its cost (platform account, `sst:app=tesserix-cms`) is shown on
  its own Tesserix row and **not** split across clients yet **(writer's call;
  splitting it needs a usage driver the CMS doesn't record)**.
- Columns reserved for charging later: hosting fee, AI charged, margin. Hidden
  until `hosting_fee_usd` is set on any row.

## Access and safety

- Surface: `billing` capability to see the page (as Cloud costs).
- Switching: a new risk capability **`kill-switch`**, added to
  `packages/platform-auth/src/capabilities.ts` and granted to a new Cognito
  group `kill-switch` containing only Mahesh and Samyak. **Not** given to
  `super-admin` automatically **(writer's call: super-admin today gets every
  operator capability; this one must stay with two named people, so it is
  excluded from super-admin's derived list and granted by its own group)**.
- Every switch action: a reason is required (free text, min 10 characters);
  production apps also require typing the app's `id`. The confirm dialog names
  exactly what will happen (e.g. "Set concurrency 0 on 3 Lambda functions in
  clients (326820228159); show offline page").
- Audit: `billing.switch.apply` / `billing.switch.restore` with app, switch,
  reason, steps and their outcomes; automatic cuts carry actor
  `system:ai-cap`.
- Server actions go through the existing capability-coverage guard test.

## The page

Platform rail → "Costs" group gains **Billing** at `/platform/billing`, above
Cloud costs.

- Top: this month's total across apps (estimate), AI share, number of apps
  switched off.
- Two tables, **Client apps** then **Tesserix apps**: app, client, account,
  hosting (MTD / last month), AI (MTD / cap and % used), total, status
  (Running / Offline / Stopped / AI cut / Frozen / Partially switched), and a
  switches menu. Each row links to its Cloud costs row.
- A switched app shows who switched it, when, and the reason, with Restore.
- States: costs not configured / snapshot stale (as Cloud costs), gateway usage
  unavailable (AI column shows "unavailable", switches still work), switch role
  missing for an account (that app's switches disabled with the reason).
- Console kit components only.

## Work outside the console

- **aws-foundation:** `tesserix-console-switch` role per account (tag-scoped
  permissions above), `sts:AssumeRole` for the console server role; SSM
  parameter `/platform/agentgateway/blocked-actors` (initial `[]`).
- **agentgateway:** read the denylist every 60 s; 403 blocked actors before
  routing; keep the last good list if SSM fails (fail open for the gateway,
  never take it down).
- **Each SST site:** the CloudFront KeyValueStore offline check (YES Hospital
  first). mark8ly uses its maintenance mode instead.

## Build order (writer's call)

1. Registry table + page showing true cost (read-only). Useful on its own.
2. `kill-switch` capability and group; audit actions.
3. Cut AI (gateway denylist) and the AI cap — the switch most likely to be
   needed first, and the only automatic one.
4. Offline (KV check in YES Hospital; mark8ly maintenance).
5. Stop spend, Full freeze, Restore.

## Left to the builder

File layout, table and dialog components within the kit, the exact offline
page copy, migration names, how previous state is stored (a `billing_switches`
table is expected), the IAM policy's exact action list per service.

## Open for the owner

- Kora, Roamie, pawsense, fe3dr, Mothers Den, co-parenting: which get rows at
  launch, and which are client vs Tesserix (Mothers Den and co-parenting are
  client apps; where they run today is not confirmed).
- AI cap amounts per client (none needed until a client uses AI).
