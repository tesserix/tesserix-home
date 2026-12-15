# mark8ly Delivery Health Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A "Delivery" page on mark8ly's rail where an operator sees stuck or failed background jobs and failed or bounced emails, and can retry a job or give up on it (issue #142).

**Architecture:** mark8ly already serves the contract (`GET /admin/outbox`, `POST /admin/outbox/:id/requeue`, `POST /admin/outbox/:id/dead-letter`, `POST /admin/outbox/requeue`, `GET /admin/email-sends`). A new platform-api module `delivery` proxies them through the federation client exactly as `modules/emailtemplates` does (route table, capability test, error mapping, Idempotency-Key on writes, operator from the verified session). The console reads and writes through `lib/platform-api.ts`; mark8ly audits the writes (`outbox.requeued`, `outbox.dead_lettered`), which already reach the console audit log as product entries.

**Tech Stack:** Go (platform-api), Next.js 16 server components + server actions, console kit (`ConsoleDataTable` with selection and bulk actions, `DestructiveConfirmDialog`), vitest.

**Spec:** this plan (no separate spec; scope agreed in chat 2026-12-15 and issue #142). mark8ly contract notes: see "Contract" below.

## Contract (mark8ly, verified in its source)

- Lists: `{data:[...], pagination:{page,limit,total}}`, `created_at DESC`; bad params fall back to defaults.
- `GET /admin/outbox` params: `status` (pending|failed|published|dead_lettered), `event_type`, `tenant_id` (uuid), `older_than_minutes` (unpublished, not dead-lettered, older than N), `since_hours`, `page`, `limit` (max 500). Row: `id, tenant_id, aggregate, aggregate_id, event_type, status, created_at`, optional `age_seconds, published_at, error, dead_lettered_at, dead_letter_reason`. No payload. `failed` is terminal (never retried by the publisher).
- `POST /admin/outbox/:id/requeue` (no body) → 200 `{id, original_created_at}`; 400 `invalid_id`; 404 `not_found`; 409 `already_published`.
- `POST /admin/outbox/:id/dead-letter` body `{reason}` (required) → 200 `{id, dead_lettered_at, reason}`; 400 `invalid_id`/`reason_required`; 404; 409 `already_published`.
- `POST /admin/outbox/requeue` body `{ids:[...]}` → always 200 `{results:[{id, ok, original_created_at?, error?}]}`; no server cap.
- `GET /admin/email-sends` params: `status` (sending|sent|failed|delivered|bounced|complained), `kind`, `tenant_id`, `from`, `to` (RFC3339), `stuck_minutes`, `page`, `limit` (max 200). Row: `id, tenant_id|null, store_id|null, recipient, kind, status, created_at`, optional `sent_at, event_at, age_seconds, error`. No subject/body.

## Global Constraints

- platform-api routes (all require `?source=<slug>`, one of the module's slugs; unknown query params → 400):
  - `GET /v1/delivery/outbox` — passes `status, event_type, tenant_id, older_than_minutes, since_hours, page, limit` (limit capped at 200 here).
  - `POST /v1/delivery/outbox/{id}/requeue` — Idempotency-Key required; body empty or `{}`.
  - `POST /v1/delivery/outbox/{id}/dead-letter` — Idempotency-Key; body `{reason}` 1–500 chars after trim.
  - `POST /v1/delivery/outbox/requeue` — Idempotency-Key; body `{ids}` 1–100 entries.
  - `GET /v1/delivery/email-sends` — passes `status, kind, tenant_id, from, to, stuck_minutes, page, limit` (limit ≤ 200).
- Slugs: outbox routes use `SlugsImplementing("outbox")`, email routes `SlugsImplementing("email-sends")`; none → 501.
- Capability: every route `platform`; operator capability `platform` (what mark8ly checks).
- Error mapping: `not_found` → 404 "no such job"; `already_published` → 409 "already delivered"; `invalid_id`/`reason_required`/`invalid_request` → 400; bare 404 → 501 (route not mounted); transport → 503 Unavailable; other → 503 ExternalService with the code.
- Console route `mark8ly.delivery` at `/mark8ly/delivery`, capability `platform`, product `mark8ly`; nav item "Delivery", icon `activity`, after "Email templates".
- Console page: tab "Background jobs" (default filter "Needs attention" = status `failed`; other filters: stuck = `older_than_minutes=15`, "Given up" = `dead_lettered`, all), tab "Emails" (default `failed`; filters bounced, complained, stuck sending `stuck_minutes=15`, all). Row actions on jobs: Retry; Give up (dialog with a required reason). Bulk: Retry selected (≤100). Store shown as the tenant id linked to `/mark8ly/tenants/<id>`.
- No AI attribution in git artefacts. Merge only on Mahesh's "merge once green".

## Review Focus

1. Retry on a job delivered meanwhile (409): a calm "already delivered" message and the list refreshes.
2. Bulk retry where some ids fail: per-row results shown, not one generic error.
3. mark8ly without the write routes mounted (bare 404): the buttons say retry isn't available rather than erroring.
4. A query string the module doesn't know: 400, never silently ignored.
5. Recipient addresses are shown only to `platform` holders and never logged by platform-api.

---

### Task 1: platform-api `delivery` module

**Files:** create `platform-api/internal/modules/delivery/delivery.go`, `internal/handler/{handler.go,handler_test.go,capability_test.go}`, `internal/service/{service.go,service_test.go}`, `internal/domain/delivery.go`; modify `platform-api/cmd/server/main.go` (register beside emailtemplates).

- [ ] Tests first, mirroring emailtemplates' `handler_test.go` (httptest fake product, `serve` helpers) and `capability_test.go` (ranges over `RouteTable`): each route's pass-through of params and path, 400 on unknown param / missing source / unknown source / missing Idempotency-Key / empty reason / >100 ids, the error mapping table above, 501 when no slugs.
- [ ] `go test ./internal/modules/delivery/...` FAIL, implement, PASS; `go vet ./...`, `go test ./...` in `platform-api`.
- [ ] Commit `feat(platform-api): delivery module — mark8ly's outbox and email sends`.

### Task 2: console — data, actions, page, route

**Files:** create `apps/console/lib/delivery.ts` (+ test; types and hand-written parsers, no imports, as `lib/email-templates.ts`), `apps/console/app/(console)/mark8ly/delivery/{page.tsx,delivery-view.tsx,actions.ts}` with tests; modify `apps/console/lib/platform-api.ts` (fetchOutbox, fetchEmailSends, requeueOutbox, requeueOutboxMany, deadLetterOutbox — `idempotencyKey()` per write), `packages/console-core/src/{routes.ts,nav.ts,nav.test.ts,routes.console.test.ts}`, `apps/console/app/(console)/[product]/routing.test.ts`.

- [ ] Tests first: parsers (both row shapes, pagination, unknown status kept as text); actions (capability `platform` via `checkOperatorCapabilityLive`, 409 → "already delivered", bulk per-row results, reason required); render (tabs, filters, Retry / Give up dialog / bulk retry, store link, empty and 501 states); route + nav.
- [ ] Implement; console `test:unit`, `tsc --noEmit`, `lint`; console-core tests.
- [ ] Commit `feat(console): Delivery page on mark8ly's rail`.
