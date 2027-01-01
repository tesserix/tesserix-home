# Billing page, Plan 4 of 4: Stop spend, Full freeze, Restore

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From the Billing page, Mahesh or Samyak can do three things:
- **Stop spend:** stop what an app costs per hour or per request, keep its data, and show visitors the offline page.
- **Full freeze:** Stop spend plus Cut AI.
- **Restore:** undo whatever is active on the app, from the state saved when it was switched.

**Architecture:** Stop spend is two switch rows: the existing `offline` row (Plan 3) and a new `stop-spend` row. The `stop-spend` row saves what it changed (`saved_state`) and each step's outcome (`steps`), so a failure part-way can be undone.

Stop spend runs in three stages:
1. One transaction records the row as `applying`.
2. The steps run outside it, one per resource.
3. A second transaction marks the row `on`, or `partial` with the failed step.

So the table never loses track of something that was changed.

**Stop-spend drivers:**
- **Lambda:** YES Hospital. Saves each function's reserved concurrency, then sets it to 0.
- **Dev runtime:** mark8ly development. Dispatches mark8ly's existing snapshotted `dev-runtime.mjs` stop and start.

**Full freeze** is Stop spend, then Cut AI. **Restore** undoes active switches in reverse order: Cut AI, then Stop spend, then Offline.

**Tech Stack:** aws-foundation Terraform (`security/clients`); tesserix-home console (Next.js, vitest, pglite), platform-api migrations.

**Spec:** `docs/superpowers/specs/2027-01-01-billing-kill-switches-design.md`, sections "What each switch does" (Stop spend, Full freeze, Restore, partial failure), "Access and safety" and "The page". Plans 1–3 are in `docs/superpowers/plans/`.

## Global Constraints

- Stop spend keeps data. It never deletes, scales storage, or stops a database.
- Restore never exceeds what was saved, and never guesses concurrency or counts. If a function was unreserved before, Restore deletes its reserved concurrency; if it had a value, Restore puts that value back.
- A failed step is recorded and shown. There are no background retries. Restore undoes the steps that succeeded.
- The gates match Plans 2 and 3:
  - `billing` and `kill-switch`, checked live;
  - a reason of at least 10 characters;
  - the app's `id` typed for production apps;
  - the same advisory lock.
- The confirm dialog says exactly what will happen, for example "Set reserved concurrency 0 on yes-hospital's Lambda functions (server, image optimiser, revalidation) in clients (326820228159), and show the offline page".
- Audit uses `billing.switch.apply` / `billing.switch.restore`, target `billing/<app id>`. Summaries are `{ stop_spend: 1 }`, `{ freeze: 1 }`, `{ restore_all: 1 }`, plus `{ steps_failed: n }` when there are failures.
- An app whose `stop_target` is null shows Stop spend and Full freeze disabled, with "not wired".
- Git: no AI attribution in commits or PRs.

## Rulings in this plan (from facts found while planning)

1. **Stop spend = Offline + stop-spend, as two rows.** Stop spend first turns on the app's Offline, reusing Plan 3's action core, if it isn't already on. It then runs the stop steps. "Resume spend" undoes only the stop-spend row and leaves the app offline; "Restore everything" clears all of them. This keeps Plan 3's ownership rules for Offline unchanged.
2. **YES Hospital: three functions, not four.**
   - Concurrency 0 goes on the server, the image optimiser, and the revalidation subscriber.
   - The revalidation seeder is left alone, because it runs only during deploys, and blocking it would break the next deploy.
   - The DynamoDB table (pay per request), the SQS queue, S3 and CloudFront cost nothing idle, or are already behind Offline, so they are untouched.
   - Today none of the functions has reserved concurrency (`None`), so Restore will delete it. The clients account's concurrency limit is 10; reserving 0 takes nothing from that pool.
3. **Functions are found by tag, and IAM is tag-scoped.**
   - `stop_target` = `lambda:<sst:app>:<sst:stage>`.
   - The driver lists functions with `tag:GetResources` (filter `sst:app`, `sst:stage`, resource type `lambda:function`), then drops names containing `RevalidationSeeder`.
   - The switch role gains `lambda:GetFunctionConcurrency`, `PutFunctionConcurrency` and `DeleteFunctionConcurrency` on `function:*`, with the condition `aws:ResourceTag/sst:app` in `var.stop_spend_apps` (`["yes-hospital"]`).
   - It also gains `tag:GetResources` on `*`. That is read-only, and the API supports no resource scoping.
   - The subscriber's name doesn't start with `yes-hospital-`, so name patterns can't scope it; tags can. Task 1 checks the condition with `iam simulate-custom-policy`. If Lambda ignores `aws:ResourceTag` on these actions, the fallback is to list the three function ARNs.
