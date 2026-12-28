import { expect, it } from "vitest";
import { example, project } from "./vending-profit";

const base = { ...example, traffic: 100, conversion: 10, price: 5, days: 20, stock: 2,
  commission: 10, processing: 0, waste: 0, rent: 30, utilities: 20, service: 0,
  overhead: 100, visits: 4, fuel: 10, hours: 1, hourly: 20, tax: 25, capital: 990 };

it("scales sites but counts overhead once and separates unpaid labour from P/L", () => {
  const p = project(base, 3, 6);
  expect(p.sales).toBe(18000);
  expect(p.beforeTax).toBe((410 * 3 - 100) * 6);
  expect(p.tax).toBe(1695);
  expect(p.net).toBe(5085);
  expect(p.ownerTime).toBe(1440);
  expect(p.cash).toBe(2115);
  expect(p.breakEven).toBe(148 * 6);
});

it("replaces self-delivery costs with the selected contract and taxes only profits", () => {
  expect(project({ ...base, mode: "hired", hire: 25 }, 1, 1).beforeTax).toBe(250);
  expect(project({ ...base, mode: "managed", management: 20 }, 1, 1).beforeTax).toBe(150);
  const loss = project({ ...base, traffic: 0 }, 1, 1);
  expect(loss.tax).toBe(0);
  expect(loss.net).toBe(-190);
  expect(loss.payback).toBeNull();
  expect(loss.margin).toBeNull();
  expect(project({ ...base, stock: 6 }, 1, 1).breakEven).toBeNull();
});

it("supports known sales, other income and both per-site and shared expenses", () => {
  const p = project({ ...base, known: true, revenue: 500, other: 80,
    extras: [{ label: "Parking", amount: 5, perSite: true }, { label: "Office", amount: 15, perSite: false }] }, 3, 12);
  expect(p.sales).toBe(18000);
  expect(p.income).toBe(18960);
  expect(p.beforeTax).toBe((750 - 270 - 100 + 80 - 30) * 12);
  expect(p.breakEven).toBe(128 * 12);
});

it("deducts each machine once on day one, with the same daily profit and tax", () => {
  const p = project(base, 1, 12);
  expect(p.daily.income).toBe(50);
  expect(p.daily.expenses).toBe(34.5);
  expect(p.daily.net).toBe(11.625);
  expect(p.daily.tax).toBe(3.875);
  expect(p.daily.firstDayCash).toBe(-978.375);
  expect(p.paybackDays).toBe(86);
  expect(p.daily.net * 240 - 990).toBe(p.cash);
  expect(project({ ...base, capital: 0 }, 1, 1).paybackDays).toBe(0);
});

it("accounts for tax and shared expenses in a faster payback goal", () => {
  expect(project({ ...base, goal: 3 }, 1, 1).targetPerDay).toBe(13);
  expect(project({ ...base, goal: 3 }, 1, 12).targetPerDay).toBe(13);
  expect(project({ ...base, tax: 100 }, 1, 1).targetPerDay).toBeNull();
  expect(project({ ...base, stock: 10 }, 1, 1).targetPerDay).toBeNull();
});

it("allocates daily expenses over trading days and monthly bills only once", () => {
  const p = project({ ...base, extras: [
    { label: "Parking", daily: true, amount: 2, perSite: true },
    { label: "Storage", amount: 20, perSite: false },
  ] }, 3, 6);
  expect(p.daily.expenses).toBe(project(base, 3, 6).daily.expenses + 7);
});
