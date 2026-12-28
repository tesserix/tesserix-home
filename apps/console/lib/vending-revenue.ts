import { z } from "zod";
import { regions } from "./vending-profit";

const amount = z.number().min(0).max(999999999).multipleOf(0.01);
const siteSchema = z.strictObject({
  name: z.string().trim().min(1, "Enter a name for each site.").max(80),
  region: z.string().max(60),
  machines: z.int().min(1).max(1000),
  sales: amount, stock: amount, delivery: amount, rent: amount, fees: amount,
  other: amount, investment: amount,
});
export const revenueSchema = z.strictObject({
  currency: z.enum(["INR", "AUD"]),
  month: z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/),
  revision: z.int().nonnegative(),
  tax: z.number().min(0).max(100), warehouse: amount, overhead: amount,
  sites: z.array(siteSchema).min(1).max(100),
}).refine(m => m.sites.every(s => m.currency === "INR" ? regions.includes(s.region) : s.region === "Australia"),
  "Select a valid region for each site.")
  .refine(m => new Set(m.sites.map(s => s.region + "/" + s.name.toLowerCase())).size === m.sites.length,
    "Use a unique name for each site in the same region.");

export type Month = z.infer<typeof revenueSchema>;
export type Currency = Month["currency"];
export const newSite = (currency: Currency) => ({
  name: "", region: currency === "INR" ? "Odisha" : "Australia", machines: 1,
  sales: 0, stock: 0, delivery: 0, rent: 0, fees: 0, other: 0, investment: 0,
});
export function newMonth(month: string, currency: Currency): Month {
  return { month, currency, revision: 0, sites: [newSite(currency)], warehouse: 0, overhead: 0, tax: 0 };
}

export function totals(m: Month) {
  const sites = m.sites.map(s => ({ ...s, profit: s.sales - s.stock - s.delivery - s.rent - s.fees - s.other }));
  const sum = (key: Exclude<keyof typeof sites[number], "region" | "name">) =>
    sites.reduce((total, s) => total + s[key], 0);
  const sales = sum("sales");
  const costs = [
    ["Wholesale stock", sum("stock")], ["Delivery & management", sum("delivery")], ["Site costs", sum("rent")],
    ["Payment fees", sum("fees")], ["Other site costs", sum("other")], ["Warehouse", m.warehouse], ["Overhead", m.overhead],
  ] as const;
  const expenses = costs.reduce((total, [, cost]) => total + cost, 0);
  const beforeTax = sales - expenses;
  const tax = Math.round(Math.max(0, beforeTax) * m.tax) / 100;
  const net = beforeTax - tax;
  const machines = sum("machines");
  return { sites, costs, sales, machines, expenses, beforeTax, tax, net, cash: net - sum("investment"),
    investment: sum("investment"), margin: sales ? 100 * net / sales : null };
}
