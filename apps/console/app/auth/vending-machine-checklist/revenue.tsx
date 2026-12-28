"use client";

import { useState } from "react";
import Link from "next/link";
import { Building2, Plus, Save, Store } from "lucide-react";
import { Button, Input } from "@tesserix/web";
import { newMonth, newSite, totals, type Currency, type Month } from "@/lib/vending-revenue";
import { regions } from "@/lib/vending-profit";
import { Choice } from "./controls";
import { CurrencyPicker, formatters } from "./currency";
import { saveRevenueAction } from "./actions";

const panel = "min-w-0 space-y-4 rounded-2xl border bg-card p-5 shadow-sm";
const siteFields = [
  ["sales", "Sales"], ["stock", "Cost of stock sold"], ["rent", "Site rent, power & repairs"],
  ["fees", "Payment fees"], ["delivery", "Delivery & management"],
  ["other", "Other site expenses"], ["investment", "Outright purchases & setup"],
] as const;

function NumberField({ label, value, onChange, min = 0, max = 999999999, step = 0.01 }: {
  label: string; value: number; onChange: (value: number) => void; min?: number; max?: number; step?: number;
}) {
  return <label className="flex min-w-0 flex-col justify-end gap-1.5 text-sm font-medium">{label}
    <Input type="number" aria-label={label} min={min} max={max} step={step} required
      value={Number.isFinite(value) ? value : ""} onChange={e => onChange(e.target.valueAsNumber)} />
  </label>;
}

function monthTitle(month: string) {
  return new Date(month + "-01T00:00:00Z").toLocaleDateString("en-IN", { month: "short", year: "numeric", timeZone: "UTC" });
}

