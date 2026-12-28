import { z } from "zod";
import { project, regions } from "./vending-profit";
import type { Currency } from "./vending-revenue";

const amount = z.number().min(0).max(999999999);
const percent = z.number().min(0).max(100);
const inputs = z.strictObject({
  traffic: z.int().min(0).max(1000000), conversion: percent, price: z.number().min(0.01).max(1000000),
  days: z.int().min(1).max(31), stock: amount, commission: percent, processing: percent, waste: percent,
  rent: amount, utilities: amount, service: amount, overhead: amount, visits: z.int().min(0).max(1000),
  fuel: amount, hours: z.number().min(0).max(24), hourly: amount, hire: amount, management: percent,
  mode: z.enum(["self", "hired", "managed"]), tax: percent, capital: amount, known: z.boolean(),
  revenue: amount, other: amount, goal: z.int().min(1).max(120), wholesale: z.boolean(),
  carton: amount, units: z.int().min(1).max(100000), freight: amount, area: amount, rate: amount,
  warehouseBills: amount, staff: amount, upi: percent, upiFee: percent,
  extras: z.array(z.strictObject({
    label: z.string().max(120), amount, perSite: z.boolean(), daily: z.boolean().optional(),
  })).max(100),
});

export const planSchema = z.strictObject({
  currency: z.enum(["INR", "AUD"]), month: z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/),
  region: z.string().max(60), revision: z.int().nonnegative(), machines: z.int().min(1).max(1000),
  months: z.int().refine(n => [1, 3, 6, 12].includes(n)), includePurchase: z.boolean(), plan: inputs,
}).refine(p => p.currency === "INR" ? regions.includes(p.region) : p.region === "Australia",
  "Select a region matching your currency.");

export type SavedPlan = z.infer<typeof planSchema>;

function indexOfMonth(month: string) {
  return Number(month.slice(0, 4)) * 12 + Number(month.slice(5)) - 1;
}

export function coveredMonths(saved: SavedPlan) {
  return Array.from({ length: saved.months }, (_, i) => {
    const index = indexOfMonth(saved.month) + i;
    return Math.floor(index / 12) + "-" + String(index % 12 + 1).padStart(2, "0");
  });
}

export function forecastFor(plans: SavedPlan[], currency: Currency, month: string) {
  let source: SavedPlan | undefined;
  for (const candidate of plans) {
    const offset = indexOfMonth(month) - indexOfMonth(candidate.month);
    if (candidate.currency === currency && offset >= 0 && offset < candidate.months &&
      (!source || candidate.month > source.month)) source = candidate;
  }
  if (!source) return;
  const result = project(source.plan, source.machines, 1);
  const purchase = source.includePurchase && month === source.month;
  return { ...result, source, cash: purchase ? result.cash : result.net };
}
