import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

/**
 * WHICH ROW CONTROLS THE DIRECTORY RENDERS (tesserix-home#331, T5).
 *
 * `page.test.tsx` already covers this component's columns, its filters and its
 * incompleteness banner. What nothing covered until now is the question this
 * file exists for: whether a control is MOUNTED at all. The pricing override
 * control was built, tested and deliberately left unrendered for two issues —
 * a state no test could tell from having forgotten to render it, which is
 * exactly the failure mode a mounting test catches.
 */

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
  usePathname: () => "/mark8ly/tenants",
  useSearchParams: () => new URLSearchParams(),
}));

// Both row controls call server actions. Mocked for the reason each control's
// own test file mocks them: the module is `"use server"` over `server-only`
// seams, and nothing here drives a submission.
vi.mock("./actions", () => ({
  setTenantLifecycleAction: vi.fn(),
  grantTenantPricingOverrideAction: vi.fn(),
  revokeTenantPricingOverrideAction: vi.fn(),
  previewStorePurgeAction: vi.fn(),
  purgeStoreAction: vi.fn(),
}));

import type { EstateTenant } from "@/lib/tenants";
import { previewStorePurgeAction, purgeStoreAction } from "./actions";
import { TenantDirectory, type TenantDirectoryProps } from "./tenant-directory";

const MARK8LY: EstateTenant = {
  id: "mark8ly:42",
  source: "mark8ly",
  name: "Acme Stores",
  status: "active",
};

/** A tenant belonging to a product this console does not mint coupons for. */
const OTHER: EstateTenant = {
  id: "kora:c-9",
  source: "kora",
  name: "Northwind Clinic",
  status: "active",
};

/** Enough of mark8ly's §8.8 vocabulary for the lifecycle control to render its
 *  verb rather than the "this product published no codes" gap. */
const REASON_CODES = {
  mark8ly: { suspend: [{ code: "nonpayment", label: "Non-payment" }] },
};

function renderDirectory(tenants: readonly EstateTenant[], extra: Partial<TenantDirectoryProps> = {}) {
  const props: TenantDirectoryProps = {
    descriptors: [],
    values: {},
    tenants,
    failures: [],
    reasonCodes: REASON_CODES,
    state: { kind: "ready" },
    emptyMessage: "No tenants.",
    scopeNote: "Every product's tenants.",
    ...extra,
  };
  return render(<TenantDirectory {...props} />);
}

describe("the controls on a tenant's row", () => {
  it("renders the pricing override control beside the lifecycle one", () => {
    renderDirectory([MARK8LY]);

    // By the tenant-specific accessible name each control gives its button:
    // every row renders the same visible text, so the name is the only handle
    // that addresses one tenant's control rather than any row's.
    expect(
      screen.getByRole("button", { name: "Pricing override for Acme Stores" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Retire pricing override for Acme Stores" }),
    ).toBeInTheDocument();
    // The lifecycle control is still there, under its own verb — an `active`
    // tenant offers "Suspend". A mounting test that only asserted the new
    // control would pass just as happily with the old one deleted.
    expect(screen.getByRole("button", { name: "Suspend Acme Stores" })).toBeInTheDocument();
  });

  it("renders one pricing override control per row, not one per table", () => {
    renderDirectory([MARK8LY, { ...MARK8LY, id: "mark8ly:43", name: "Beta Goods" }]);

    expect(
      screen.getByRole("button", { name: "Pricing override for Beta Goods" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Pricing override for/ })).toHaveLength(2);
  });

  it("still renders the control, disabled, for a product this console does not mint for", () => {
    renderDirectory([OTHER]);

    // Disabled with the reason beside it rather than hidden: a control that
    // vanishes for some rows reads as a rendering fault. The control decides
    // this itself — what is asserted here is that the row reaches it.
    expect(screen.getByRole("button", { name: "Pricing override" })).toBeDisabled();
    expect(screen.getByText(/Pricing overrides are minted only for/)).toBeInTheDocument();
  });
});

describe("the store deletion control", () => {
  const SUSPENDED_ROW: EstateTenant = { ...MARK8LY, status: "suspended" };

  it("is mounted on a suspended row when the session may hard-delete", () => {
    renderDirectory([SUSPENDED_ROW], { canHardDelete: true });
    expect(screen.getByRole("button", { name: "Delete store Acme Stores" })).toBeInTheDocument();
  });

  it("is not mounted on an active row", () => {
    renderDirectory([MARK8LY], { canHardDelete: true });
    expect(screen.queryByRole("button", { name: /Delete store/ })).toBeNull();
  });

  it("is not mounted for a session without hard-delete, which is the default", () => {
    renderDirectory([SUSPENDED_ROW]);
    expect(screen.queryByRole("button", { name: /Delete store/ })).toBeNull();
  });
});

describe("the outcome of deleting a store", () => {
  // The purged row unmounts on refresh, so its outcome is the page's to keep.
  it("stays on screen after the deleted tenant's row is gone", async () => {
    const suspended: EstateTenant = { ...MARK8LY, status: "suspended" };
    vi.mocked(previewStorePurgeAction).mockResolvedValue({
      ok: true,
      preview: {
        tenantId: "42",
        tenantName: "Acme Stores",
        status: "suspended",
        storeSlugs: ["acme"],
        tables: [{ table: "orders", rows: 3 }],
        totalRows: 3,
      },
    });
    vi.mocked(purgeStoreAction).mockResolvedValue({ ok: true, totalRows: 3 });
    const user = userEvent.setup();
    const view = renderDirectory([suspended, OTHER], { canHardDelete: true });

    await user.click(screen.getByRole("button", { name: "Delete store Acme Stores" }));
    await user.click(await screen.findByRole("button", { name: "Continue" }));
    await user.click(screen.getByLabelText("Reason"));
    await user.click(await screen.findByRole("option", { name: /abandoned/i }));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.type(screen.getByLabelText(/to confirm/), "Acme Stores");
    await user.click(screen.getByRole("button", { name: "Delete store permanently" }));
    expect(await screen.findByRole("status")).toHaveTextContent("Deleted Acme Stores: 3 rows.");

    // The refresh: the same directory, without the deleted tenant.
    view.rerender(
      <TenantDirectory
        descriptors={[]}
        values={{}}
        tenants={[OTHER]}
        failures={[]}
        reasonCodes={REASON_CODES}
        canHardDelete
        state={{ kind: "ready" }}
        emptyMessage="No tenants."
        scopeNote="Every product's tenants."
      />,
    );
    expect(screen.queryByText("Acme Stores", { selector: "span" })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Deleted Acme Stores: 3 rows.");
  });
});

describe("the Country column", () => {
  it("names each country in English, joined by commas, and dashes when there are none", () => {
    renderDirectory([
      { ...MARK8LY, countries: ["AU", "IN"] },
      { ...OTHER, countries: [] },
      { ...OTHER, id: "kora:c-10", name: "Old Row" },
    ]);
    expect(screen.getByRole("columnheader", { name: "Country" })).toBeInTheDocument();
    expect(screen.getByText("Australia, India")).toBeInTheDocument();
    // [] and absent both render the em-dash; two rows, so two dashes here
    // alongside the other absent cells.
    const cells = screen.getAllByRole("row").slice(1).map((r) => r.querySelectorAll("td")[3]?.textContent);
    expect(cells).toEqual(["Australia, India", "—", "—"]);
  });
});