export function RevenueDashboard({ initial, currentMonth }: { initial: Month[]; currentMonth: string }) {
  const [history, setHistory] = useState(initial);
  const [currency, setCurrency] = useState<Currency>("INR");
  const [month, setMonth] = useState(currentMonth);
  const [draft, setDraft] = useState<Month | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const { money, symbol, cents } = formatters(currency);
  const records = history.filter(m => m.currency === currency);
  const saved = records.find(m => m.month === month);
  const selected = draft ?? saved;
  const p = selected ? totals(selected) : null;
  const timeline = Array.from({ length: 12 }, (_, i) => {
    const date = new Date(month + "-01T00:00:00Z");
    date.setUTCMonth(date.getUTCMonth() - 11 + i);
    const key = date.toISOString().slice(0, 7);
    const row = records.find(m => m.month === key);
    return { key, result: row && totals(row) };
  });
  const peak = Math.max(1, ...timeline.map(t => t.result?.sales ?? 0));
  const previous = timeline[10].result;
  const yearSales = timeline.reduce((sum, t) => sum + (t.result?.sales ?? 0), 0);
  const choose = (next: string) => {
    if (!/^20\d\d-(0[1-9]|1[0-2])$/.test(next) || next > currentMonth) return;
    setMonth(next);
    setMessage("");
  };
  const editSite = (index: number, patch: Partial<Month["sites"][number]>) => {
    if (draft) setDraft({ ...draft, sites: draft.sites.map((s, i) => i === index ? { ...s, ...patch } : s) });
  };
  async function save() {
    if (!draft || saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await saveRevenueAction(draft);
      if (!result.ok) { setError(result.message); return; }
      setHistory(old => [...old.filter(m => m.month !== month || m.currency !== currency), result.value]);
      setDraft(null);
      setMessage("Saved for both operators.");
    } catch {
      setError("Could not reach the server. Your changes are still here. Retry.");
    } finally {
      setSaving(false);
    }
  }

  return <div className="space-y-5 text-sm tabular-nums">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <fieldset disabled={!!draft} className="flex flex-wrap items-end gap-3">
        <CurrencyPicker value={currency} onChange={v => { setCurrency(v); setMessage(""); }} />
        <label className="space-y-1">Reporting month<Input type="month" value={month} min="2000-01" max={currentMonth}
          onChange={e => choose(e.target.value)} /></label>
      </fieldset>
      {!draft && <Button onClick={() => { setDraft(saved ?? newMonth(month, currency)); setMessage(""); }}>
        <Plus size={16} />{saved ? "Edit figures" : "Enter figures"}</Button>}
    </div>
    {message && <p role="status">{message}</p>}
    {p && selected ? <>
      <section className="space-y-4 rounded-2xl bg-emerald-950 p-6 text-emerald-50">
        <div className="flex flex-wrap justify-between gap-2">
          <p className="flex items-center gap-2"><Building2 size={17} /> Company revenue · {monthTitle(month)} · {currency}</p>
          <span>{draft ? "Unsaved preview" : "Reported sales"} · {p.sites.length} sites · {p.machines || 0} machines</span>
        </div>
        {Number.isFinite(p.net) && Number.isFinite(p.machines) && p.machines > 0 ? <>
          <strong className="block break-all text-4xl tracking-tight">{cents.format(p.sales)}</strong>
          <p className="text-emerald-200">{money(p.sales / p.machines)} per machine
            {previous && previous.sales > 0 && " · " + ((p.sales / previous.sales - 1) * 100).toFixed(1) + "% vs previous month"}</p>
          <dl className="grid grid-cols-2 gap-4 border-t border-white/20 pt-4 sm:grid-cols-4">
            {([["Expenses", p.expenses], ["Est. tax", p.tax], ["Net profit", p.net], ["Cash after purchases", p.cash]] as const)
              .map(([label, value]) => <div key={label}><dt className="text-emerald-200">{label}</dt>
                <dd className="break-all text-lg font-semibold">{money(value)}</dd></div>)}
          </dl>
          <p>Pre-tax {money(p.beforeTax)} · Net margin {p.margin === null ? "—" : p.margin.toFixed(1) + "%"} · Purchases {money(p.investment)}</p>
        </> : <p>Complete all amounts to see totals.</p>}
      </section>
    </> : <section className={panel}>
      <Building2 className="text-emerald-600" />
      <h2 className="text-xl font-semibold">No saved figures for this month</h2>
      <p>Enter monthly sales and costs for each location. Both operators see saved figures. The profit planner’s examples stay separate.</p>
      <Link href="?app=vending-profit" className="inline-block underline">Explore a forecast instead</Link>
    </section>}
    {draft && <form className={panel} onSubmit={e => { e.preventDefault(); void save(); }}>
      <fieldset disabled={saving} className="min-w-0 space-y-5">
        <legend className="mb-2 text-lg font-semibold">Monthly figures · {monthTitle(month)}</legend>
        <p>Use {currency} totals excluding GST for all machines at each site. Include any unrecoverable tax in costs. Enter zero when a cost doesn’t apply.</p>
        {draft.sites.map((site, i) => <fieldset key={i} className="min-w-0 rounded-xl border p-4">
          <legend className="px-2 font-semibold">Site {i + 1}</legend>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {currency === "INR" && <Choice label="State or union territory" options={regions} value={site.region} onChange={region => editSite(i, { region })} />}
            <label className="space-y-1.5 font-medium">Site name<Input aria-label="Site name" placeholder="Bhubaneswar · Office lobby"
              required maxLength={80} value={site.name} onChange={e => editSite(i, { name: e.target.value })} /></label>
            <NumberField label="Machines" value={site.machines} min={1} max={1000} step={1} onChange={machines => editSite(i, { machines })} />
            {siteFields.map(([key, label]) => <NumberField key={key} label={label + " (" + symbol + ")"}
              value={site[key]} onChange={value => editSite(i, { [key]: value })} />)}
          </div>
          {draft.sites.length > 1 && <Button type="button" variant="outline" className="mt-3"
            onClick={() => setDraft({ ...draft, sites: draft.sites.filter((_, j) => i !== j) })}>Remove site {i + 1} from month</Button>}
        </fieldset>)}
        <Button type="button" variant="outline" disabled={draft.sites.length >= 100}
          onClick={() => setDraft({ ...draft, sites: [...draft.sites, newSite(currency)] })}><Plus size={16} /> Add site</Button>
        <h3 className="font-semibold">Shared costs · enter once across all sites</h3>
        <div className="grid gap-3 sm:grid-cols-3">
          <NumberField label={"Warehouse & staff (" + symbol + ")"} value={draft.warehouse} onChange={warehouse => setDraft({ ...draft, warehouse })} />
          <NumberField label={"Other overhead (" + symbol + ")"} value={draft.overhead} onChange={overhead => setDraft({ ...draft, overhead })} />
          <NumberField label="Est. income tax (%)" max={100} value={draft.tax} onChange={tax => setDraft({ ...draft, tax })} />
        </div>
        <p className="text-muted-foreground">Tax is an estimate on positive monthly company profit. Purchases affect cash once. Depreciation and tax credits are excluded.</p>
        {error && <p className="text-destructive" role="alert">{error}</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit"><Save size={16} />{saving ? "Saving…" : "Save month"}</Button>
          <Button type="button" variant="outline" onClick={() => { setDraft(null); setError(""); }}>Discard edits</Button>
        </div>
      </fieldset>
    </form>}
    <section className={panel}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Revenue over 12 months</h2>
        <strong>{money(yearSales)} · {timeline.filter(t => t.result).length} saved months</strong>
      </div>
      <div className="grid grid-cols-12 gap-1 sm:gap-3">
        {timeline.map(({ key, result }) => <button key={key} type="button" disabled={!!draft || key < "2000-01"}
          className="flex min-w-0 flex-col items-center gap-2 text-[10px] sm:text-xs"
          aria-label={monthTitle(key) + (result ? " " + money(result.sales) : " no data")} aria-pressed={key === month}
          title={monthTitle(key) + (result ? " · " + cents.format(result.sales) : " · No data")} onClick={() => choose(key)}>
          <span className="flex h-32 w-full items-end overflow-hidden rounded-md bg-muted">
            {result && <span className={key === month ? "w-full bg-emerald-600" : "w-full bg-emerald-500/60"}
              style={{ height: Math.max(1, 100 * result.sales / peak) + "%" }} />}
          </span>
          <span>{monthTitle(key).slice(0, 3)}</span>
        </button>)}
      </div>
      <p className="text-muted-foreground">Choose a month to see its figures. Blank columns have no saved data. INR and AUD are tracked separately.</p>
    </section>
    {p && Number.isFinite(p.net) && <div className="grid items-start gap-5 md:grid-cols-2">
      <section className={panel}>
        <h2 className="flex items-center gap-2 text-lg font-semibold"><Store size={19} /> Site performance</h2>
        <p className="text-muted-foreground">Profit before shared costs, purchases and tax</p>
        {[...p.sites].sort((a,b) => b.sales - a.sales).map((s, i) => <div key={i} className="space-y-2 border-t pt-3">
          <div className="flex flex-wrap justify-between gap-1"><strong className="break-words">{s.name || "New site"}</strong><span>{money(s.sales)} sales</span></div>
          <div className="h-2 overflow-hidden rounded-full bg-muted"><div className="h-full bg-emerald-600" style={{ width: (p.sales ? 100 * s.sales / p.sales : 0) + "%" }} /></div>
          <div className="flex flex-wrap justify-between gap-1"><span>{s.region} · {s.machines} machines</span>
            <span className={s.profit < 0 ? "text-destructive" : "text-muted-foreground"}>{money(s.profit)} profit</span></div>
        </div>)}
      </section>
      <section className={panel}>
        <h2 className="text-lg font-semibold">Expense breakdown</h2>
        {[...p.costs].sort((a,b) => b[1] - a[1]).map(([label, amount]) => <div key={label} className="space-y-1.5">
          <div className="flex flex-wrap justify-between gap-1"><span>{label}</span><strong>{money(amount)}</strong></div>
          <div className="h-2 overflow-hidden rounded-full bg-muted"><div className="h-full bg-amber-500" style={{ width: (p.expenses ? 100 * amount / p.expenses : 0) + "%" }} /></div>
        </div>)}
      </section>
    </div>}
  </div>;
}
