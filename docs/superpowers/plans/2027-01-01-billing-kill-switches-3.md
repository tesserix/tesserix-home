# Billing page, Plan 3 of 4: Offline

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Mahesh or Samyak can take one app offline from the Billing page, so visitors get a short "temporarily unavailable" page, and restore it. Nothing is stopped or deleted. YES Hospital is the first SST site to support this; mark8ly uses its existing maintenance mode.

**Architecture:** Each app gets an offline target in `billing_apps`:
- **YES Hospital:** a CloudFront KeyValueStore ARN. SST already gives the site a KeyValueStore attached to its viewer-request function (`ssr-site.ts` `createRequestKvStore`). The site's existing injection gains a check: key `tesserix:offline` equal to `1` answers 503 with the page. The console writes that key through a new `tesserix-console-switch` role in the clients account.
- **mark8ly:** the target names mark8ly's maintenance, and the console calls platform-api's existing `PUT /v1/maintenance/mark8ly` for all three surfaces.

The `billing_switches` row and the external write happen in one transaction, as in Plan 2. If the write fails, nothing is recorded.

**Tech Stack:** aws-foundation Terraform (`security/clients`); yes-hospital SST (`infra/aws`, vitest); tesserix-home console (Next.js, vitest, pglite), SST infra, platform-api migrations.

**Spec:** `docs/superpowers/specs/2027-01-01-billing-kill-switches-design.md` (sections "What each switch does" → Offline, "Access and safety", "The page", "Work outside the console"). Plans 1 and 2 are in `docs/superpowers/plans/`.

## Global Constraints

