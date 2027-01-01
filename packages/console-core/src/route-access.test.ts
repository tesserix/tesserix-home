import { describe, expect, it } from "vitest";
import { capabilityForPath, routeForPath } from "./route-access";
import { consolePath, routeCapability } from "./routes";

/**
 * Resolving a request path to the capability that guards it (#262).
 *
 * This is the ACCESS gate, so the thing under test is not "does it find a
 * route" but "can a path reach a surface without presenting its capability".
 */

describe("routeForPath", () => {
  it("resolves a surface's own path to that surface", () => {
    expect(routeForPath(consolePath("platform.crm"))).toBe("platform.crm");
  });

  // A detail page is not its own route entry. It must inherit the capability
  // of the surface it belongs to, or every record page in the console would
  // be ungated by virtue of not being listed.
  it("resolves a nested detail path to its parent surface", () => {
    expect(routeForPath(`${consolePath("platform.crm")}/11111111-1111-4111-8111-111111111111`))
      .toBe("platform.crm");
  });

  // Segment boundaries, not string prefixes — the reason `isRouteActive`
  // matches the way it does. `/platform/crmXYZ` is not inside `/platform/crm`.
  it("does not match a path that merely shares a string prefix", () => {
    expect(routeForPath(`${consolePath("platform.crm")}XYZ`)).toBeUndefined();
  });

  it("returns undefined for a path no surface declares", () => {
    expect(routeForPath("/nothing/here")).toBeUndefined();
  });
});

describe("the mark8ly billing surface", () => {
  it("is gated on billing, catalog child included", () => {
    expect(routeForPath("/mark8ly/billing")).toBe("mark8ly.billing");
    expect(capabilityForPath("/mark8ly/billing")).toBe("billing");
    expect(capabilityForPath("/mark8ly/billing/catalog")).toBe("billing");
  });
});

describe("the mark8ly signups and announcements surfaces", () => {
  it("keeps the capabilities the platform ids carried", () => {
    expect(capabilityForPath("/mark8ly/announcements")).toBe("mass-send");
    // Viewable on `platform`; the write verb is checked by the action and the API.
    expect(capabilityForPath("/mark8ly/maintenance")).toBe("platform");
    expect(capabilityForPath("/mark8ly/signups")).toBe("platform");
    expect(capabilityForPath("/mark8ly/signups/sessions")).toBe("platform");
    expect(routeForPath("/mark8ly/signups/sessions")).toBe("mark8ly.signupSessions");
  });
});

describe("capabilityForPath", () => {
  it("returns the capability the resolved surface declares", () => {
    expect(capabilityForPath(consolePath("platform.crm"))).toBe(routeCapability("platform.crm"));
  });

  it("gives a detail page the same capability as its surface", () => {
    expect(capabilityForPath(`${consolePath("platform.crm")}/abc`))
      .toBe(routeCapability("platform.crm"));
  });

  /**
   * An undeclared path falls back to the ENTRY capability, not to a refusal.
   *
   * Deliberate, and the direction matters. Refusing would make every page
   * that is not a rail entry — a new surface, a nested tool, an error page —
   * 404 for everyone until someone remembers to declare it, which turns this
   * gate into an outage generator and would be discovered in production.
   *
   * The cost is that an undeclared surface is guarded only by console entry.
   * That is exactly today's behaviour for every page, so this cannot make
   * anything less safe than it is now; it makes declared surfaces safer and
   * leaves undeclared ones where they were. `routes.console.test.ts` is what
   * stops a surface going undeclared in the first place.
   */
  it("falls back to console entry for a path no surface declares", () => {
    expect(capabilityForPath("/nothing/here")).toBe("read");
  });

  /**
   * THE LOCKOUT INVARIANT. `safeReturnPath` defaults to `/`, so the landing
   * page must be reachable by anyone who can enter the console at all — or a
   * narrow operator signs in and receives a 404 with no shell, no rail, and no
   * route to the surfaces they DO hold.
   *
   * Pinned as an invariant rather than as "the dashboard is `read`", because
   * the failure is about the LANDING PAGE, whatever route happens to own it.
   * `platform.dashboard` owns `/` today and correctly declares `platform` for
   * its web and mobile dashboards; a future route change must not be able to
   * make `/` unreachable without failing here.
   */
  it("keeps the landing page reachable by anyone who can enter", () => {
    expect(capabilityForPath("/")).toBe("read");
  });

  // The surface's own capability is untouched — this exempts the SHELL, not
  // the dashboard. An operator without `platform` still cannot reach
  // /admin/dashboard or the rail entry that points at it.
  it("does not weaken the dashboard surface itself", () => {
    expect(routeCapability("platform.dashboard")).toBe("platform");
  });
});

import { visibleNav } from "./route-access";
import { platformNav } from "./nav";
import { isNavGroup, type NavEntry } from "./nav";