4. **mark8ly development uses its own dev runtime.** `stop_target` = `dev-runtime:mark8ly`. Stop spend dispatches `dispatchDevRuntime("stop")` and Restore dispatches `"start"`. That script already saves and checks ECS desired counts and Lambda concurrency in SSM, and refuses any account other than development.
   - The dispatch is asynchronous, so its step reads "requested" and the row links to the recent runs.
   - The Maintenance page's development **Start** refuses while a stop-spend row is active: "Billing has stopped spend for mark8ly development. Bring it back from the Billing page."
   - The scheduled overnight stop is harmless, because it only stops.
5. **mark8ly production and the Tesserix platform apps are not wired.** No snapshotted stop exists for production, and stopping the product that pays for everything is not a billing switch. They show "not wired". Offline, through maintenance, stays available for mark8ly production.
6. **Status words** follow the spec: Running / Offline / Stopped / AI cut / Frozen / Partially switched. An app with stop-spend `on` and Cut AI shows "Frozen". With stop-spend `on` alone it shows "Stopped" (Offline is implied). A `partial` or `applying` row shows "Partially switched: <failed step>".

## Review Focus

1. **A step fails after others succeeded.** The row is `partial`, the page names the failed step, and Restore undoes only the succeeded steps.
2. **The process dies between "applying" and the second transaction.** The row stays `applying` with its `saved_state`. The page shows "Partially switched (unknown)", and Restore still puts back what was saved.
3. **A function's concurrency is changed by hand (or by a deploy) while stopped.** Restore puts back the saved value and never reads the current value as "previous".
4. **A redeploy of YES Hospital while stopped.** SST doesn't manage reserved concurrency unless it is set in config, so a deploy leaves 0 in place. Task 7's live check confirms this.
5. **Full freeze where Cut AI fails** (the app has no AI caller). Stop spend stands, and the result says Cut AI was skipped and why. It is not reported as a freeze failure.

---

### Task 1: Stop-spend permissions on the switch role (aws-foundation)

**Files:**
- Modify: `security/clients/console-switch.tf`
- Modify: `security/clients/tests/console_switch.tftest.hcl`

- [ ] **Step 1: Write failing tftest assertions** for a second policy statement:
  - Actions are exactly the three Lambda concurrency actions, on `arn:aws:lambda:ap-south-1:326820228159:function:*`.
  - The condition is `StringEquals aws:ResourceTag/sst:app = ["yes-hospital"]`.
  - A third statement allows only `tag:GetResources`.
  - The existing KeyValueStore statement is unchanged.
- [ ] **Step 2:** `terraform -chdir=security/clients test`. Expected: FAIL.
- [ ] **Step 3: Implement**, with `variable "stop_spend_apps"` (default `["yes-hospital"]`).
- [ ] **Step 4:** Run `terraform test`, `validate` and `fmt -check`. Expected: PASS. Then, read-only:
  ```
  aws iam simulate-custom-policy \
    --policy-input-list file://<rendered policy> \
    --action-names lambda:PutFunctionConcurrency \
    --resource-arns <server fn arn> \
    --context-entries ContextKeyName=aws:ResourceTag/sst:app,ContextKeyValues=yes-hospital,ContextKeyType=string
  ```
  Expected: `allowed`. Repeat with `ContextKeyValues=other`. Expected: `implicitDeny`.
- [ ] **Step 5: Commit** `feat(clients): the switch role can stop and restore YES Hospital's Lambda spend`, then open the PR. The apply is the owner's.

### Task 2: Stop targets and saved state (tesserix-home migration + registry)

**Files:**
- Create: `platform-api/migrations/0075_billing_stop_spend.sql`. If Plan 3's Task 6 has taken 0075 by then, use the next free number.
- Modify: `apps/console/lib/app-costs/registry.ts`, `registry.integration.test.ts`, the `BillingApp` fixtures, and the migration lists in the pglite tests.

**Interfaces:**
- Produces:
  - `BillingApp.stopTarget: string | null`
  - `SwitchKind = "cut-ai" | "offline" | "stop-spend"`
  - `ActiveSwitch.state: "on" | "partial" | "applying"`
  - `ActiveSwitch.steps: readonly SwitchStep[]`
  - `interface SwitchStep { name: string; ok: boolean; detail?: string }`

