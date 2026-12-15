import { existsSync } from "node:fs";
import { join } from "node:path";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

const pathname = vi.hoisted(() => ({ current: "/" }));
const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ usePathname: () => pathname.current, useRouter: () => ({ push }) }));

import {
  RAIL_IDS,
  productLabel,
  type RailId,
} from "@tesserix/console-core";
import { ConsoleSidebar, railFor, railPresentation } from "./sidebar";

afterEach(() => {
  pathname.current = "/";
  push.mockReset();
  window.localStorage.clear();
});

const COLLAPSED_GROUPS_KEY = "console.sidebar.collapsed-groups";

// The sidebar renders only for authenticated users, so nothing exercised it
// before production did. `NavIcon` resolves an icon key through a registry —
// a key with no entry yields `undefined`, which React reports as
// "Element type is invalid ... got: undefined".
describe("railFor", () => {
  it("defaults to the platform rail", () => {
    // The console's own home page is the platform dashboard. Showing a product
    // rail there was the original bug: the header said Platform, the nav said
    // a product.
    expect(railFor("/")).toBe("platform");
    expect(railFor("/admin/dashboard")).toBe("platform");
  });

  it("switches to the product rail inside that product's routes", () => {
    // CONSOLE paths, not apps/web's /admin/apps/mark8ly — the console serves
    // its own path shape (see consolePath in console-core).
    expect(railFor("/mark8ly")).toBe("mark8ly");
    expect(railFor("/mark8ly/tenants")).toBe("mark8ly");
    expect(railFor("/mark8ly/billing")).toBe("mark8ly");
    expect(railFor("/mark8ly/billing/catalog")).toBe("mark8ly");
    // A bare prefix must not match: /mark8lyx is not Mark8ly's rail.
    expect(railFor("/mark8lyx")).toBe("platform");
  });

  it("switches to Mark8ly's rail inside its routes", () => {
    // Read from `PRODUCT_IDS`, so this is not a second hardcoded product —
    // but asserted anyway, because "derived" is a claim about the code and
    // this is the observation.
    expect(railFor("/mark8ly")).toBe("mark8ly");
    expect(railFor("/mark8ly/tenants")).toBe("mark8ly");
    expect(railFor("/mark8ly/migration-fast-path")).toBe("mark8ly");
    expect(railFor("/mark8lyx")).toBe("platform");
  });
});

describe("railPresentation", () => {
  it("dresses a rail that has no entry in the presentation map", () => {
    // The claim being pinned: adding a product to console-core's registry
    // gives it a rail without editing `sidebar.tsx`'s presentation map. The
    // map is deliberately PARTIAL, and this is the branch that makes that
    // safe — a letter mark from the product's own label, filed under Product.
    //
    // A cast, because `RailId` is `ProductId | "platform"` and every id in it
    // today happens to be in the map. The cast stands in for the product that
    // is added tomorrow; nothing about the fallback depends on the id itself.
    expect(railPresentation("fe3dr" as RailId, "Fe3dr")).toEqual({
      mark: "F",
      section: "Product",
    });
  });

  it("still prefers a mapped rail's own artwork", () => {
    // Guards the guard: a fallback that fired for everything would satisfy
    // the test above while throwing away the logo.
    expect(railPresentation("platform", "Platform").logo).toBe("/tesserix-mark.png");
    expect(railPresentation("platform", "Platform").section).toBe("Operate");
  });
});

