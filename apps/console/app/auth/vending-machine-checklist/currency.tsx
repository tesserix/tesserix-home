"use client";

import { Button } from "@tesserix/web";
import type { Currency } from "@/lib/vending-revenue";

export function formatters(currency: Currency) {
  const locale = currency === "INR" ? "en-IN" : "en-AU";
  const whole = new Intl.NumberFormat(locale, { style: "currency", currency, maximumFractionDigits: 0 });
  const cents = new Intl.NumberFormat(locale, { style: "currency", currency });
  return { locale, symbol: currency === "INR" ? "₹" : "$", cents,
    money: (n: number) => whole.format(Math.abs(n) < 0.5 ? 0 : n) };
}

export function CurrencyPicker({ value, onChange }: { value: Currency; onChange: (value: Currency) => void }) {
  return <div role="group" aria-label="Currency" className="inline-flex gap-1 rounded-xl bg-muted p-1">
    {(["INR", "AUD"] as const).map(c => <Button key={c} type="button" aria-label={c}
      aria-pressed={value === c} variant={value === c ? "default" : "ghost"}
      onClick={() => onChange(c)}>{c === "INR" ? "₹ India" : "$ Australia"} · {c}</Button>)}
  </div>;
}
