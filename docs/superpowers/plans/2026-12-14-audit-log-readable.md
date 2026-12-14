# Readable audit log Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The audit log reads as plain sentences ("Mahesh created a Muse key", "Muse added Krafty Knots"), names people instead of Cognito ids, links targets, shows local times, filters by person and action, and stops filling with "unknown" refusals.

**Architecture:** Rows are unchanged in the database (the console's `actor` stays the operator's `sub`, a documented contract). Presentation happens at read time: the page resolves actor ids to people (Cognito, cached) and key ids to key labels, a pure `describeEntry` turns each row into a sentence with an optional link, and the timeline renders it through `AuditLogViewer`'s existing `renderSummary` slot with a local timestamp. No design-system change.

**Tech Stack:** Next.js console, `@tesserix/web` 2.3 `AuditLogViewer`, `@aws-sdk/client-cognito-identity-provider` (console already holds `AdminGetUser`), vitest.

**Spec:** Mahesh's request (2026-12-14, chat): fix the audit log — names not ids, plain labels, linked targets, local times, person/action filters, and the "unknown" rows. No separate spec; this plan is the decision record.

## Global Constraints

- Never rewrite stored rows; never hide a real refusal. A request with no session at all is not an operator and is not recorded as one.
- Actor display: Cognito `sub` → the person's name or email; `agent:muse` → "Muse", `agent:claude-audit` → "Claude audit"; an id Cognito no longer knows (Zitadel-era, deleted user) → "Former account (abcd1234)" (first 8 chars); product rows keep the email the product recorded.
- Unknown action keys still render, humanised (`branding.updated` → "updated branding"), never dropped.
- Refusals render with the viewer's `warning` severity.
- No AI attribution in commits or PR text.

## Review Focus

1. A Cognito lookup failing or slow → the page still renders, with "Former account (…)" or the short id, never an error page (Task 2 test).
2. A product row whose actor is an email → shown as is, not looked up (Task 2 test).
3. A target that is not a UUID (a path, a name) → shown as text, never a broken link (Task 3 test).
4. Filtering by a person or action that matches nothing → the filtered-empty state, not "no entries yet" (Task 4 test).
5. Times render in the viewer's local zone with the ISO value in `<time dateTime>` (Task 4 test).

---

### Task 1: Stop recording refusals for requests with no session

**Files:** `apps/console/app/(console)/layout.tsx`, `apps/console/app/(console)/layout.access.test.tsx`

Cause: `/auth/*` and `/login/*` are public prefixes in the middleware, so an unknown path under them (`/auth/foo`) reaches `(console)/[product]/[entity]` with no session; the layout refuses it at `read` and records actor "unknown".

- [ ] **Step 1:** Test `"answers not-found without recording a refusal when there is no session"` — session null, enforcing on → `notFound` called, `recordDeniedAttempt` not called. Existing test "records the refusal before answering not-found" (with a session) stays green.
- [ ] **Step 2–4:** FAIL → in the catch, record only when `session` is non-null → PASS.
- [ ] **Step 5:** Commit `fix(console): don't record a refusal for a request with no session`.

### Task 2: Who did it

**Files:** Create `apps/console/lib/audit-actors.ts`; test `apps/console/lib/audit-actors.test.ts`

**Interfaces:**
- `type ActorLabel = { label: string; email?: string }`
- `resolveActors(actors: readonly string[], deps?: { lookup?: (sub: string) => Promise<{ name?: string; email?: string } | null> }): Promise<Map<string, ActorLabel>>` — de-duplicates; emails pass through; `agent:*` from `AGENTS` (`lib/crm-keys/agents.ts`); `unknown` → "Signed-out visitor"; anything else looked up (default: Cognito `AdminGetUser` with `Username = sub`, attributes `name`, `email`; 10-minute in-memory cache; each lookup bounded to 1.5 s; failures → "Former account (xxxxxxxx)" and not cached).

