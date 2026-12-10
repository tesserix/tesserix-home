# Cleanup and marketing-site trim — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Finish the cut started in PR #688 across platform-api and the mobile app, move the console's last calls off the old admin onto platform-api, and reduce `apps/web` to the public marketing site.

**Architecture:** Same rule as plan 1: cut code is deleted, not hidden, and a module goes only when all its importers have gone. platform-api modules register in `platform-api/cmd/server/main.go` via `httpx.RegisterModule`. The console's calls into the old admin are in `apps/console/lib/platform-api.ts` (everything using `WEB_ORIGIN` / `WEB_INTERNAL_ORIGIN`); platform-api already serves `/v1/tickets`, `/v1/tickets/{id}`, `PATCH /v1/tickets/{id}`, `POST /v1/tickets/{id}/replies`, `/v1/tickets/summary` and `/v1/audit`.

**Tech Stack:** Go (platform-api, `go.work`), Next.js 16 (`apps/console`, `apps/web`), Expo (`apps/mobile`), vitest, pnpm + turbo.

**Spec:** `docs/superpowers/specs/2026-12-10-platform-access-and-deploy-design.md` (sections 2 and 4, order-of-work steps 1–2).

## Global Constraints

- Work in `/Users/mayu/Projects/tesserix/tesserix-aws`, branch `platform-aws-deploy` (stacked on `console-aws`, PR #688). Never push.
- Deleted, not hidden. A module is deleted only when every importer is deleted (`grep -rn "<path>" apps packages platform-api --exclude-dir=node_modules`).
- Out of scope here (later plans): moving `apps/web/db/migrations` and `scripts/db-migrate.mjs`; routing the site's contact/waitlist/SendGrid writes through platform-api; any AWS infrastructure. Keep the site's database writes working as they are.
- No AI attribution in commits. Conventional commits matching `git log`.
- Commands from the worktree root:
  - build prerequisite: `pnpm turbo run build --filter=@tesserix/console-core...`
  - JS tests: `pnpm -C apps/console test:unit`, `pnpm -C apps/web test:unit`, `pnpm -C packages/console-core test:unit`
  - Go: `cd platform-api && go build ./... && go vet ./... && go test ./...` (no root Go module)
  - `pnpm typecheck`, `pnpm lint`, builds: `pnpm -C apps/console build`, `pnpm -C apps/web build`
- Baseline at the start: console 4469, web 326, core 133, platform-auth 149 pass.

## Review Focus

1. A staff member opening a ticket, replying, or changing its status must still work, now against platform-api; a platform-api error must show the console's error state, not a blank page. Pinned in Task 2.
2. Visiting `/admin`, `/login` or any old-admin URL on the marketing site returns 404, never a half-rendered admin shell or a redirect to a dead sign-in. Pinned in Task 3.
3. The marketing site's public pages, contact form, waitlist subscribe/unsubscribe and SendGrid webhook keep working with no sign-in. Pinned in Task 3.
4. platform-api still starts with the remaining modules when the config for removed modules is absent from the environment. Pinned in Task 1.
5. An announcement created from the mark8ly rail reaches mark8ly only. Pinned in Task 4.

---

### Task 1: Remove platform-api modules for cut pages

**Files:**
- Delete: `platform-api/internal/modules/{featureflags,health,outbox,repos,tools,aiusage,inbox,koraaimetrics}/`, `platform-api/cmd/ai-usage-ingest/`
- Modify: `platform-api/cmd/server/main.go` (imports, `RegisterModule` calls, goroutines `RunSweeper`/`RunSignalRefresh`, health cluster source), `platform-api/internal/platform/config/config.go` (config blocks only those modules read, e.g. `FeatureFlags`, GitHub/repos, cluster health), `Dockerfile.platform-api`, `.github/workflows/platform-api.yml`, any k8s/compose reference in this repo
- Test: existing config and server tests in `platform-api`

- [ ] **Step 1:** Add a test in `platform-api/cmd/server` (or the config package, wherever startup wiring is testable) asserting config loads with none of the removed modules' env vars set. If wiring is not testable without a database, assert at config level that `config.Load` with a minimal env returns no error and has no `FeatureFlags`/repos/health fields (the type no longer has them — a compile-time guarantee; state this in the report).
- [ ] **Step 2:** Run `go test ./...`. Expected: the new test FAILs (fields still required/present) or is RED by compile error once fields are removed first — capture either.
- [ ] **Step 3:** Delete the modules and their wiring and config. Remove from `apps/console/lib/platform-api.ts` any function calling `/v1/` endpoints of removed modules (should be none after PR #688 — grep and confirm).
- [ ] **Step 4:** `go build ./... && go vet ./... && go test ./...` in `platform-api`; console unit tests; `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `refactor(platform-api): remove modules for pages the console no longer has`.

### Task 2: Console tickets and audit off the old admin

**Files:**
- Modify: `apps/console/lib/platform-api.ts` — `fetchTickets` (drop the `WEB_ORIGIN` fallback; platform-api only), `fetchTicketDetail` → `GET /v1/tickets/{id}`, `postTicketReply` → `POST /v1/tickets/{id}/replies`, `patchTicketStatus` → `PATCH /v1/tickets/{id}`, `fetchEstateAuditLog` → `GET /v1/audit` (or delete if `app/(console)/platform/audit-log/page.tsx` already reads `/v1/audit` another way), `fetchSupportAnalytics` → `GET /v1/tickets/summary` if the tickets page renders a summary with the same fields, otherwise delete it and the section; delete `fetchDashboard`, `request()` and `WEB_ORIGIN` when unused
- Modify: callers in `app/(console)/platform/tickets/`, `app/(console)/platform/tickets/[id]/actions.ts`, `app/(console)/platform/audit-log/page.tsx`, `lib/db/crm-organisation-repo.ts` if it calls one of these
- Remove `WEB_INTERNAL_ORIGIN` from `apps/console/.env.development`, `playwright.config.ts`, `dev/admin-stub.mjs` (delete the stub if it only served the old admin), `README.md`
- Test: `lib/platform-api.test.ts`, the tickets and ticket-detail page/action tests, audit-log page test

**Interfaces:**
- Consumes: the existing platform-api request helper used by `fetchTicketsFromPlatformApi` (same origin env and auth header).
- Produces: unchanged exported names and return types for `fetchTickets`, `fetchTicketDetail`, `postTicketReply`, `patchTicketStatus` so pages and actions need no type changes.

- [ ] **Step 1:** In `lib/platform-api.test.ts`, for each of the four ticket functions assert the request URL is `<platform-api origin>/v1/tickets...` with the right method and body, and that a 500 from platform-api throws `PlatformApiError`. Add `expect(source).not.toContain("WEB_INTERNAL_ORIGIN")` over `lib/platform-api.ts` read with `fs`.
- [ ] **Step 2:** Run the focused tests. Expected: FAIL.
- [ ] **Step 3:** Re-point the functions, map response shapes in the existing parsers (`lib/tickets.ts`) if platform-api's JSON differs, update callers, delete the dead code and env references.
- [ ] **Step 4:** Full console suite, `pnpm typecheck`, `pnpm lint`. `grep -rn "WEB_INTERNAL_ORIGIN\|/api/admin/" apps/console --exclude-dir=node_modules --exclude-dir=.next` returns nothing. Expected: PASS, grep empty.
- [ ] **Step 5:** Commit `refactor(console): tickets and audit through platform-api only`.

### Task 3: Reduce apps/web to the marketing site

**Files:**
- Delete: `apps/web/app/admin/`, `app/api/admin/`, `app/api/internal/`, `app/api/auth/`, `app/api/otto/`, `app/login/`, `app/auth/`, their tests, e2e specs and Playwright configs that only cover them, and every `lib/`, `components/`, `hooks/` module whose importers are all deleted
- Keep: `app/(marketing)/`, `app/layout.tsx`, `error.tsx`, `not-found.tsx`, `loading.tsx`, `opengraph-image.tsx`, `robots.ts`, `sitemap.ts`, `llms.txt`, `seo/`, `analytics.tsx`, `api/{contact,waitlist,analytics-config,revalidate,health}`, `webhooks/sendgrid`, `db/` (migrations stay for now)
- Modify: `apps/web/middleware.ts` (no sign-in gate; keep CSP/security headers and the `/api/revalidate` rule), `middleware.test.ts`, `next.config.ts` (drop entries only the admin needed), `package.json` (drop dependencies with no remaining importer, then `pnpm install` and commit the lockfile), `Dockerfile` (web), README sections on the old admin
- Remove env vars no remaining code reads (Zitadel/OAuth, OpenBao, Prometheus, OpenCost, product service URLs, Kora/Otto keys, mark8ly/homechef DB vars, `INTERNAL_API_TOKEN` if unused) from `.env*` examples and README
- Test: `middleware.test.ts`, a new `app/public-surface.test.ts`

- [ ] **Step 1:** Tests: in `middleware.test.ts`, `/`, `/products`, `/contact`, `/privacy`, `/api/contact` (POST), `/api/waitlist` (POST), `/webhooks/sendgrid` (POST) pass through with no redirect to sign-in; `/admin`, `/admin/leads`, `/login` are not redirected to a sign-in page. In `public-surface.test.ts`, use `fs` to assert `app/admin`, `app/api/admin`, `app/api/internal`, `app/login`, `app/auth` do not exist and the kept files above do.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Delete and modify as listed; follow importers to remove orphans; `pnpm install`.
- [ ] **Step 4:** `pnpm -C apps/web test:unit`, `pnpm typecheck`, `pnpm lint`, `pnpm -C apps/web build`. Then `pnpm -C apps/web dev` and `curl -s -o /dev/null -w "%{http_code} %{url_effective}\n"` for every page under `(marketing)`, `/robots.txt`, `/sitemap.xml`, `/llms.txt` (expect 200) and `/admin`, `/login` (expect 404). Stop the server. Expected: all as stated.
- [ ] **Step 5:** Commit `refactor(web): the company site is the marketing site only`.

### Task 4: Pin announcements to mark8ly

**Files:**
- Modify: `apps/console/app/(console)/mark8ly/announcements/announcements-view.tsx` (copy: "Broadcast to mark8ly merchants"; remove the free-text Products field), the create/update server action in the same directory (always sends the mark8ly audience in the shape platform-api's announcements module expects — read `platform-api/internal/modules/announcements` and `cmd/server/announcement_audience.go`)
- Test: the announcements view render test and action test

- [ ] **Step 1:** Tests: the form has no Products field and the heading copy names mark8ly; the action posts an audience of exactly mark8ly whatever the form data contains (including a forged `products=kora` field).
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Focused tests, full console suite, `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `fix(console): announcements from the mark8ly rail reach mark8ly only`.

### Task 5: Stale references (mobile, Go comments, docs)

**Files:**
- Modify: `apps/mobile` screens and README linking to routes removed in PR #688 or Task 1 (uptime, databases, secrets, inbox, outbox, health, tools, repos, feature flags, AI usage, Kora) — remove the links and any screen whose only purpose was a removed surface; `platform-auth/go.mod` and `platform-api/internal/platform/auth/alias.go` comments naming `secrets-api`
- Delete: `docs/guides/vending-questionnaires.md`, `docs/guides/vending-market-research.md` (and any other guide describing deleted code)
- Modify: `docs/adr/0007-vending-questionnaires.md` — status line `Superseded: questionnaires removed (2026-12-10)`; content otherwise unchanged
- Test: mobile typecheck (`pnpm -C apps/mobile typecheck` or the script `.github/workflows/mobile-typecheck.yml` runs)

- [ ] **Step 1:** Grep `apps/mobile` for every removed route id and path; list hits in the report.
- [ ] **Step 2:** Remove them; delete orphaned mobile screens.
- [ ] **Step 3:** Mobile typecheck, Go build for `platform-auth` and `platform-api`, `pnpm lint`. Expected: PASS.
- [ ] **Step 4:** Commit `chore: drop references to removed surfaces from mobile, Go comments and docs`.

### Task 6: Whole-repo verification

- [ ] **Step 1:** `pnpm test`, `pnpm typecheck`, `pnpm lint`, console and web builds, platform-api `go test ./...`. Expected: all PASS.
- [ ] **Step 2:** `grep -rnE "WEB_INTERNAL_ORIGIN|/api/admin/|secrets-api|featureflags|koraaimetrics" apps packages platform-api platform-auth --exclude-dir=node_modules --exclude-dir=.next --exclude-dir=dist` returns only intentional hits (list them in the report with why).
- [ ] **Step 3:** No commit unless a fix was needed; a fix gets its own commit `fix: <what>`.
