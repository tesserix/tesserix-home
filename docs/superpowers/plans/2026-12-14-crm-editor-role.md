# CRM editor role Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Cognito group `crm-editor` whose members reach the CRM (view, add, edit, log activity, do-not-contact) and nothing else; CSV import moves behind a new `crm-import` capability that only super-admin holds.

**Architecture:** Capabilities come from the pre-token trigger mapping Cognito groups to an access-token claim; the console and platform-api gate on that claim. Add one capability to the shared vocabulary (TS + Go, kept equal by a contract test), one group, one mapping, and move the import gate.

**Tech Stack:** SST v3, Cognito pre-token V2 trigger (TypeScript), Next.js console, Go (platform-auth), vitest, go test.

**Spec:** `docs/superpowers/specs/2026-12-14-crm-team-and-agents-design.md` (Part 2).

## Global Constraints

- Group name `crm-editor`; capabilities exactly `["read", "crm"]`; `super_admin: false`.
- New capability `crm-import`, a risk capability; super-admin holds it, `crm-editor` does not.
- `crm-editor` must NOT get: `crm-import`, `hard-delete`, `mass-send`, `support`, `billing`, `platform`, any product surface.
- Do-not-contact (`platform.crmSuppressions`) stays on `crm` — editors may use it.
- A user in both groups gets the union.
- No AI attribution in commits or PR text.

## Review Focus

1. A `crm-editor` opening `/platform/crm/import` directly (typed URL) → refused by the layout gate, not just hidden (Task 3 test).
2. A `crm-editor` calling the import server action directly (bypassing the page) → `CapabilityError` (Task 3 test).
3. A `crm-editor` landing on `/` (home) after sign-in → sees the shell with the CRM rail entry and no Platform/Mark8ly sections; no error page (Task 3 manual check after deploy; `visibleNav` test in Task 3).
4. A user in `super-admin` and `crm-editor` → still every operator capability (Task 1 test).
5. platform-api receiving a token with `crm-import` → accepted, not rejected as unknown (Task 2 contract test).

---

### Task 1: Group → capability mapping

**Files:**
- Modify: `infra/aws/functions/pre-token.ts`
- Modify: `infra/aws/sst.config.ts` (beside `new aws.cognito.UserGroup("SuperAdmin", …)` ~line 98)
- Modify: `infra/aws/scripts/invite-staff.sh` (`--crm-editor` flag beside `--super-admin`)
- Test: `infra/aws/functions/pre-token.test.ts`

**Interfaces:**
- Produces: access-token claims `capabilities` and `super_admin` per group.

- [ ] **Step 1: Write the tests** in `pre-token.test.ts`:
  - `"crm-editor gets read and crm only"` → `capabilities` equals `["read","crm"]`, `super_admin` false, id token `super_admin` false.
  - `"super-admin plus crm-editor gets every operator capability"` → same as super-admin alone, `super_admin` true.
- [ ] **Step 2: Run** `pnpm --filter infra-aws exec vitest run functions/pre-token.test.ts` (use the package name from `infra/aws/package.json`). Expected: FAIL on the new cases.
- [ ] **Step 3: Implement** a `GROUP_CAPABILITIES: Record<string, readonly Capability[]>` map (`"super-admin"` → `OPERATOR_CAPABILITIES`, `"crm-editor"` → `["read","crm"]`); claims are the de-duplicated union over the user's groups, in vocabulary order. Update the "Only super-admin exists" comment. Add `new aws.cognito.UserGroup("CrmEditor", { userPoolId: pool.id, name: "crm-editor", description: "Social media team: the CRM only" })`. Add `--crm-editor` to `invite-staff.sh` (usage line, flag parse, `admin-add-user-to-group --group-name crm-editor`); the two flags may be combined.
- [ ] **Step 4: Run** the test → PASS; `bash -n infra/aws/scripts/invite-staff.sh`.
- [ ] **Step 5: Commit** `feat(infra): crm-editor group for CRM-only staff`.

### Task 2: `crm-import` capability

