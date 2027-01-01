import { describe, expect, it } from "vitest";
import {
  isNavGroup,
  mark8lyNav,
  navItems,
  platformNav,
  type NavEntry,
} from "./nav";
import { productEntities } from "./products";
import { isPending, isRetired, webPath } from "./routes";

// The walker now lives in nav.ts, because the console's command palette needs
// the same one — see `navItems`. This alias keeps the assertions below reading
// as they did.
function collectItems(
  entries: readonly NavEntry[],
): readonly { name: string; route: Parameters<typeof webPath>[0] }[] {
  return navItems(entries);
}

describe("mark8lyNav", () => {
  it("resolves its route through webPath without throwing", () => {
    // A rail entry pointing at an id absent from
    // routes.ts is the drift this package exists to prevent. `webPath` may
    // legitimately return undefined — this rail is console-native and apps/web
    // never served it — what it must not do is throw.
    for (const item of navItems(mark8lyNav)) {
      expect(() => webPath(item.route)).not.toThrow();
    }
  });

  it("carries the generic product surfaces and the CSM queue, and nothing else", () => {
    // Named and ordered rather than counted: arbitrage appeals and app
    // credentials are deferred BY DECISION (§5), so re-adding either fails
    // with the reason attached rather than with "expected 5 to be 4".
    //
    // The order is asserted too, because it is a decision — Overview, then
    // one entry per §3.4 entity type in `PRODUCTS.mark8ly.entities` order,
    // then the one still-pending entry last.
    const names = navItems(mark8lyNav).map((item) => item.name);
    expect(names).toEqual([
      "Overview",
      "Tenants",
      "Users",
      "Billing",
      "Announcements",
      "Maintenance",
      "Email templates",
      "Delivery",
      "Onboarding assistance",
      "Support chat",
      "Migration fast-path review",
    ]);
    expect(navItems(mark8lyNav).map((item) => item.route)).toEqual([
      "mark8ly.overview",
      "mark8ly.tenants",
      "mark8ly.users",
      "mark8ly.billing",
      "mark8ly.announcements",
      "mark8ly.maintenance",
      "mark8ly.emailTemplates",
      "mark8ly.delivery",
      "mark8ly.onboardingAssistance",
      "mark8ly.supportChat",
      "mark8ly.migrationFastPath",
    ]);
  });

  it("has one entry per entity type mark8ly declares, and no more", () => {
    // The rail's two entity surfaces are `/mark8ly/<type>` pages served by
    // `app/(console)/[product]/[entity]/page.tsx`, which refuses a type the
    // product does not declare. A rail entry for an undeclared type would
    // therefore be a door onto that refusal, and an undeclared entity type
    // silently dropped from `PRODUCTS` would leave one here pointing nowhere.
    const routes = navItems(mark8lyNav).map((item) => item.route);
    for (const type of productEntities("mark8ly")) {
      expect(routes, `no rail entry for declared entity type "${type}"`).toContain(
        `mark8ly.${type}`,
      );
    }
    // Guards the guard: an empty declaration would satisfy the loop above.
    expect(productEntities("mark8ly").length).toBeGreaterThan(0);
  });

  it("offers no retired surface", () => {
    const retired = collectItems(mark8lyNav)
      .filter((item) => isRetired(item.route))
      .map((item) => `${item.name} (${item.route})`);
    expect(
      retired,
      `Retired routes must be dropped from the rail, not left in it: ` +
        `${retired.join(", ")}`,
    ).toEqual([]);
  });

  it("shows the queue as pending rather than linking it", () => {
    // The endpoint is live upstream — both mark8ly routes answer 401 in
    // production, not 404 — but the console has no page yet. `pending` means
    // "the rail links to apps/console", so clearing it before the page exists
    // points the rail and the palette at a 404. This is a deliberate hold, and
    // this test is what makes flipping it a decision rather than a reflex.
    expect(isPending("mark8ly.migrationFastPath")).toBe(true);
  });

  it("links the email template editor rather than showing it as pending", () => {
    // #588, and the inverse of the assertion this replaces. The rail entry was
    // a SOON badge while the surface waited on mark8ly to serve the templates
    // on the platform admin contract and on platform-api to grow a module for
    // them. Both landed, and the console serves `/mark8ly/email-templates`, so
    // `pending` would now render a built surface inert behind a badge — the
    // same failure the audit-log and generic-surface assertions guard.
    //
    // What has NOT changed is the ban on linking the `web` path: apps/web
    // still serves the auth half of the registry over the cross-DB write path
    // this surface exists to replace, and nothing renders a link there.
    expect(isPending("mark8ly.emailTemplates")).toBe(false);
  });

  it("links the three generic surfaces rather than showing them as pending", () => {
    // Their pages exist — `app/(console)/[product]/page.tsx` and
    // `[product]/[entity]/page.tsx` serve all three. `pending` would render a
    // built surface inert behind a SOON badge, the same failure the platform
    // rail's audit-log assertion guards.
    for (const id of ["mark8ly.overview", "mark8ly.tenants", "mark8ly.users", "mark8ly.billing"] as const) {
      expect(isPending(id), `${id} should be linkable`).toBe(false);
    }
  });
});