describe("ConsoleSidebar", () => {
  it("renders the grouped platform rail by default", () => {
    render(<ConsoleSidebar />);

    expect(screen.getByText("Platform")).toBeInTheDocument();
    expect(screen.getByText("Home")).toBeInTheDocument();
    expect(screen.getByText("Admin")).toBeInTheDocument();
    expect(screen.getByText("Dashboard")).toBeInTheDocument();
    expect(screen.getByText("Audit log")).toBeInTheDocument();
  });

  it("does not link unbuilt surfaces anywhere — including to the old admin", () => {
    // apps/web is being retired. Linking there would make the console a shell
    // around the app it replaces, and linking in-app would 404. Pending
    // entries are therefore not anchors at all.
    // The platform rail has no pending entry left, so the pending one is
    // mark8ly's migration queue.
    pathname.current = "/mark8ly";
    render(<ConsoleSidebar />);
    expect(screen.getByText("Migration fast-path review").closest("a")).toBeNull();
    expect(document.querySelectorAll('a[href*="localhost:3002"]')).toHaveLength(0);
    expect(document.querySelectorAll('a[href^="http"]')).toHaveLength(0);
  });

  it("links Dashboard to the console root — the surface actually lives there", () => {
    // platform.dashboard is built: the console root ("/") is the estate map.
    // Un-pending it without linking it would still leave no way back to the console home.
    render(<ConsoleSidebar />);

    expect(screen.getByText("Dashboard").closest("a")).toHaveAttribute("href", "/");
  });

  it("lands on Mark8ly's overview when the switcher picks Mark8ly", async () => {
    const user = userEvent.setup();
    render(<ConsoleSidebar />);

    await user.click(screen.getByRole("button", { name: /platform/i }));
    await user.click(screen.getByRole("menuitem", { name: /mark8ly/i }));

    expect(push).toHaveBeenCalledWith("/mark8ly");
    // The rail follows at once, before the route change lands.
    expect(screen.getByText("Tenants")).toBeInTheDocument();
    expect(screen.queryByText("Home")).toBeNull();
  });

  it("lands on the dashboard when the switcher goes back to Platform", async () => {
    pathname.current = "/mark8ly/tenants";
    const user = userEvent.setup();
    render(<ConsoleSidebar />);

    await user.click(screen.getByRole("button", { name: /mark8ly/i }));
    await user.click(screen.getByRole("menuitem", { name: /platform/i }));

    expect(push).toHaveBeenCalledWith("/");
  });

  it("stays put when the switcher picks the rail you are already in", async () => {
    pathname.current = "/mark8ly/tenants";
    const user = userEvent.setup();
    render(<ConsoleSidebar />);

    await user.click(screen.getByRole("button", { name: /mark8ly/i }));
    await user.click(screen.getByRole("menuitem", { name: /mark8ly/i }));

    expect(push).not.toHaveBeenCalled();
  });

  it("only switches the nav when the operator can reach nothing on that rail", async () => {
    const user = userEvent.setup();
    render(<ConsoleSidebar capabilities={[]} enforceCapabilities />);

    await user.click(screen.getByRole("button", { name: /platform/i }));
    await user.click(screen.getByRole("menuitem", { name: /mark8ly/i }));

    expect(push).not.toHaveBeenCalled();
  });

  it("collapses a group from a real button, and says so", async () => {
    // A button, not a div with a click handler: the console has already had
    // orphan-`role` ARIA violations flagged, and the fix for those was to use
    // the element whose semantics are already right.
    const user = userEvent.setup();
    render(<ConsoleSidebar />);

    const growth = screen.getByRole("button", { name: "Sales" });
    expect(growth).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("CRM", { selector: "a *, a" })).toBeVisible();

    await user.click(growth);

    expect(growth).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("CRM", { selector: "a *, a" })).not.toBeVisible();
  });

  it("keeps pending entries visible-but-disabled inside an open group", () => {
    // Collapsing is not a way to hide unbuilt surfaces — that is a different
    // decision, and this is not it. An expanded group still shows every SOON
    // entry, still as a non-navigable span.
    pathname.current = "/mark8ly";
    render(<ConsoleSidebar />);

    const queue = screen.getByText("Migration fast-path review");
    expect(queue).toBeVisible();
    expect(queue.closest("a")).toBeNull();
    expect(queue.closest("[aria-disabled='true']")).not.toBeNull();
  });

  it("remembers a collapsed group across a remount", async () => {
    const user = userEvent.setup();
    const first = render(<ConsoleSidebar />);
    await user.click(screen.getByRole("button", { name: "Sales" }));
    first.unmount();

    render(<ConsoleSidebar />);

    expect(screen.getByRole("button", { name: "Sales" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByText("CRM", { selector: "a *, a" })).not.toBeVisible();
  });

  it("opens the group holding the current route, whatever was stored", () => {
    // A rail that hides where you are is worse than a long rail: it removes
    // the one landmark saying which part of the console this is.
    window.localStorage.setItem(
      COLLAPSED_GROUPS_KEY,
      JSON.stringify(["Home", "Admin", "Sales"]),
    );
    pathname.current = "/platform/audit-log";

    render(<ConsoleSidebar />);

    expect(screen.getByRole("button", { name: "Admin" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByText("Audit log")).toBeVisible();
    // Guards the guard: the other groups honour the stored preference, so the
    // assertion above is about the active group and not about ignoring storage.
    expect(screen.getByRole("button", { name: "Sales" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("survives unreadable stored state rather than losing the rail", () => {
    window.localStorage.setItem(COLLAPSED_GROUPS_KEY, "{not json");
    render(<ConsoleSidebar />);

    expect(screen.getByRole("button", { name: "Sales" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("offers every rail the registry declares, in registry order", async () => {
    // The switcher is built from `RAIL_IDS`, not from a list in sidebar.tsx.
    // This is the "a product added to the registry appears as a rail" claim
    // measured at the surface an operator uses: a new product shows up here
    // with no edit to this component. Order asserted too — `RAIL_IDS` puts
    // platform first deliberately (see products.ts).
    const user = userEvent.setup();
    render(<ConsoleSidebar />);
    await user.click(screen.getByRole("button", { name: /platform/i }));

    const items = within(
      screen.getByRole("menu", { name: "Switch context" }),
    ).getAllByRole("menuitem");
    expect(items).toHaveLength(RAIL_IDS.length);
    // Accessible name rather than textContent: a rail with no logo renders its
    // letter mark as text, and that span is `aria-hidden` precisely so it is
    // not read as part of the name.
    RAIL_IDS.forEach((id, index) => {
      expect(items[index]).toHaveAccessibleName(
        id === "platform" ? "Platform" : productLabel(id),
      );
    });
  });

  it("renders Mark8ly's rail with its built pages linked and the queue pending", () => {
    // The rail exists at all only because `PRODUCTS` lists mark8ly — nothing
    // in this component names it. Three entries are real doors; the fourth is
    // `mark8ly.migrationFastPath`, which is still `pending` (#406's follow-up)
    // and must stay a SOON badge rather than a link now that it has siblings.
    pathname.current = "/mark8ly";
    render(<ConsoleSidebar />);

    expect(screen.getByText("Mark8ly")).toBeInTheDocument();
    // Flat rail, so it carries the section label rather than group headings.
    expect(screen.getByText("Product")).toBeInTheDocument();

    for (const [name, href] of [
      ["Overview", "/mark8ly"],
      ["Tenants", "/mark8ly/tenants"],
      ["Users", "/mark8ly/users"],
    ] as const) {
      const link = screen.getByText(name).closest("a");
      expect(link, `${name} should be a link`).not.toBeNull();
      expect(link).toHaveAttribute("href", href);
    }

    const queue = screen.getByText("Migration fast-path review");
    expect(queue.closest("a")).toBeNull();
    expect(queue.closest("[aria-disabled='true']")).not.toBeNull();
  });

  it("lights only Overview on Mark8ly's root", () => {
    // `mark8ly.overview` is `exact`, so `/mark8ly` must not also light the
    // entity entries — and on a nested page the root must go dark. Both
    // directions, because either one alone passes for a rail that lights
    // nothing.
    pathname.current = "/mark8ly";
    const first = render(<ConsoleSidebar />);
    expect(screen.getByRole("link", { name: "Overview" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("link", { name: "Tenants" })).not.toHaveAttribute(
      "aria-current",
    );
    first.unmount();

    pathname.current = "/mark8ly/tenants";
    render(<ConsoleSidebar />);
    expect(screen.getByRole("link", { name: "Tenants" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("link", { name: "Overview" })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it.each(["/mark8ly/signups", "/mark8ly/signups/sessions"])(
    "lights Overview alone on %s, since Signups is a tab of Overview",
    (path) => {
      pathname.current = path;
      render(<ConsoleSidebar />);

      expect(screen.getByRole("link", { name: "Overview" })).toHaveAttribute(
        "aria-current",
        "page",
      );
      const lit = screen
        .getAllByRole("link")
        .filter((a) => a.getAttribute("aria-current") === "page");
      expect(lit).toHaveLength(1);
    },
  );

  it("draws Mark8ly's logo, and the asset it points at exists", () => {
    // A missing `logo` file fails silently — a broken <img>, not an error —
    // so the path is checked against `public/` too.
    pathname.current = "/mark8ly";
    render(<ConsoleSidebar />);

    const switcher = screen.getByRole("button", { name: /mark8ly/i });
    const img = switcher.querySelector("img");
    expect(img?.getAttribute("src")).toContain("mark8ly-mark.png");
    expect(existsSync(join(__dirname, "../../public/mark8ly-mark.png"))).toBe(true);
  });

  it("switches to Mark8ly's rail inside Mark8ly routes", () => {
    pathname.current = "/mark8ly/tenants";
    render(<ConsoleSidebar />);

    expect(screen.getByText("Mark8ly")).toBeInTheDocument();
    expect(screen.getByText("Tenants")).toBeInTheDocument();
    expect(screen.getByText("Product")).toBeInTheDocument();
    expect(screen.queryByText("Admin")).toBeNull();
  });
});
