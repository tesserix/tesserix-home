# Store offboarding (delete a mark8ly store) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** From the mark8ly tenant directory, a super-admin can delete an already-suspended store after seeing exactly what will be deleted (issue #722). Irreversible; every guard below is required.

**Architecture:** mark8ly serves `GET /admin/tenants/:id/purge/preview` and `POST /admin/tenants/:id/purge` (synchronous, irreversible). platform-api's `tenants` module gains two routes that proxy them with stricter gates (`hard-delete`, suspended-only, re-checked server-side). The console adds a three-step "Delete store…" dialog on suspended rows and records its own audit row besides mark8ly's.

**Tech Stack:** Go (platform-api `modules/tenants`), Next.js 16 console, vitest.

## mark8ly contract (verified in its source; spec `docs/superpowers/specs/2026-08-25-tenant-purge-design.md` in the mark8ly repo)

- Preview `GET /admin/tenants/:id/purge/preview` → `{data:{tenant_id, tenant_name, status, store_slugs[], tables:[{table, rows}], total_rows}}`. Errors 400 `invalid_tenant_id`, 404 `tenant_not_found`, 503 `upstream_unavailable`, 500.
- Purge `POST /admin/tenants/:id/purge` body `{store_slugs: string[] (required; must equal the tenant's current stores; [] when it has none), reason_code (required: merchant_request | erasure_request | fraud | abandoned | legal | operator_error), reason?: string (≤500)}` → 200 `{data:{tenant_id, tenant_name, store_ids, store_slugs, reason_code, reason?, tables, total_rows, purged_at, reason_not_retained?}}`. Errors 400 `invalid_request` / `invalid_reason_code`, 409 `confirmation_mismatch`, 404 `tenant_not_found` (also a replay after success), 503 `upstream_unavailable`, 500 `internal_error` / `purge_incomplete` (upstream teardown done, local purge retried by the outbox) / `purge_unaudited`. No Idempotency-Key at mark8ly. Free text on `erasure_request` is never stored.
- Routes exist only when mark8ly wires teardown (otherwise bare 404 → our 501). mark8ly audits `tenant.purged`.

## Global Constraints

- platform-api (`platform-api/internal/modules/tenants`):
  - `GET /v1/tenants/{id}/purge/preview` and `POST /v1/tenants/{id}/purge`; `{id}` is the console's namespaced `<source>:<id>` like suspend. Both require capabilities **`platform` AND `hard-delete`** (stacked as emailtemplates stacks `mass-send`); add to `RouteTable` so `capability_test` covers them.
  - POST body `{store_slugs: string[], reason_code: string, reason?: string}`; unknown fields 400; `reason_code` must be one of the six; `reason` ≤ 500 chars; Idempotency-Key header required (house rule) though mark8ly ignores it.
  - **Suspended-only, enforced here:** before purging, the handler fetches the preview and refuses with 409 "only a suspended store can be deleted" unless `status == "suspended"`.
  - Error mapping: `confirmation_mismatch` → 409 "the store changed since the preview — review it again"; `tenant_not_found` → 404 "no such store (it may already be deleted)"; `invalid_reason_code` / `invalid_request` → 400; `purge_incomplete` → 502 "deleted, but mark8ly's local cleanup is still running; it retries on its own"; `purge_unaudited` → 500 "deleted, but mark8ly could not write its audit row"; bare 404 → 501 "mark8ly does not offer store deletion"; transport → 503.
- Console:
  - `lib/tenant-purge.ts` (types + parsers, no imports) and fetchers in `lib/platform-api.ts`.
  - Server actions (in `app/(console)/mark8ly/tenants/actions.ts`): `previewStorePurgeAction(tenantId)` and `purgeStoreAction({tenantId, storeSlugs, reasonCode, reason})`; both `checkOperatorCapabilityLive(session, "hard-delete")` (plus `platform` as the surface); purge writes a console audit row `mark8ly.tenant.purge` (target: tenant name and id; summary: total_rows) with `auditedOperation`/`writeAuditEntry`, refusals included; `revalidatePath("/mark8ly/tenants")`.
  - Dialog on the tenant directory, **only for suspended rows and only when the session holds `hard-delete`** ("Delete store…", destructive styling):
    1. Preview: tenant name, its store slugs, the tables that have rows (table, rows) and the total; "this cannot be undone"; legal records mark8ly keeps (billing archive, attestations) named in one line.
    2. Reason code (select of the six, plain-English labels) and optional reason; with `erasure_request` the reason field is disabled and says free text is not kept for erasure requests.
    3. Type the tenant's name exactly to enable **Delete store permanently**.
    - Sends the preview's `store_slugs` (so a store added since is refused by mark8ly).
    - Outcomes: success → close, show "Deleted <name>: N rows" and refresh; 409 mismatch → back to step 1 with a fresh preview; 404 → "already deleted", refresh; 502 purge_incomplete → success-with-warning wording; others → the mapped message, dialog stays open.
  - `docs/RBAC-CAPABILITIES.md`: add mark8ly store deletion under `hard-delete`.
- `audit-describe.ts`: verb for `mark8ly.tenant.purge` ("deleted the store {target}").
- No AI attribution in git artefacts. Merge only on Mahesh's "merge once green".

## Review Focus

1. No path purges a tenant that is not suspended, including a direct POST to platform-api or the server action (not just the UI).
2. No path purges without `hard-delete`; a `platform`-only operator never sees the button and is refused at both layers (refusal audited).
3. The store slugs sent are the preview's, never typed or edited by the operator; a stale preview gets 409 and a fresh preview.
4. A double click / retry after success cannot purge twice and reads as "already deleted", not an error.
5. `erasure_request` free text never leaves the console (not sent, not audited).

---

### Task 1: platform-api purge routes
- [ ] Tests first (handler: gates, suspended check via preview, body validation, error mapping table, 501; capability_test entries; service tests). Implement in the tenants module (handler, service, federation calls through the existing client). `go vet ./...`, `go test ./...` (migrate's Postgres tests may fail without a local socket — report). Commit `feat(platform-api): preview and delete a mark8ly store`.

### Task 2: console dialog, actions, audit
- [ ] Tests first (parsers, fetchers, actions: capability, audit row on success and refusal, erasure text dropped; dialog: three steps, typed name gate, suspended-only + hard-delete-only visibility, each outcome). Implement; console unit/tsc/lint. Commit `feat(console): delete a suspended mark8ly store, with a preview`.
