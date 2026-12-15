import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import type { CostSnapshot } from "@/lib/costs/assemble";
import { CostsView } from "./costs-view";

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
    expect(screen.getByRole("columnheader", { name: /Jun 2026.*no product tags/ })).toBeInTheDocument();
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
});