- [ ] **Step 1: Tests:** email passthrough, agents, "unknown", resolved sub → name (falls back to email), lookup null → "Former account (a1d33d4a)", lookup throws or times out → same, de-duplication (one lookup per distinct sub), cache (second call no lookup).
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(console): resolve audit actors to people`.

### Task 3: What they did, to what

**Files:** Create `apps/console/lib/audit-describe.ts`; test `apps/console/lib/audit-describe.test.ts`

**Interfaces:**
- `type DescribedEntry = { actor: string; verb: string; target?: { text: string; href?: string }; severity?: "warning" }`
- `describeEntry(entry: SourcedAuditEntry, actors: Map<string, ActorLabel>, keyLabels: Map<string, string>): DescribedEntry`
- `ACTION_VERBS: Record<string, string>` — every action the console writes: `crm.organisation.create` "added", `.update` "edited", `.delete` "deleted", `.review` "reviewed", `crm.contact.create|update|erase|setPrimary`, `crm.opportunity.create|void|restore`, `crm.stage.change` "moved the stage of", `crm.next_action.set`, `crm.activity.log` "logged activity on", `crm.outreach.dm` "sent a DM to", `crm.import` "imported", `crm.suppression.add|remove`, `crm.template.create|archive`, `crm.product.set`, `crm.conversion.link`, `crm.key.issue` "created", `crm.key.revoke` "revoked", `crm.connector.<tool>` ("added a lead via the connector:", …), `capability.refused.<kind>` "was refused", and the `billing.*` keys (catalog draft/publish/parity, promo create/update/deactivate/coupon mint, tenant override mint/retire). Anything else: humanised (`a.b_c.d` → "d b c a"-style readable fallback: last segment as verb + rest as noun, e.g. `branding.updated` → "updated branding").
- Targets: a UUID under `crm.organisation.*`, `crm.contact.*`, `crm.opportunity.*`, `crm.activity.*`, `crm.connector.*` with an organisation id → link `/platform/crm/<id>`; a `crm.key.*` id → its key label from `keyLabels` ("Muse key txk_AbCdEfGh"); a refusal target path → the path as text (`/platform/agent-keys`); other values → text; `agent:<id>` targets → the agent's label.
- `severity: "warning"` for `capability.refused.*`.

- [ ] **Step 1: Tests:** one row per action family above (sentence text), the fallback humaniser, link vs text targets (Review Focus 3), key label lookup and missing key, refusal severity, product row unchanged actor.
- [ ] **Step 2–4:** FAIL → implement → PASS. **Step 5:** Commit `feat(console): describe audit entries in plain words`.

### Task 4: The page

**Files:** `apps/console/app/(console)/platform/audit-log/page.tsx`, `audit-timeline.tsx`, `apps/console/lib/crm-keys/keys.ts` (add `keyLabels(ids: string[]): Promise<Map<string,string>>`), tests: `page.test.tsx`, `audit-timeline.render.test.tsx`

- [ ] Page: after merging rows, `resolveActors` over distinct actors and `keyLabels` over `crm.key.*` targets (both best-effort: failure → empty maps), `describeEntry` per row; pass `described` alongside entries.
- [ ] Filters: `actor` (options = the people present in the loaded rows, labelled) and `action` (families: CRM, Keys, Billing, Access refusals, Products) applied to the loaded rows server-side; empty result with a filter active → filtered-empty state (Review Focus 4).
- [ ] Timeline: `renderSummary` draws `<actor> <verb> <target link/text>`; `timestamp` = local time via `Intl.DateTimeFormat` (date + time, viewer's zone) rendered client-side, `dateTime` = ISO (Review Focus 5); `severity` from `describeEntry`.
- [ ] Tests: headline text for a console row, a product row, a refusal; link present for an organisation target; local time formatting with a fixed TZ; filters.
- [ ] Full console suite, lint, `tsc`, `next build`. Commit `feat(console): a readable audit log`.

### Task 5: Verify after deploy

- [ ] Mahesh's rows show his name; the key row reads "… created Muse key txk_…"; no new "unknown" rows after an `/auth/foo` probe.