- [ ] **Step 1: Write failing integration tests:**
  - yes-hospital reads `stopTarget: "lambda:yes-hospital:production"`.
  - mark8ly-development reads `"dev-runtime:mark8ly"`.
  - The others read `null`.
  - A `stop-spend` row is accepted, and `listActiveSwitches()` returns its `state` and `steps`.
  - Existing rows read `state: "on"` and `steps: []`.
  - A bad `stop_target` is refused by the CHECK.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3: Migration:**
  - `billing_apps.stop_target`, with `CHECK (~ '^(lambda:[a-z0-9-]+:[a-z0-9-]+|dev-runtime:[a-z0-9-]+)$')`, seeded for the two apps.
  - `billing_switches.switch` CHECK adds `'stop-spend'`.
  - New columns: `state text NOT NULL DEFAULT 'on' CHECK (state IN ('on','partial','applying'))`, `saved_state jsonb`, `steps jsonb NOT NULL DEFAULT '[]'`.
  - Idempotent.
- [ ] **Step 4:** Run the registry, migration-idempotency and `tsc` tests. Expected: PASS.
- [ ] **Step 5: Commit** `feat(console): stop targets and saved switch state`.

### Task 3: Stop-spend drivers (tesserix-home console)

**Files:**
- Create: `apps/console/lib/app-switches/stop-spend.ts`, `stop-spend.test.ts`
- Modify: `apps/console/package.json` (`@aws-sdk/client-lambda` and `@aws-sdk/client-resource-groups-tagging-api`, pinned to 3.1188.0, then `pnpm dedupe`; check web without AWS credentials, as in Plan 3's Ruling 7)

**Interfaces:**
- Produces:
```ts
export interface StopSpendDriver {
  describe(): string;
  /** Reads what it will change, before changing anything. Stored as saved_state. */
  snapshot(): Promise<unknown>;
  /** One outcome per resource; never throws for a single resource's failure. */
  stop(saved: unknown): Promise<SwitchStep[]>;
  /** Puts back `saved` for the resources whose stop succeeded. */
  restore(saved: unknown, applied: readonly SwitchStep[]): Promise<SwitchStep[]>;
}
export function stopSpendDriver(target: string, accountId: string, deps?: StopSpendDeps): StopSpendDriver;
```

- [ ] **Step 1: Write failing tests,** with the Lambda and tagging clients and `dispatchDevRuntime` injected.
  - **Lambda driver:**
    - `snapshot` lists functions by tag, drops the seeder, and records `{ name, reserved: number | null }` for each.
    - `stop` puts 0 on each function and returns one step per function. One rejection becomes `{ ok: false, detail: "<ErrorName>" }` and the others still run.
    - `restore` calls `DeleteFunctionConcurrency` where `reserved` was null and `Put` with the saved value otherwise. It touches only functions whose stop step succeeded.
    - An empty function list throws `StopSpendRefused("No functions tagged sst:app=yes-hospital were found.")`.
  - **Dev-runtime driver:**
    - `stop` dispatches `"stop"` and returns `[{ name: "mark8ly development runtime", ok: true, detail: "requested" }]`.
    - `restore` dispatches `"start"`.
    - A `DevRuntimeUnavailableError` becomes a failed step.
  - An unknown target throws.
- [ ] **Step 2:** `npx vitest run lib/app-switches/stop-spend.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The Lambda driver assumes `tesserix-console-switch` with the same STS pattern as `offline.ts`; move `assumeSwitchRole(accountId)` there and share it.
  - Region `ap-south-1`.
  - Steps run one at a time, so the clients account's API rate isn't an issue.
- [ ] **Step 4:** Run the tests. Then run `next build`, and the web and aws-runtime tests without AWS credentials. Expected: PASS.
- [ ] **Step 5: Commit** `feat(console): stop and restore an app's per-request spend`.

### Task 4: Stop spend, Full freeze and Restore everything (tesserix-home actions)

**Files:**
- Modify: `app/(console)/platform/billing/actions.ts`, `actions.test.ts`
- Modify: `app/(console)/mark8ly/maintenance/actions.ts` and its test (Ruling 4's refusal)

**Interfaces:**
- Produces: `stopSpendAction`, `resumeSpendAction`, `freezeAction`, `restoreAllAction`, each `(input: SwitchInput) => Promise<SwitchResult>`. `SwitchResult`'s `ok` branch gains `notice` when steps failed or Cut AI was skipped.

- [ ] **Step 1: Write failing action tests,** on the Plans 2–3 harness (real pglite, fake drivers):
  - **Gates:** the same as the other switches. A null target gives "Stop spend isn't wired for this app."
  - **`stopSpendAction`, in order:**
    1. turns on Offline if it isn't on;
    2. inserts the row as `applying` with `saved_state` from `snapshot()`;
    3. runs `stop`;
    4. sets `on` if every step passed, or `partial` with its steps otherwise.
    It returns `ok` with the notice "Stopped, but 1 of 3 steps failed: <name> (<detail>). Restore undoes the rest."
  - **Already stopped:** "Spend is already stopped for this app."
  - **Offline fails:** nothing is stopped and no stop-spend row is written.
  - **`resumeSpendAction`:**
    - passes `saved_state` and the row's succeeded steps to `restore`;
    - stamps `restored_at` when every restore step passed;
    - leaves Offline on, with the notice "Spend restored. The app is still offline. Bring it back online when ready."
    - If a restore step fails, the row stays `partial` with the new steps, and the result is `ok: false` naming the step.
  - **`freezeAction`:** stop spend, then Cut AI. When Cut AI is refused ("no AI caller"), it returns `ok` with "Spend stopped and the app is offline. AI wasn't cut: This app has no AI caller to cut."
  - **`restoreAllAction`:** restores Cut AI, then Stop spend, then Offline, each skipped if not active. It stops at the first failure, returns which one, and leaves the rest active.
  - **Maintenance page:** a dev-runtime `start` refuses while mark8ly-development has an active stop-spend row.
  - **Audit summaries:** one entry per action, with the Global Constraints summaries.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The `applying` insert and the final update are separate `tesserixTx` calls, each taking the advisory lock; the driver runs between them.
  - Offline and Cut AI reuse their existing transactional cores, extracted from `offlineAction` and `cutAiAction`, not new copies.
- [ ] **Step 4:** Run the billing and maintenance tests and `capability-coverage`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(console): Stop spend, Full freeze and Restore everything`.

### Task 5: The switches menu and statuses (tesserix-home UI)

**Files:**
- Modify: `billing-view.tsx`, `billing-table.tsx`, `switch-dialog.tsx`, `billing-view.render.test.tsx`, `page.tsx`

- [ ] **Step 1: Write failing render tests:**
  - Status reads Stopped, Frozen, "Partially switched: <step name> (<detail>)", and "Partially switched (unknown)" for `applying`.
  - Each row offers Take offline / Bring back online, Cut AI / Restore AI, and Stop spend / Resume spend, plus Full freeze and Restore everything when any switch is active.
  - A null `stop_target` shows "Stop spend not wired".
  - The dialog shows the driver's `describe()` line.
  - The dev-runtime row links to mark8ly's recent runs (`recentDevRuntimeRuns`).
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3: Implement,** keeping one `SwitchControl` per switch. Full freeze and Restore everything reuse the dialog with their own labels.
- [ ] **Step 4:** Run the full console suite and `next build`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(console): Stop spend, Full freeze and Restore on the Billing page`, then push and open the PR. Its body lists the aws-foundation PR as a dependency.

### Task 6: Docs

- [ ] Update `docs/RBAC-CAPABILITIES.md`'s `kill-switch` paragraph: it now covers Offline, Stop spend, Full freeze and Restore. Also add a short "Billing switches" runbook section to `infra/aws/README.md`:
  - what each switch touches, per app;
  - where state is saved;
  - how to undo by hand with the CLI if the console is down.
  Commit it with Task 5.

### Task 7: Live check on YES Hospital (after the deploys)

This task runs only after three things: Task 1 is applied, the PR is deployed, and Plan 3's Task 6 has wired YES Hospital's Offline. It needs the owner's go-ahead at the time.

- [ ] **Step 1:** From the Billing page, run Stop spend on YES Hospital. Check each step:
  - `aws lambda get-function-concurrency` on each of the three functions gives 0;
  - the seeder is untouched;
  - `curl` gives 503.
- [x] **Step 2:** (Done 2027-01-01: the first redeploy kept 0, the second reset the functions to unreserved; fixed by refusing deploys while stopped, yes-hospital#13.) Redeploy the site **twice** while it is stopped, checking after each that the concurrency stays 0 and the key stays set. The second deploy matters: the first may record 0 in SST's state, and the next could then reset it (final review, Plan 4).
- [ ] **Step 3:** Restore everything. Check that concurrency reads `None` again, `curl` gives 200, and the page reads Running.
