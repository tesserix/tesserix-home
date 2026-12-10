# Console rail cleanup and cuts — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Shrink the console to the target rails in the spec (Tesserix: 9 items, mark8ly: 6) by deleting every GKE/OpenBao/Zitadel/Kora surface and moving mark8ly's sections onto the mark8ly rail, so the console that goes to AWS is the small one.

**Architecture:** The rails are data in `packages/console-core` (`ROUTES` in `routes.ts`, `platformNav`/`mark8lyNav` in `nav.ts`, `PRODUCTS` in `products.ts`); the sidebar derives everything from them and `railFor(pathname)` picks the rail by path prefix (`/mark8ly/...` → mark8ly rail). So a surface is cut by deleting its route id, nav entry, page directory and the modules only it imported, and moved by giving it a `/mark8ly/...` console path and a `mark8ly.*` route id.

**Tech Stack:** Next.js (App Router) in `apps/console`, TypeScript, vitest, pnpm + turbo, Go workspace (`go.work`).

**Spec:** `docs/superpowers/specs/2026-12-10-console-aws-migration-design.md`

This is plan 1 of 6. The others, each its own plan, in order: 2 Inventory (#683, research, no code) · 3 Platform stack on AWS (#685, includes hiding mark8ly sections that still use cross-DB grants) · 4 Cognito sign-in and machine clients (#684) · 5 Data copy with actor remap (#686) · 6 After cutover: mark8ly sections rewired to mark8ly's API, Tenants merge, Secrets read-only list (#687).

## Global Constraints

- Work in the worktree `/Users/mayu/Projects/tesserix/tesserix-aws`, branch `console-aws`.
- Cut surfaces are **deleted, not hidden** (spec: "The console's Lambda bundle must stay small").
- A module is deleted only when every importer of it is deleted; find importers with `grep -rn "<module path>" apps packages --exclude-dir=node_modules`.
- Moved pages keep their capability (`capability:` value in `ROUTES`) unchanged.
- No AI attribution in commits. Conventional commit messages, as in `git log`.
- Commands, all from the worktree root:
  - core tests: `pnpm -C packages/console-core test:unit`
  - console tests: `pnpm -C apps/console test:unit`
  - typecheck: `pnpm typecheck` · lint: `pnpm lint` · build: `pnpm -C packages/console-core build && pnpm -C apps/console build`

## Review Focus

1. A staff member opens an old bookmark (`/platform/billing`, `/kora`, `/platform/secrets`): they get the console's not-found page, not a crash. Pinned in Task 7.
2. `/mark8ly/tenants` is now a static page; `/mark8ly/users` must still render through `[product]/[entity]`. Pinned in Task 5.
3. A moved page must still refuse an operator without its capability (`/mark8ly/billing` needs `billing`). Pinned in Task 5.
4. The command palette must not offer a removed route. Pinned in Task 4 (`lib/search.test.ts`).
5. A ticket whose tenant link used `platform.apps` must still render a link (to the mark8ly tenant) or none, never throw. Pinned in Task 4.

---

### Task 1: Remove the Kora rail

Claude's call, flagged to Mahesh: the spec says Kora is "hidden"; deleting it is how this codebase hides (rails derive from `PRODUCTS`) and keeps the bundle small. Git history keeps it.

**Files:**
- Modify: `packages/console-core/src/products.ts` (delete the `kora` entry), `packages/console-core/src/nav.ts` (delete `koraNav`), `packages/console-core/src/routes.ts` (delete every `kora.*` id)
- Delete: `apps/console/app/(console)/kora/`, and `apps/console/lib` / `components` modules only those pages import
- Test: `packages/console-core/src/products.test.ts`, `routes.test.ts`, `routes.console.test.ts`, `dist-smoke.test.ts`, `apps/console/app/(console)/[product]/product-param.test.ts`

**Interfaces:**
- Produces: `PRODUCT_IDS` = `["mark8ly"]`, `RAIL_IDS` = `["platform", "mark8ly"]`, `ProductId` = `"mark8ly"`.

- [ ] **Step 1:** In `products.test.ts` add `it("has only the mark8ly product rail", () => expect(RAIL_IDS).toEqual(["platform", "mark8ly"]))`. In `routes.test.ts` add `expect(ROUTE_IDS.some((id) => id.startsWith("kora."))).toBe(false)`.
- [ ] **Step 2:** Run core tests. Expected: both new assertions FAIL.
- [ ] **Step 3:** Delete the `kora` entry, `koraNav`, and the six `kora.*` route ids (`overview`, `aiMetrics`, `foods`, `users`, `audit`, `feedback`). Delete existing test cases that assert Kora behaviour (they test removed code); in `product-param.test.ts` replace `kora.foods` cases with `mark8ly.users`.
- [ ] **Step 4:** Delete `apps/console/app/(console)/kora/` and its now-orphaned modules.
- [ ] **Step 5:** Run core tests, console tests and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 6:** Commit `refactor(console): remove the Kora rail`.

### Task 2: Cut the OpenBao secrets surfaces and secrets-api

**Files:**
- Modify: `routes.ts` (delete `platform.secrets`, `platform.newSecret`, `platform.secretsReviews`, `platform.breakGlass`), `nav.ts` (their entries), `apps/console/vitest.config.ts` (its `platform.newSecret` reference), `go.work` (drop `use ./secrets-api`)
- Delete: `apps/console/app/(console)/platform/secrets/`, `apps/console/components/secrets/`, `apps/console/lib/secrets-api.ts`, `lib/secrets.ts`, `lib/secret-path.ts`, `lib/recovery-api.ts` (each only if its importers are all deleted; `lib/notifications.ts` stays, remove only its secrets-api use), `secrets-api/`, `Dockerfile.secrets-api`, `.github/workflows/secrets-api.yml`
- Test: `route-access.test.ts`, `nav.test.ts`, `lib/auth/console-pathname.test.ts`, `app/(console)/layout.access.test.tsx`, `lib/search.test.ts`

- [ ] **Step 1:** In `routes.test.ts` add a table test `it.each(["platform.secrets","platform.newSecret","platform.secretsReviews","platform.breakGlass"])("%s is gone", (id) => expect(ROUTE_IDS).not.toContain(id))`.
- [ ] **Step 2:** Run core tests. Expected: FAIL ×4.
- [ ] **Step 3:** Delete the ids, nav entries, files and workflow listed above. Tests that used `platform.secrets` as their example of a gated route switch to `platform.auditLog` (same `platform` capability).
- [ ] **Step 4:** Run core tests, console tests, `pnpm typecheck`, and `go build ./...` from the root. Expected: PASS.
- [ ] **Step 5:** Commit `refactor(console): remove OpenBao secrets, reviews, break-glass and secrets-api`.

### Task 3: Cut the GKE operations surfaces

**Files:**
- Modify: `routes.ts` (delete `platform.tools`, `platform.repos`, `platform.serviceHealth`, `platform.outbox`, `platform.featureFlags`, `platform.helivantaFlags`, `platform.observability`, `platform.databases`), `nav.ts`, `apps/console/app/(console)/page.tsx` (drop `InternalTools` and `readToolsDirectory`; the dashboard keeps its header and `EstateMap`), `apps/console/components/nav/console-header.tsx` (drop `HealthIndicator`)
- Delete: `app/(console)/platform/{tools,repos,health,outbox,feature-flags}/`, `components/{internal-tools.tsx,tools-admin/,feature-flags/}`, `components/nav/health-indicator.tsx` and its test, `lib/tools-directory.ts`, `lib/outbox.ts`, `packages/console-core/src/tools.ts` and `tools.test.ts` (and its export in `index.ts`), plus orphans
- Test: `routes.test.ts`, `nav.test.ts`, `app/(console)/page.test.tsx`, `components/nav/console-header.render.test.tsx`, `lib/claims.guard.test.ts`, `lib/search.test.ts`

- [ ] **Step 1:** Extend the Task 2 `it.each` with the eight ids above. In `page.test.tsx` assert the dashboard no longer renders the internal tools section (query the heading it renders today and `expect(...).toBeNull()`).
- [ ] **Step 2:** Run tests. Expected: FAIL.
- [ ] **Step 3:** Delete and modify as listed.
- [ ] **Step 4:** Run core tests, console tests, `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `refactor(console): remove GKE operations surfaces (tools, repos, health, outbox, flags)`.

### Task 4: Cut Zitadel-, Kora- and never-built platform surfaces

**Files:**
- Modify: `routes.ts` (delete `platform.provisioning`, `platform.questionnaires`, `platform.aiUsage`, `platform.inbox`, `platform.apps`, `platform.liveChat`, `platform.identityLookup`, `platform.notificationLog`, `platform.gdprQueue`, `platform.settings`, `platform.leadTemplates`, `platform.supportAnalytics`), `nav.ts`, `apps/console/app/(console)/platform/tickets/[id]/tenant-link.tsx`, `apps/console/package.json` and `apps/web/package.json` (drop `@tesserix/questionnaires`)
- Delete: `app/(console)/platform/{provisioning,questionnaires,ai-usage,inbox}/`, `app/api/questionnaires/`, `components/{provisioning,questionnaires}/`, `lib/questionnaires/`, `lib/inbox.ts`, `apps/web/app/api/questionnaires/` and any `apps/web` page that only renders those forms, `packages/questionnaires/`, plus orphans; then `pnpm install` to update the lockfile
- Test: `routes.test.ts`, `nav.test.ts`, `lib/search.test.ts`, `lib/claims.guard.test.ts`, `tenant-link.render.test.tsx`

**Interfaces:**
- Consumes: `consolePath("mark8ly.tenants")` (exists today, `/mark8ly/tenants`).

- [ ] **Step 1:** Extend the `it.each` with the twelve ids. In `lib/search.test.ts` add: searching `"identity"`, `"break"` and `"inbox"` returns no route results. In `tenant-link.render.test.tsx`: a mark8ly ticket's tenant link has `href` starting `/mark8ly/tenants`; a ticket with an unknown source renders the tenant name as text, no link.
- [ ] **Step 2:** Run tests. Expected: FAIL.
- [ ] **Step 3:** Delete and modify as listed. `tenant-link.tsx` links mark8ly tenants to `consolePath("mark8ly.tenants")` with the tenant id as `?q=`; other sources render plain text.
- [ ] **Step 4:** Run all unit tests (`pnpm test`), `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `refactor(console): remove provisioning, questionnaires, inbox, AI usage and never-built routes`.

### Task 5: Move Billing and Tenants onto the mark8ly rail

**Files:**
- Move: `app/(console)/platform/billing/` → `app/(console)/mark8ly/billing/` (with `catalog/`); `app/(console)/platform/tenants/` → `app/(console)/mark8ly/tenants/`
- Modify: `routes.ts` (rename `platform.billing` → `mark8ly.billing` with `console: "/mark8ly/billing"`, capability `billing`; delete `platform.tenants`, keep `mark8ly.tenants` at `/mark8ly/tenants`, set its capability to the one `platform.tenants` had), every `consolePath("platform.billing" | "platform.tenants")` caller
- Modify: the moved billing page drops its `source` filter and always requests `source=mark8ly`; the moved tenant directory always requests mark8ly's tenants
- Test: `routes.console.test.ts`, `route-access.test.ts`, moved `page.test.tsx` files, `app/(console)/[product]/routing.test.ts`

**Interfaces:**
- Produces: route ids `mark8ly.billing` (`/mark8ly/billing`), `mark8ly.tenants` (`/mark8ly/tenants`).

- [ ] **Step 1:** Tests: `railFor("/mark8ly/billing") === "mark8ly"`; `capabilityForPath("/mark8ly/billing") === "billing"`; `capabilityForPath("/mark8ly/billing/catalog") === "billing"`; in `routing.test.ts`, `/mark8ly/users` still resolves through `[product]/[entity]`; the moved billing page test asserts the platform-api request carries `source=mark8ly` and the page renders no product filter.
- [ ] **Step 2:** Run tests. Expected: FAIL.
- [ ] **Step 3:** `git mv` the directories, rename the ids, update callers, pin the source.
- [ ] **Step 4:** Run all unit tests, `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `refactor(console): move billing and tenants onto the mark8ly rail`.

### Task 6: Move Onboarding (as Signups) and Announcements onto the mark8ly rail

**Files:**
- Move: `app/(console)/platform/onboarding/` → `app/(console)/mark8ly/signups/` (with `sessions/`); `app/(console)/platform/announcements/` → `app/(console)/mark8ly/announcements/`
- Create: `app/(console)/[product]/overview-tabs.tsx` exporting `ProductOverviewTabs({ product, active }: { product: ProductId; active: "overview" | "signups" })`, a row of two links (`Overview` → `/mark8ly`, `Signups` → `/mark8ly/signups`) with `aria-current="page"` on the active one; rendered by `overview-view.tsx` (active `overview`) and the signups page (active `signups`)
- Modify: `routes.ts` (rename `platform.onboarding` → `mark8ly.signups` at `/mark8ly/signups`, `platform.onboardingSessions` → `mark8ly.signupSessions` at `/mark8ly/signups/sessions`, `platform.announcements` → `mark8ly.announcements` with `console: "/mark8ly/announcements"`, capabilities unchanged); the signups page drops its source picker (`source-choice.ts`) and always reads `source=mark8ly`
- Test: moved page tests, `overview-view.render.test.tsx`, a new `overview-tabs.render.test.tsx`, `nav.test.ts`

- [ ] **Step 1:** Tests: `overview-tabs.render.test.tsx` — two links, hrefs `/mark8ly` and `/mark8ly/signups`, `aria-current="page"` only on the active one; the signups page requests `/v1/onboarding/funnel?source=mark8ly` and renders no source picker; `capabilityForPath("/mark8ly/announcements")` equals the capability `platform.announcements` had (`mass-send`).
- [ ] **Step 2:** Run tests. Expected: FAIL.
- [ ] **Step 3:** Move, rename, create the tabs component, delete `source-choice.ts` and its test.
- [ ] **Step 4:** Run all unit tests, `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `refactor(console): move signups and announcements onto the mark8ly rail`.

### Task 7: Rebuild both rails to the target and verify the whole console

**Files:**
- Modify: `packages/console-core/src/nav.ts` (`platformNav`, `mark8lyNav`)
- Test: `packages/console-core/src/nav.test.ts`, `apps/console/components/nav/sidebar.render.test.tsx`, a new `apps/console/app/(console)/removed-routes.test.ts`

**Interfaces:**
- Produces, exactly:
  - `platformNav`: groups `Home` [Dashboard `platform.dashboard`] · `Support` [Tickets `platform.tickets`] · `Sales` [Follow-ups `platform.crm`, Organisations `platform.crmOrganisations`, Templates `platform.crmTemplates`, Import leads `platform.crmImport`, Do-not-contact `platform.crmSuppressions`] · `Admin` [Audit log `platform.auditLog`]
  - `mark8lyNav`: Overview `mark8ly.overview`, Tenants `mark8ly.tenants`, Users `mark8ly.users`, Billing `mark8ly.billing`, Announcements `mark8ly.announcements`, Email templates `mark8ly.emailTemplates`, Migration fast-path review `mark8ly.migrationFastPath` (stays until cutover, per spec)

- [ ] **Step 1:** In `nav.test.ts` assert the two exact structures above (group names, item names, route ids, in order). In `removed-routes.test.ts` assert `routeForPath` returns `undefined` for `/platform/billing`, `/platform/secrets`, `/platform/tools`, `/kora`, `/kora/foods`, and that `railFor` returns `"platform"` for each (the not-found page renders inside the platform rail).
- [ ] **Step 2:** Run tests. Expected: nav FAIL.
- [ ] **Step 3:** Rewrite `platformNav` and `mark8lyNav` to the structures above, keeping each entry's current icon.
- [ ] **Step 4:** Full verification: `pnpm test`, `pnpm typecheck`, `pnpm lint`, the build command, and `grep -rnE '"(kora\.|platform\.(secrets|tools|repos|inbox|outbox|billing|tenants|onboarding|announcements|questionnaires|provisioning))' apps packages --exclude-dir=node_modules --exclude-dir=.next --exclude-dir=dist` returns nothing. Expected: all PASS, grep empty.
- [ ] **Step 5:** Run the console locally (`pnpm -C apps/console dev`) and click through every rail item on both rails; each renders (data errors from absent backends are acceptable, crashes are not). Note the result in the PR body.
- [ ] **Step 6:** Commit `refactor(console): the target rails, Tesserix and mark8ly`.