describe("platformNav", () => {
  it("offers no retired surface", () => {
    // A retired route has no page anywhere the console can send someone: the
    // capability moved into another surface. Listing it would put a door in
    // the rail that opens onto a redirect at best.
    const retired = collectItems(platformNav)
      .filter((item) => isRetired(item.route))
      .map((item) => `${item.name} (${item.route})`);
    expect(
      retired,
      `Retired routes must be dropped from the rail, not left in it: ` +
        `${retired.join(", ")}`,
    ).toEqual([]);
  });

  it("links the audit log rather than showing it as pending", () => {
    // The console serves this page. `pending` would render it inert with a
    // SOON badge — a built surface unreachable from the rail, which is the
    // same failure #134 complains about, in reverse.
    const audit = collectItems(platformNav).find(
      (item) => item.route === "platform.auditLog",
    );
    expect(audit).toBeDefined();
    expect(isPending("platform.auditLog")).toBe(false);
  });

  it("resolves every item's route through webPath without throwing", () => {
    // Guards the guard above: if `collectItems` stopped descending into
    // groups it would return nothing and every assertion here would pass by
    // examining an empty list.
    //
    // `webPath` may legitimately return undefined for a console-native surface
    // (see RouteEntry.web); what it must never do is throw, which is what an
    // id absent from ROUTES does.
    const items = collectItems(platformNav);
    expect(items.length).toBeGreaterThan(5);
    for (const item of items) {
      expect(() => webPath(item.route)).not.toThrow();
    }
  });

  it("carries signups and announcements on mark8ly's rail, not the platform rail", () => {
    // Signups is mark8ly's funnel and is reached through the Overview tab row,
    // so it has no rail entry of its own; announcements is a rail entry.
    const platform = collectItems(platformNav).map((item) => item.route);
    const mark8ly = navItems(mark8lyNav).map((item) => item.route);
    expect(platform).not.toContain("mark8ly.signups");
    expect(platform).not.toContain("mark8ly.announcements");
    expect(mark8ly).toContain("mark8ly.announcements");
    expect(mark8ly).not.toContain("mark8ly.signups");
  });

  it("links the signups funnel rather than showing it as pending", () => {
    // The console serves this page; `pending` would render it inert.
    expect(isPending("mark8ly.signups")).toBe(false);
    expect(isPending("mark8ly.announcements")).toBe(false);
  });

  it("gives the CRM one rail entry, named CRM", () => {
    // Five Sales entries read as five tools; they are one page with tabs.
    // `platform.crm` is not `exact`, so the one entry stays lit on every
    // /platform/crm/* page (follow-ups, do-not-contact, templates, a lead).
    const sales = platformNav.filter(isNavGroup).find((group) => group.name === "Sales");
    expect(sales?.items).toEqual([
      { name: "CRM", route: "platform.crm", icon: "list-checks" },
    ]);
  });

  it("keeps the CRM's off-rail pages served rather than pending", () => {
    // Off the rail is not unbuilt: the follow-ups queue, templates (reached
    // from the DM composer), do-not-contact and import are tabs, links and
    // a button on the CRM page.
    for (const id of [
      "platform.crmFollowUps",
      "platform.crmTemplates",
      "platform.crmSuppressions",
      "platform.crmImport",
    ] as const) {
      expect(isPending(id), id).toBe(false);
    }
  });

  it("has exactly the target groups, items and route ids, in order", () => {
    const shape = platformNav.filter(isNavGroup).map((group) => [
      group.name,
      group.items.map((item) => [item.name, item.route]),
    ]);
    expect(platformNav.every(isNavGroup)).toBe(true);
    expect(shape).toEqual([
      ["Home", [["Dashboard", "platform.dashboard"]]],
      ["Support", [["Tickets", "platform.tickets"]]],
      ["Sales", [["CRM", "platform.crm"]]],
      ["Costs", [["Billing", "platform.billing"], ["Cloud costs", "platform.costs"]]],
      ["AI", [["AI usage", "platform.aiUsage"]]],
      [
        "Admin",
        [
          ["Audit log", "platform.auditLog"],
          ["Agent keys", "platform.agentKeys"],
        ],
      ],
    ]);
  });
});
