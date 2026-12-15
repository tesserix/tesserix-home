import { describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import type { CostSnapshot } from "@/lib/costs/assemble";
import { CostsView } from "./costs-view";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/platform/costs",
  useSearchParams: () => new URLSearchParams(),
}));

const SNAPSHOT: CostSnapshot = {
  generatedAt: "2026-12-15T10:00:00.000Z",
  months: ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"],
  currentMonth: "2026-12",
  untaggedMonths: ["2026-06"],
  rows: [
    { accountId: "838547582458", accountName: "production", product: "mark8ly", months: { "2026-11": 120.456 }, monthToDate: 60.1 },
    { accountId: "838547582458", accountName: "production", product: null, months: { "2026-11": 40 }, monthToDate: 20 },
    { accountId: "737498657979", accountName: "development", product: "mark8ly", months: { "2026-11": 9.5 }, monthToDate: 4 },
  ],
  totals: { "2026-11": 169.956, "2026-12": 84.1 },
  monthToDate: 84.1,
  lastMonth: 169.956,
  forecast: 171.2,
  credits: { "2026-11": 25 },
};

describe("CostsView", () => {
  it("shows month to date, the org-wide forecast and last month", () => {
    render(<CostsView result={{ state: "ok", snapshot: SNAPSHOT, fetchedAt: SNAPSHOT.generatedAt, stale: false }} />);
    // Title → header → card.
    const tile = (label: string) => screen.getByText(label).parentElement!.parentElement!;
    expect(tile("Month to date")).toHaveTextContent("$84.10");
    expect(tile("Forecast, all accounts")).toHaveTextContent("$171.20");
    expect(tile("Last month")).toHaveTextContent("$169.96");
  });

  it("lists each product per account, and the untagged share per account", () => {
    render(<CostsView result={{ state: "ok", snapshot: SNAPSHOT, fetchedAt: SNAPSHOT.generatedAt, stale: false }} />);
    const table = screen.getByRole("table", { name: "Cost per product and account" });
    expect(within(table).getByText("mark8ly · production")).toBeInTheDocument();
    expect(within(table).getByText("mark8ly · development")).toBeInTheDocument();
    expect(within(table).getByText("Shared / untagged · production")).toBeInTheDocument();
    expect(within(table).getByText("$120.46")).toBeInTheDocument();
    expect(within(table).getByText("Total")).toBeInTheDocument();
  });

  it("marks months without product tags, and shows credits on their own line", () => {
    render(<CostsView result={{ state: "ok", snapshot: SNAPSHOT, fetchedAt: SNAPSHOT.generatedAt, stale: false }} />);
    expect(screen.getByRole("columnheader", { name: /Dec 2026.*to date/ })).toBeInTheDocument();
    expect(screen.getByText("Credits applied")).toBeInTheDocument();
    expect(screen.getByText("−$25.00")).toBeInTheDocument();
  });

  it("explains when no product tags have reached the bill yet", () => {
    const untagged = {
      ...SNAPSHOT,
      untaggedMonths: [...SNAPSHOT.months, SNAPSHOT.currentMonth],
      rows: SNAPSHOT.rows.map((r) => ({ ...r, product: null })),
    };
    render(<CostsView result={{ state: "ok", snapshot: untagged, fetchedAt: SNAPSHOT.generatedAt, stale: false }} />);
    expect(screen.getByText(/No product tags in the bill yet/)).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /Dec 2026.*to date.*no product tags/ })).toBeInTheDocument();
  });

  it("leaves out months before any cost, empty rows, and the pager", () => {
    const fresh: CostSnapshot = {
      ...SNAPSHOT,
      // A new organisation: nothing before December.
      untaggedMonths: [...SNAPSHOT.months, SNAPSHOT.currentMonth],
      rows: [
        { accountId: "838547582458", accountName: "prod", product: null, months: {}, monthToDate: 15.42 },
        { accountId: "111111111111", accountName: "Array of Sunshine", product: null, months: {}, monthToDate: 0.001 },
        { accountId: "222222222222", accountName: "Identity", product: null, months: {}, monthToDate: 0 },
      ],
      totals: { "2026-12": 15.421 },
      monthToDate: 15.421,
      lastMonth: 0,
      credits: { "2026-12": 15.421 },
    };
    render(<CostsView result={{ state: "ok", snapshot: fresh, fetchedAt: SNAPSHOT.generatedAt, stale: false }} />);
    expect(screen.queryByRole("columnheader", { name: /Nov 2026/ })).not.toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /Dec 2026/ })).toBeInTheDocument();
    expect(screen.queryByText(/Array of Sunshine/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Identity/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Page 1 of 1/)).not.toBeInTheDocument();
  });

  it("marks a month 'no product tags' only when it had cost", () => {
    render(<CostsView result={{ state: "ok", snapshot: SNAPSHOT, fetchedAt: SNAPSHOT.generatedAt, stale: false }} />);
    // June is in untaggedMonths but cost nothing: no marker (and, before November's first cost, no column).
    expect(screen.queryByRole("columnheader", { name: /Jun 2026/ })).not.toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /^Nov 2026$/ })).toBeInTheDocument();
  });

  it("shows month to date after credits", () => {
    const covered = { ...SNAPSHOT, credits: { "2026-12": 84.1 } };
    render(<CostsView result={{ state: "ok", snapshot: covered, fetchedAt: SNAPSHOT.generatedAt, stale: false }} />);
    expect(screen.getByText("Month to date").parentElement!.parentElement!).toHaveTextContent("$0.00 after credits");
  });

  it("says when it is showing an older read", () => {
    render(<CostsView result={{ state: "ok", snapshot: SNAPSHOT, fetchedAt: "2026-12-14T08:00:00.000Z", stale: true }} />);
    expect(screen.getByRole("status")).toHaveTextContent("Couldn't refresh from AWS");
    expect(screen.getByRole("status")).toHaveTextContent("2026-12-14 08:00 UTC");
  });

  it("explains the not-configured and unavailable states", () => {
    const { unmount } = render(<CostsView result={{ state: "not-configured" }} />);
    expect(screen.getByText("Cloud costs aren't connected yet")).toBeInTheDocument();
    unmount();
    render(<CostsView result={{ state: "unavailable" }} />);
    expect(screen.getByText(/Couldn't read costs from AWS/)).toBeInTheDocument();
  });

  describe("filters", () => {
    const ok = { state: "ok" as const, snapshot: SNAPSHOT, fetchedAt: SNAPSHOT.generatedAt, stale: false };

    it("offers account and product filters built from the bill", () => {
      render(<CostsView result={ok} />);
      expect(screen.getByLabelText("Account")).toBeInTheDocument();
      expect(screen.getByLabelText("Product")).toBeInTheDocument();
    });

    it("narrows the table to the filtered product and totals only those rows, as a chip", () => {
      render(<CostsView result={ok} filters={{ product: "mark8ly" }} />);
      const table = screen.getByRole("table", { name: "Cost per product and account" });
      expect(within(table).getByText("mark8ly · production")).toBeInTheDocument();
      expect(within(table).getByText("mark8ly · development")).toBeInTheDocument();
      expect(within(table).queryByText("Shared / untagged · production")).not.toBeInTheDocument();
      // 120.456 + 9.5 in November
      expect(within(table).getByText("$129.96")).toBeInTheDocument();
      expect(screen.getByText("Month to date").parentElement!.parentElement!).toHaveTextContent("$64.10");
      expect(screen.getByText("Product: mark8ly")).toBeInTheDocument();
      // Credits apply to the whole organisation, so they only show unfiltered.
      expect(within(table).queryByText("Credits applied")).not.toBeInTheDocument();
    });

    it("filters by account, and treats 'shared' as the untagged rows", () => {
      render(<CostsView result={ok} filters={{ account: "838547582458", product: "shared" }} />);
      const table = screen.getByRole("table", { name: "Cost per product and account" });
      expect(within(table).getByText("Shared / untagged · production")).toBeInTheDocument();
      expect(within(table).queryByText("mark8ly · production")).not.toBeInTheDocument();
      expect(screen.getByText("Account: production")).toBeInTheDocument();
      expect(screen.getByText("Product: Shared / untagged")).toBeInTheDocument();
    });

    it("says so when the filters match nothing", () => {
      render(<CostsView result={ok} filters={{ product: "roamie" }} />);
      expect(screen.getByText("No costs match these filters.")).toBeInTheDocument();
    });
  });
});
