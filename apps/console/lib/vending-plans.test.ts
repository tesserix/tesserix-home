import { expect, it } from "vitest";
import { indiaExample } from "./vending-profit";
import { forecastFor, planSchema } from "./vending-plans";

const saved = { currency: "INR" as const, month: "2026-12", revision: 1, region: "Odisha",
  machines: 3, months: 3, includePurchase: true, plan: { ...indiaExample, known: true, revenue: 50000 } };

it("applies the newest covering plan once and charges purchases only at the start", () => {
  const newer = { ...saved, month: "2027-01", months: 1, machines: 1 };
  const first = forecastFor([saved], "INR", saved.month)!;
  expect(first.sales).toBe(150000);
  expect(first.cash).toBe(first.net - 450000);
  expect(forecastFor([saved, newer], "INR", newer.month)?.sales).toBe(50000);
  const last = forecastFor([newer, saved], "INR", "2027-02")!;
  expect(last.cash).toBe(last.net);
  expect(forecastFor([saved], "INR", "2027-03")).toBeUndefined();
  expect(forecastFor([saved], "AUD", saved.month)).toBeUndefined();
});

it("rejects invalid plans before projection", () => {
  for (const patch of [{ currency: "AUD" }, { months: 5 }, { month: "2026-13" }, { machines: 0 },
    { plan: { ...indiaExample, units: 0 } }, { plan: { ...indiaExample, price: 0 } }]) {
    expect(planSchema.safeParse({ ...saved, ...patch }).success).toBe(false);
  }
});