describe("the CRM import door", () => {
  // CRM editors hold `crm` but not `crm-import`: they work leads one at a
  // time and keep the do-not-contact list, but cannot bulk-load.
  it("is gated on crm-import, while do-not-contact stays on crm", () => {
    expect(capabilityForPath(consolePath("platform.crmImport"))).toBe("crm-import");
    expect(capabilityForPath(consolePath("platform.crmSuppressions"))).toBe("crm");
    expect(capabilityForPath(consolePath("platform.crm"))).toBe("crm");
  });

  it("is not on a CRM editor's rail, which shows exactly one CRM item", () => {
    const sales = visibleNav(platformNav, ["read", "crm"], true)
      .filter(isNavGroup)
      .find((e) => e.name === "Sales");
    expect(sales?.items.map((i) => i.name)).toEqual(["CRM"]);
  });
});

describe("the billing page", () => {
  // What each app costs to run; the same gate as Cloud costs. Its switches gate on kill-switch.
  it("is gated on billing", () => {
    expect(consolePath("platform.billing")).toBe("/platform/billing");
    expect(capabilityForPath(consolePath("platform.billing"))).toBe("billing");
  });
});

describe("the cloud costs page", () => {
  // The organisation's bill: the same capability as mark8ly's Billing, super-admin only today.
  it("is gated on billing", () => {
    expect(consolePath("platform.costs")).toBe("/platform/costs");
    expect(capabilityForPath(consolePath("platform.costs"))).toBe("billing");
  });

  it("is absent from a CRM editor's rail", () => {
    const names = (caps: string[]) =>
      visibleNav(platformNav, caps, true).flatMap((e) => (isNavGroup(e) ? e.items.map((i) => i.name) : [e.name]));
    expect(names(["read", "crm"])).not.toContain("Cloud costs");
    expect(names(["read", "platform", "billing"])).toContain("Cloud costs");
  });
});

describe("the agent keys page", () => {
  // Issuing a key that writes to the CRM as an agent is credential management:
  // super-admin only, never the social media team.
  it("is gated on rotate-credentials", () => {
    expect(capabilityForPath(consolePath("platform.agentKeys"))).toBe("rotate-credentials");
  });

  it("is absent from a CRM editor's rail and present for super-admin", () => {
    const names = (caps: string[]) =>
      visibleNav(platformNav, caps, true).flatMap((e) => (isNavGroup(e) ? e.items.map((i) => i.name) : [e.name]));
    expect(names(["read", "crm"])).not.toContain("Agent keys");
    expect(names(["read", "platform", "rotate-credentials"])).toContain("Agent keys");
  });
});

describe("visibleNav", () => {
  // Real route ids, so the capabilities under test are the ones the console
  // actually declares — `platform.dashboard` is `platform`, `platform.crm` is
  // `crm`, `platform.tickets` is `support`.
  const NAV: readonly NavEntry[] = [
    { name: "Dashboard", route: "platform.dashboard", icon: "layout-dashboard" },
    {
      name: "Growth",
      icon: "users",
      items: [
        { name: "CRM", route: "platform.crm", icon: "users" },
        { name: "Tickets", route: "platform.tickets", icon: "life-buoy" },
      ],
    },
  ];

  it("passes the rail through untouched when enforcement is off", () => {
    // The legacy provider carries no capability claims, so filtering on an
    // absent claim would empty the rail for every operator — the same
    // contract `visibleTo` gives the palette.
    expect(visibleNav(NAV, undefined, false)).toEqual([...NAV]);
  });

  // Fails CLOSED, deliberately: a bug that drops the claims list must not read
  // as full access.
  it("hides everything when enforcement is on and no claims arrived", () => {
    expect(visibleNav(NAV, undefined, true)).toEqual([]);
  });

  it("keeps only the surfaces whose capability the operator holds", () => {
    const visible = visibleNav(NAV, ["crm"], true);
    const names = visible.flatMap((e) => (isNavGroup(e) ? e.items.map((i) => i.name) : [e.name]));
    expect(names).toContain("CRM");
    expect(names).not.toContain("Tickets");
  });

  // A heading with nothing under it reads as a loading failure, not as an
  // absence — the argument `toolsInGroup`'s "leaves no group empty" makes.
  it("drops a group whose every item was filtered away", () => {
    const visible = visibleNav(NAV, ["platform"], true);
    expect(visible.some(isNavGroup)).toBe(false);
  });

  it("does not mutate the rail it was given", () => {
    const before = JSON.stringify(NAV);
    visibleNav(NAV, ["platform"], true);
    expect(JSON.stringify(NAV)).toBe(before);
  });

  // The real rail, not only a fixture: an operator holding every capability
  // must see exactly what they see today, or this filter is a regression
  // dressed as a security control.
  it("leaves the real platform rail whole for an operator holding everything", () => {
    const all = platformNav.flatMap((e) =>
      isNavGroup(e) ? e.items.map((i) => i.route) : [e.route],
    );
    // Array.from, not spread: this package targets ES5, where iterating a Set
    // needs downlevelIteration — the same trap tools.test.ts hit.
    const everyCapability = Array.from(new Set(all.map((route) => routeCapability(route))));

    expect(visibleNav(platformNav, everyCapability, true)).toEqual([...platformNav]);
  });
});
