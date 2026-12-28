import { expect, it } from "vitest";
import { newMonth, revenueSchema, totals } from "./vending-revenue";

it("nets losses before company tax, shares fixed costs and separates capex", () => {
  const month = newMonth("2026-12", "INR");
  const site = { ...month.sites[0], name: "Bhubaneswar", sales: 10000, stock: 4000, rent: 500, investment: 9000 };
  const result = totals({ ...month, tax: 20, warehouse: 500, overhead: 1000,
    sites: [site, { ...site, name: "Cuttack", sales: 3500, investment: 0 }] });
  expect(result).toMatchObject({ machines: 2, sales: 13500, expenses: 10500, tax: 600, net: 2400, cash: -6600 });
  expect(totals({ ...month, warehouse: 1000 }).tax).toBe(0);
});

it("rejects duplicate sites, invalid months and invalid money", () => {
  const draft = newMonth("2026-12", "INR");
  const site = { ...draft.sites[0], name: "Station" };
  const record = { ...draft, sites: [site] };
  expect(revenueSchema.safeParse(record).success).toBe(true);
  for (const patch of [{ month: "2026-13" }, { sites: [site, { ...site, name: " station " }] },
    { tax: 101 }, { currency: "USD" }, { warehouse: -1 }, { overhead: 0.001 }]) {
    expect(revenueSchema.safeParse({ ...record, ...patch }).success).toBe(false);
  }
});