- Offline stops or deletes nothing. It only changes what visitors see.
- The KV key is `tesserix:offline`, value `1`. Clearing it means deleting the key. SST's own keys are namespaced by its `kvNamespace`, so no name clash is possible.
- The offline response is HTTP 503, with headers `cache-control: no-store` (so Cloudflare and browsers don't keep it) and `retry-after: 300`. The body is short HTML: "YES Hospital's website is temporarily unavailable. Please try again soon." For an emergency, it shows the hospital's phone number as it appears on the site's contact page.
- The origin-verify check stays first in the injection. A request without the header still gets 403, never the offline page.
- Switch actions need `billing` and `kill-switch`, checked live; a reason of at least 10 characters; production apps also need the app's `id` typed. This matches Plan 2.
- Audit uses `billing.switch.apply` / `billing.switch.restore`, target `billing/<app id>`, summary `{ offline: 1 }`.
- An app whose `offline_target` is null shows Offline disabled with "not wired".
- `billing_apps` rows change only by migration.
- Git: no AI attribution in commits or PRs.

## Rulings in this plan (from facts found while planning)

1. **No new KeyValueStore.** SST creates one per site and attaches it to the viewer-request function, which already imports `cloudfront` (`cf`). The offline check reads `cf.kvs()`; there is one associated store, so no ARN is needed in the function.
2. **The switch role lives in `aws-foundation/security/clients`.** That is the only Terraform stack on the clients account. It trusts the console server role, the same way `org/console-costs.tf` trusts it. Its permissions are scoped by **ARN**, not by tag: only `cloudfront-keyvaluestore:DescribeKeyValueStore`, `GetKey`, `PutKey` and `DeleteKey`, on YES Hospital's store. Whether KeyValueStore supports tag conditions is unconfirmed, and listing ARNs is at least as tight as the spec's tag condition.
3. **One target column.** `billing_apps.offline_target` holds either a store ARN (`arn:aws:cloudfront::…:key-value-store/…`) or `maintenance:<product>:<environment>`. The prefix picks the driver.
4. **mark8ly Offline refuses if maintenance is already on.** That maintenance belongs to whoever set it on the Maintenance page. Restore turns maintenance off only if it is still exactly what Offline set (all three surfaces, Offline's message). If it isn't, Restore clears the switch row and says maintenance was changed since, and to turn it off on the Maintenance page.
5. **mark8ly Offline also needs `manage-maintenance`.** platform-api gates the maintenance route on it (`modules/maintenance/internal/handler/handler.go`). The console forwards the operator's token, so a 403 there becomes "Taking mark8ly offline also needs manage-maintenance."
6. **YES Hospital's store is seeded last,** by its own migration, and only after the yes-hospital change is deployed and checked (Task 6). Until then, Offline shows "not wired" for YES Hospital, so the page can never say Offline while the site still serves.
7. **The KeyValueStore client signs with SigV4A.** The console adds `@aws-sdk/client-cloudfront-keyvaluestore` and `@aws-sdk/signature-v4a`, pinned to the release the other AWS clients use (3.1188.0, or whatever that release's sigv4a is). Run `pnpm dedupe`, and check the web and aws-runtime tests without AWS credentials, because #778 broke on a second credential-provider copy.

## Review Focus

1. **The key is written but the site doesn't read it yet** (not deployed, or the function failed to update). The page must never say Offline while visitors get the site, which is why Ruling 6 seeds the store only after the live check.
2. **A KeyValueStore ETag conflict,** from two writes at once or SST's deploy touching the store. The switch refuses with "Try again" and its row is rolled back. It never retries blindly.
3. **mark8ly's maintenance is changed on the Maintenance page while Offline is active.** Restore must not undo that operator's change (Ruling 4).
4. **Offline and Cut AI on the same app:** both statuses show, and restoring one leaves the other.
5. **The offline page cached by Cloudflare,** which would outlive Restore. `cache-control: no-store` on the 503, tested in the injection test.

---

### Task 1: The switch role in the clients account (aws-foundation)

**Files:**
- Create: `security/clients/console-switch.tf`
- Create: `security/clients/tests/console_switch.tftest.hcl`

**Interfaces:**
- Produces: the role `arn:aws:iam::326820228159:role/tesserix-console-switch`, and the output `console_switch_role_arn`.

- [ ] **Step 1: Find YES Hospital's store ARN** (read-only): `aws cloudfront list-key-value-stores --profile tesserix-clients --query 'KeyValueStoreList.Items[].[Name,ARN,Comment]'`. Expected: one store whose name starts with the site's SST name. Record the ARN in `variable "offline_kv_store_arns"` as the default, a list with that one ARN.
- [ ] **Step 2: Write the failing tftest** (`command = plan`, mock provider):
  - The trust policy allows only `arn:aws:iam::916521377677:root`, with condition `ArnLike aws:PrincipalArn = arn:aws:iam::916521377677:role/tesserix-platform-production-ConsoleServerApsouth1Role-*`.
  - The policy's actions are exactly the four KeyValueStore actions, with `Resource` equal to `var.offline_kv_store_arns`.
  - No `*` appears in the resources.
- [ ] **Step 3:** `terraform -chdir=security/clients test`. Expected: FAIL, because the role is missing.
- [ ] **Step 4: Implement** `aws_iam_role.console_switch` (name `tesserix-console-switch`, trust as in `org/console-costs.tf`) and `aws_iam_role_policy.console_switch` (name `offline`), plus the output.
- [ ] **Step 5:** `terraform -chdir=security/clients test` and `terraform -chdir=security/clients validate`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(clients): tesserix-console-switch role for the Billing page's Offline` on branch `feat/console-switch-role`, then open the aws-foundation PR. The apply is the owner's.

### Task 2: The offline check on YES Hospital's site (yes-hospital)

**Files:**
- Create: `infra/aws/offline.ts`, `infra/aws/offline.test.ts`
- Modify: `infra/aws/sst.config.ts` (append `OFFLINE_CHECK` to the viewer-request injection, after the origin-verify check)

**Interfaces:**
- Produces: `export const OFFLINE_KEY = "tesserix:offline"` and `export const OFFLINE_CHECK: string`, a CloudFront Functions JS 2.0 fragment that runs inside SST's `async function handler(event)`, where `cf` is in scope.

- [ ] **Step 1: Write the failing tests.** Each test runs the fragment in `new AsyncFunction("event", "cf", OFFLINE_CHECK + "; return event.request;")`, with a fake `cf.kvs().get` that returns a value or throws, like a missing key:
  - Key `"1"`: the result has `statusCode` 503, `headers["cache-control"].value === "no-store"`, `headers["retry-after"].value === "300"`, `headers["content-type"].value` starting with `text/html`, and a `body` whose data contains "temporarily unavailable".
  - Key missing (get throws): the original request is returned.
  - Key `"0"`: the request is returned.
- [ ] **Step 2:** `npx vitest run infra/aws/offline.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the fragment: `try { if ((await cf.kvs().get("tesserix:offline")) === "1") return { statusCode: 503, … }; } catch (e) {}`. Use body `{ encoding: "text", data: "<!doctype html>…" }`. The copy and phone number are in Global Constraints. Then wire it into `sst.config.ts`.
- [ ] **Step 4:** `npx vitest run` and `npx tsc --noEmit -p infra/aws`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(infra): answer 503 with a short page while the tesserix:offline key is set`, then open the PR. Deploying is the owner's (`sst deploy --stage production`). After it deploys, the site must still serve: `curl -sI https://yes-hospital.tesserix.app` returns 200, since the key is unset.

### Task 3: Offline in the registry and switch table (tesserix-home)

**Files:**
- Create: `platform-api/migrations/0074_billing_offline.sql`
- Modify: `apps/console/lib/app-costs/registry.ts` (`offlineTarget: string | null` on `BillingApp`; `ActiveSwitch.switch` becomes `"cut-ai" | "offline"`), plus its integration test and the fixtures that build a `BillingApp`.

- [ ] **Step 1: Write the failing integration tests** in `registry.integration.test.ts`:
  - mark8ly-production reads `offlineTarget: "maintenance:mark8ly:production"`; mark8ly-development reads `"maintenance:mark8ly:development"`.
  - Every other app reads `null`.
  - An active `offline` switch appears in `listActiveSwitches()`.
  - An `offline_target` that matches neither form is rejected by the CHECK.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3: Migration 0074:**
  - `ADD COLUMN IF NOT EXISTS offline_target text`, with `CHECK (offline_target ~ '^(arn:aws:cloudfront::\d{12}:key-value-store/[0-9a-f-]+|maintenance:[a-z0-9-]+:(production|development))$')`.
  - Replace the `switch` CHECK with `IN ('cut-ai','offline')`.
  - Seed the two mark8ly targets.
  - It must be idempotent, as `migration-idempotency` requires.
- [ ] **Step 4:** Run the registry integration tests, migration idempotency and `tsc`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(console): an offline target per app`.

### Task 4: The offline drivers and actions (tesserix-home console)

**Files:**
- Create: `apps/console/lib/app-switches/offline.ts`, `offline.test.ts`
- Modify: `app/(console)/platform/billing/actions.ts`, `actions.test.ts`
- Modify: `infra/aws/sst.config.ts` (console: `sts:AssumeRole` on `arn:aws:iam::326820228159:role/tesserix-console-switch`), `apps/console/package.json` (Ruling 7)

**Interfaces:**
- Produces:
```ts
export interface OfflineDriver {
  /** The confirm dialog's line, e.g. "Show the unavailable page on YES Hospital (KeyValueStore in clients 326820228159)". */
  describe(): string;
  takeOffline(): Promise<void>;
  /** Returns "cleared", or "changed-since" for maintenance someone else changed (Ruling 4). */
  restore(): Promise<"cleared" | "changed-since">;
}
export class OfflineRefused extends Error {} // its message is shown as is
export function offlineDriver(target: string, deps?: OfflineDeps): OfflineDriver;
export async function offlineAction(input: SwitchInput): Promise<SwitchResult>;
export async function restoreOfflineAction(input: SwitchInput): Promise<SwitchResult>;
```

- [ ] **Step 1: Write the failing driver tests.** `deps` injects the KeyValueStore client and the maintenance functions.
  - **KV driver:**
    - `takeOffline` calls `DescribeKeyValueStore`, then `PutKey { Key: "tesserix:offline", Value: "1", IfMatch: <ETag> }`.
    - `restore` calls `DeleteKey` with the ETag.
    - A `ConflictException` becomes `OfflineRefused("The site's switch changed at the same moment. Try again.")`.
    - A test with a capturing request handler checks that the real client signs the request with SigV4A (`x-amz-region-set` header present), without the CRT.
  - **Maintenance driver:**
    - `takeOffline` refuses when `fetchMaintenance` shows maintenance active: "mark8ly is already in maintenance. Use the Maintenance page."
    - Otherwise it calls `putMaintenance(product, env, { active: true, surfaces: all three, message: "Temporarily unavailable.", ends_at: null })`.
    - `restore` turns maintenance off when it still matches, and returns `"changed-since"` without a PUT when it doesn't.
    - A 403 from platform-api becomes `OfflineRefused("Taking mark8ly offline also needs manage-maintenance.")`.
  - An unknown target prefix throws.
- [ ] **Step 2: Write the failing action tests,** on the Plan 2 harness (real pglite, fake drivers):
  - The gates match Cut AI.
  - A null target gives "Offline isn't wired for this app."
  - "The app is already offline."
  - A driver failure rolls back the row.
  - A success writes one row and one audit entry, `{ offline: 1 }`.
  - Restore with `"changed-since"` clears the row and returns ok with the message "Restored. mark8ly's maintenance was changed since, so it is still on. Turn it off on the Maintenance page."
  - Offline and Cut AI rows for the same app are independent.
- [ ] **Step 3:** `npx vitest run lib/app-switches "app/(console)/platform/billing"`. Expected: FAIL.
- [ ] **Step 4: Implement.**
  - The KV driver assumes `tesserix-console-switch` in the app's account (`app.accountId`; a KeyValueStore ARN carries no account). It reuses the STS pattern in `lib/costs/aws.ts`, with region `us-east-1` for the KeyValueStore endpoint.
  - The actions reuse Plan 2's `run()`, gates and `AuditWriteError` handling.
  - The row insert and the driver call share one `tesserixTx`, and the driver call comes last.
- [ ] **Step 5:** Run the tests, `npx vitest run capability-coverage`, `tsc` and lint. Run web and aws-runtime tests without AWS credentials (Ruling 7). Expected: PASS.
- [ ] **Step 6: Commit** `feat(console): take an app offline from the Billing page`.

### Task 5: Offline on the page (tesserix-home console)

**Files:**
- Modify: `billing-view.tsx`, `billing-table.tsx`, `switch-dialog.tsx`, `billing-view.render.test.tsx`; `page.tsx` passes each app's driver description.

- [ ] **Step 1: Write the failing render tests:**
  - Status reads "Offline" and "Offline · AI cut", with who, when and why for each.
  - For `canSwitch`, each row shows Cut AI… and Offline… (or Restore for the active one).
  - A null target shows Offline disabled with the text "not wired".
  - The Offline dialog shows the driver's `describe()` line and the same reason and typed-id rules.
  - "Apps switched off" counts an app once, whatever its switches.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3: Implement.** Generalise `SwitchControl` to take `switch: "cut-ai" | "offline"`, and build status from all of the app's active switches.
- [ ] **Step 4:** Run the billing tests and the full console suite (`pnpm test:unit`). Expected: PASS.
- [ ] **Step 5: Commit** `feat(console): Offline on the Billing page`, then push and open the tesserix-home PR. Its body lists the aws-foundation and yes-hospital PRs as dependencies.

### Task 6: Wire YES Hospital (after both deploys)

This task runs only after three things: Task 1 is applied, Task 2 is deployed, and the PR from Tasks 3–5 is deployed.

- [ ] **Step 1: Live check, with the owner's go-ahead at the time.** Set the key by hand: `aws cloudfront-keyvaluestore put-key --kv-store-arn <arn> --key tesserix:offline --value 1 --if-match <etag> --profile tesserix-clients`. `curl -si https://yes-hospital.tesserix.app/` must show 503, `cache-control: no-store` and the page. Delete the key, and `curl` must show 200 again within a minute.
- [ ] **Step 2:** Create `platform-api/migrations/0075_billing_offline_yes_hospital.sql`: `UPDATE billing_apps SET offline_target = '<arn>' WHERE id = 'yes-hospital' AND offline_target IS NULL`. Add a registry integration test that reads it.
- [ ] **Step 3: Commit** `feat(console): YES Hospital can be taken offline`, then open the PR.
- [ ] **Step 4: Check the console's own path, once 0075 is deployed, with the owner's go-ahead at the time.** From the Billing page, take YES Hospital offline, confirm with `curl` that the site answers 503, then bring it back online and confirm 200. This is the first run of AssumeRole into the clients account, the role's trust pattern, and SigV4A inside the Next bundle. If it fails, the console log line `billing: offline … failed <ErrorName>` says why. Also redeploy the site once while the key is set, to confirm SST's deploy leaves `tesserix:offline` alone.