**Files:**
- Modify: `packages/platform-auth/src/capabilities.ts` (add to `CAPABILITIES` after `"crm"`'s surfaces block, in the risk-verb section, and to `RISK_CAPABILITIES`)
- Modify: `platform-auth/capabilities.go` (`CapCRMImport Capability = "crm-import"`, and in `Capabilities`)
- Test: `platform-auth/capabilities_contract_test.go` (existing — must pass), `packages/platform-auth/src/*capabilities*.test.ts`, `infra/aws/functions/pre-token.test.ts`

**Interfaces:**
- Produces: `Capability` union includes `"crm-import"`; `OPERATOR_CAPABILITIES` (pre-token) therefore includes it.

- [ ] **Step 1: Write the test** in the TS capabilities test: `RISK_CAPABILITIES` contains `"crm-import"` and `MACHINE_CAPABILITIES` does not; in `pre-token.test.ts`, super-admin's claim contains `"crm-import"`, crm-editor's does not.
- [ ] **Step 2: Run** them → FAIL.
- [ ] **Step 3: Implement** — doc comment on the new entry: "CSV import into the CRM: up to 500 contacts in one action. Separate from `crm` so CRM editors can work leads one at a time without bulk-loading." Mirror in Go.
- [ ] **Step 4: Run** `pnpm --filter @tesserix/platform-auth test`, `(cd platform-auth && go test ./...)`, the pre-token test → PASS. Rebuild `@tesserix/platform-auth` if consumers read its `dist`.
- [ ] **Step 5: Commit** `feat(auth): crm-import capability`.

### Task 3: Gate CSV import on `crm-import`

**Files:**
- Modify: `packages/console-core/src/routes.ts` (`"platform.crmImport".capability` → `"crm-import"`; keep the surrounding comment accurate)
- Modify: `apps/console/app/(console)/platform/crm/import/actions.ts:223` (`{ capability: "crm-import" }`)
- Modify: `apps/console/app/(console)/platform/crm/crm-tool-links.tsx` and its caller `page.tsx:567` (hide "Import leads" without `crm-import`)
- Test: `packages/console-core/src/routes.test.ts` (or wherever route capabilities are asserted), `apps/console/app/(console)/platform/crm/import/actions.test.ts`, a render test for `CrmToolLinks`, `apps/console/app/(console)/layout.access.test.tsx`

**Interfaces:**
- Consumes: `"crm-import"` from Task 2.
- Produces: `CrmToolLinks({ canImport }: { canImport: boolean })`.

- [ ] **Step 1: Write the tests:**
  - routes: `capabilityForPath("/platform/crm/import") === "crm-import"`; `capabilityForPath("/platform/crm/suppressions") === "crm"`.
  - import actions: a session with `["read","crm"]` gets a capability refusal from the import action; `["read","crm","crm-import"]` proceeds (follow the file's existing gate-test pattern).
  - `CrmToolLinks`: `canImport={false}` renders "Do-not-contact" and no "Import leads"; `canImport={true}` renders both.
  - `layout.access.test.tsx`: a `["read","crm"]` session is refused on `/platform/crm/import` and admitted on `/platform/crm` and `/platform/crm/suppressions`.
  - nav: `visibleNav(…, ["read","crm"], true)` contains the CRM entries except Import and no Platform/Mark8ly-only entries.
- [ ] **Step 2: Run** `pnpm --filter @tesserix/console-core test` and `pnpm --filter console exec vitest run app/(console)/platform/crm app/(console)/layout.access.test.tsx` → FAIL on the new cases.
- [ ] **Step 3: Implement.** `page.tsx` passes `canImport` from the session's live capabilities the same way the page already reads them (or `hasCapability(session.roles, "crm-import")` if the page has no live read — the action and layout gates are the real enforcement; the link is discoverability).
- [ ] **Step 4: Run** the suites → PASS; `pnpm --filter console lint`; console `tsc --noEmit` has no new errors.
- [ ] **Step 5: Commit** `feat(console): CSV import needs crm-import`.

### Task 4: Verify after deploy

- [ ] `aws cognito-idp list-groups` on the staff pool lists `crm-editor`.
- [ ] Mahesh invites one team member: `infra/aws/scripts/invite-staff.sh production <email> --crm-editor` (run by Mahesh in a terminal).
- [ ] That person sees the CRM only, can add/edit a lead and a do-not-contact entry, sees no "Import leads", and gets refused at `/platform/crm/import`.
