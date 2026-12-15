# CRM as one page — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Platform rail's five Sales entries become one "CRM" item. `/platform/crm` is the leads list with a follow-ups strip on top, CRM tabs, and an Import button for those who may import.

**Architecture:** Swap two pages and add one shared tab bar. The leads list (today `/platform/crm/organisations`) moves to `/platform/crm`, the follow-ups queue (today `/platform/crm`) moves to `/platform/crm/follow-ups`, and `/platform/crm/organisations` redirects to `/platform/crm` keeping its query string. Every CRM page shows the same `CrmTabs`. No data, action or capability changes.

**Tech Stack:** Next.js 16 App Router (server pages, `redirect()` from `next/navigation`), console kit, `@tesserix/console-core` routes and nav, vitest.

**Spec:** agreed in chat 2026-12-15 (Mahesh): one CRM sidebar item; org list shown; Import as a button (only for `crm-import` holders); do-not-contact reachable as a tab (it lists handles with no organisation, so it is not a filter); templates off the rail, reached from the DM composer; follow-ups on top.

## Global Constraints

- Nav: the Platform rail's "Sales" group keeps its name and has exactly one item: `{ name: "CRM", route: "platform.crm", icon: "list-checks" }`. Because `platform.crm` is not `exact`, it stays highlighted on every `/platform/crm/*` page.
- Routes (packages/console-core/src/routes.ts):
  - `platform.crm` → `/platform/crm`, capability `crm` (now the leads list).
  - `platform.crmOrganisations` is replaced by `platform.crmFollowUps` → `/platform/crm/follow-ups`, capability `crm` (the queue).
  - `platform.crmImport` (`/platform/crm-import`, `crm-import`), `platform.crmSuppressions` (`/platform/crm/suppressions`, `crm`), `platform.crmTemplates` (`/platform/crm/templates`, `crm`) stay as routes (pages, search, capability gate) but are not in the nav.
- `CrmTabs` (new, `app/(console)/platform/crm/crm-tabs.tsx`), rendered at the top of the leads, follow-ups and do-not-contact pages, in this order: **Leads** (`/platform/crm`), **Follow-ups** (`/platform/crm/follow-ups`), **Awaiting review** (`/platform/crm?review=pending`, with the pending count when known), **Rejected** (`/platform/crm?review=rejected`), **Do-not-contact** (`/platform/crm/suppressions`). The current one is marked `aria-current="page"`. It replaces the leads list's existing `REVIEW_LISTS` tabs.
- Leads page (`/platform/crm`): today's organisations page moved as is (filters, sort, paging, `?import=`, `?review=`), plus:
  - A follow-ups strip above the list: "N due · M drifting" and up to 5 due organisations (name, next action, due date, each linking to `/platform/crm/<id>`), then "All follow-ups →" to `/platform/crm/follow-ups`. A failed queue read hides the strip, never the list.
  - Header actions: "Add organisation" (existing) and **Import** → `/platform/crm-import`, shown only when the session holds `crm-import`.
- Follow-ups page (`/platform/crm/follow-ups`): today's `/platform/crm` page moved as is (tabs work/handoff/closed/funnel, filters, cursors); every URL builder in `crm/url.ts` and `tabHref` uses the new base path.
- `/platform/crm/organisations` page becomes `redirect("/platform/crm" + query string)`; `/platform/crm/organisations/new` stays where it is and returns to `/platform/crm` after saving.
- Templates: `TemplateComposer` gets a "Manage templates" link to `/platform/crm/templates` (always visible; its empty-state sentence links there instead of naming a rail entry). The templates page breadcrumb stays CRM → Templates.
- Breadcrumbs and redirects after actions point at the new paths; every `revalidatePath` that named `/platform/crm/organisations` names `/platform/crm`, and the queue's name `/platform/crm/follow-ups` (keep `/platform/crm` too where the strip shows queue data).
- `CrmToolLinks` is removed or reduced to what the header still needs; do not leave dead links.
- Unchanged: organisation detail at `/platform/crm/<id>`, all server actions and their capabilities, the audit log's lead links.
- No AI attribution in git artefacts. Merge only on Mahesh's "merge once green".

## Review Focus

1. A CRM editor (capabilities `read` + `crm`, no `crm-import`) never sees Import on any CRM page, and the rail shows exactly one CRM item.
2. Old links keep working: `/platform/crm/organisations?import=<id>&review=pending` lands on `/platform/crm` with the same query; the import result's link opens the imported rows.
3. The follow-ups strip failing (queue read error) leaves the leads list intact.
4. Paging and filters on the follow-ups page still work at the new path (cursor links, tab links, filter clearing).
5. The rail highlights CRM on the leads, follow-ups, do-not-contact, templates and organisation pages.

---

### Task 1: Routes, nav and the page swap

- [ ] Tests first: console-core (`routes.ts` ids and paths above, `nav.ts` single CRM item, `nav.test.ts`, `routes.console.test.ts`, route-access tests); `app/(console)/layout.access.test.tsx`; the leads page and follow-ups page tests at their new paths (`crm/page.test.tsx` → follow-ups, organisations tests → leads); a redirect test for `/platform/crm/organisations` keeping the query; `crm/url.ts` builders' base path.
- [ ] Move the pages and their tests (`git mv`), update `url.ts`, breadcrumbs, `revalidatePath` calls, `organisations/new` and `import-view` links, the command palette / search tests that list "Crm Organisations".
- [ ] `pnpm --filter console test:unit`, `tsc --noEmit`, `lint`; console-core `vitest run` (after `pnpm -r --filter "./packages/**" build`). Commit `feat(console): one CRM page — leads at /platform/crm, follow-ups below it`.

### Task 2: CRM tabs, follow-ups strip, Import button, templates link

- [ ] Tests first: `CrmTabs` render (order, hrefs, `aria-current`, pending count); leads page shows the strip (counts, ≤5 items, "All follow-ups" link), hides it when the queue read fails, shows Import only with `crm-import`; follow-ups and do-not-contact pages render `CrmTabs` with their tab current; composer shows "Manage templates".
- [ ] Implement; same checks. Commit `feat(console): CRM tabs, follow-ups strip and Import on the CRM page`.
