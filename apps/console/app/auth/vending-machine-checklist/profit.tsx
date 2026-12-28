"use client";

import Link from "next/link";
import { savePlanAction } from "./actions";
import { forecastFor, type SavedPlan } from "@/lib/vending-plans";
import { useState } from "react";
import { Plus, RotateCcw, Trash2 } from "lucide-react";
import { Button, Input, Tabs, TabsContent, TabsList, TabsTrigger } from "@tesserix/web";
import { example, indiaExample, modes, project, regions, type Mode, type Plan } from "@/lib/vending-profit";
import { Choice } from "./controls";
import { CurrencyPicker, formatters } from "./currency";
import type { Currency } from "@/lib/vending-revenue";

const periods = [1, 3, 6, 12];
const scales = [1, 3, 10];
const modeKeys = Object.keys(modes) as Mode[];
const panel = "min-w-0 space-y-4 rounded-2xl border bg-card p-4 shadow-sm sm:p-5";
const fields = "grid grid-cols-2 gap-3";
type Numeric = { [K in keyof Plan]: Plan[K] extends number ? K : never }[keyof Plan];

function Amount({ label, value, change, min = 0, max = 999999999, whole = false }: {
  label: string; value: number; change: (n: number) => void; min?: number; max?: number; whole?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const invalid = draft !== null && (draft === "" || Number(draft) < min || Number(draft) > max ||
    (whole && !Number.isInteger(Number(draft))));
  return <label className="flex min-w-0 flex-col justify-end gap-1.5 text-sm font-medium">
    {label}
    <Input type="number" aria-label={label} inputMode={whole ? "numeric" : "decimal"} min={min} max={max}
      step={whole ? 1 : "any"} value={draft ?? value} className="min-h-11 tabular-nums" aria-invalid={invalid}
      onBlur={() => setDraft(null)}
      onChange={event => {
        const raw = event.target.value;
        setDraft(raw);
        const n = Number(raw);
        if (raw !== "" && n >= min && n <= max && (!whole || Number.isInteger(n))) change(n);
      }} />
    {invalid && <span className="text-xs text-destructive">Use {whole ? "a whole number " : ""}from {min} to {max}. Using {value}.</span>}
  </label>;
}

export function ProfitPlanner({ initial = [], currentMonth = new Date().toISOString().slice(0, 7), initialCurrency = "INR" }: {
  initial?: SavedPlan[]; currentMonth?: string; initialCurrency?: Currency;
}) {
  const [saved, setSaved] = useState(initial);
  const [currency, setCurrency] = useState(initialCurrency);
  const [month, setMonth] = useState(() => forecastFor(initial, currency, currentMonth)?.source.month ?? currentMonth);
  const [selections, select] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, SavedPlan>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [reset, setReset] = useState(0);
  const india = currency === "INR";
  const previous = saved.find(s => s.currency === currency && s.month === month);
  const location = india ? selections[month] ?? previous?.region ?? "Odisha" : "Australia";
  const key = month + location;
  const defaults = india ? indiaExample : example;
  const current = drafts[key] ?? (previous?.region === location ? previous : {
    month, currency, region: location, machines: 1, months: 3, includePurchase: false, plan: defaults, revision: 0,
  });
  const { plan, machines, months, includePurchase } = current;
  const { money, cents, symbol, locale } = formatters(currency);
  const increase = india ? 2 : 0.25;
  const change = (patch: Partial<SavedPlan>) => {
    setError("");
    setDrafts(old => ({ ...old, [key]: { ...current, ...patch } }));
  };
  const update = (patch: Partial<Plan>) => change({ plan: { ...plan, ...patch } });
  const setMachines = (machines: number) => change({ machines });
  const setMonths = (months: number) => change({ months });
  const setIncludePurchase = (includePurchase: boolean) => change({ includePurchase });

  async function save() {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await savePlanAction({ ...current, revision: previous?.revision ?? 0 });
      if (!result.ok) { setError(result.message); return; }
      setSaved(old => [result.value, ...old.filter(s => s.currency !== currency || s.month !== month)]);
      setDrafts(old => {
        const next = { ...old };
        delete next[key];
        return next;
      });
    } catch {
      setError("Could not reach the server. Your edits are still here. Retry.");
    } finally {
      setSaving(false);
    }
  }
  const field = (key: Numeric, label: string, max?: number, whole = false, min = 0) =>
    <Amount key={key} label={label.replace("$", symbol)} value={plan[key]} max={max} whole={whole} min={min}
      change={n => update({ [key]: n })} />;
  const result = project(plan, machines, months);
  const { daily, targetPerDay } = result;
  const extraSales = targetPerDay === null ? 0 : Math.max(0, Math.ceil(targetPerDay - daily.salesPerMachine));
  const options = modeKeys.map(mode => ({ mode, ...project({ ...plan, mode }, machines, months) }));
  const improvements = [
    { label: "Buy stock for 10% less", stock: plan.stock * 0.9, carton: plan.carton * 0.9 },
    { label: "Share warehouse rent and save 25%", rate: plan.rate * 0.75 },
    { label: "Cut spoilage in half", waste: plan.waste / 2 },
    { label: "Negotiate 2 points off commission", commission: Math.max(0, plan.commission - 2) },
    { label: "Raise the basket by " + cents.format(increase) + " at the same volume", price: plan.price + increase,
      revenue: plan.revenue / plan.price * (plan.price + increase) },
    ...(!plan.known ? [{ label: "Convert one more visitor per 100", conversion: Math.min(100, plan.conversion + 1) }] : []),
  ].map(({ label, ...patch }) => {
    const improved = project({ ...plan, ...patch }, machines, months);
    return { label, uplift: improved.net - result.net, days: improved.paybackDays };
  })
    .filter(item => item.uplift >= 0.5).sort((a,b) => b.uplift - a.uplift).slice(0, 3);
  const period = months === 1 ? "1 month" : months + " months";
  return <fieldset disabled={saving} className="min-w-0 space-y-5 text-sm tabular-nums">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <CurrencyPicker value={currency} onChange={v => { setError(""); setCurrency(v); }} />
      {india && <Choice label="State or union territory" options={regions} value={location} disabled={saving} onChange={v => { setError(""); select({ ...selections, [month]: v }); }} />}
      <Button type="button" variant="outline" onClick={() => {
        change({ plan: defaults, machines: 1, months: 3, includePurchase: false }); setReset(reset + 1);
      }}><RotateCcw size={15} /> Reset example</Button>
    </div>
    <section className={panel}>
      <div className="flex flex-wrap items-end gap-3">
        <label className="space-y-1">Start month<Input type="month" value={month} min="2000-01" max="2099-12"
          onChange={e => {
            if (/^20\d\d-(0[1-9]|1[0-2])$/.test(e.target.value)) { setError(""); setMonth(e.target.value); }
          }} /></label>
        <Button type="button" onClick={save}>{saving ? "Saving…" : "Save P/L"}</Button>
        {previous && <Link className="py-2 font-medium underline" href={"?app=vending-revenue&currency=" + currency + "&month=" + month}>
          View Company Revenue</Link>}
      </div>
      <p role="status">{previous && current === previous ? "Saved to Company Revenue." : drafts[key] ? "Unsaved changes." : "Editable example."}
        {" "}{currency} excluding GST. Save one shared forecast per currency and start month.
        {previous && current !== previous && " Saving replaces the " + previous.region + " forecast for " + month + "."}</p>
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </section>
    <section className="space-y-5 rounded-2xl bg-emerald-950 p-5 text-emerald-50 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div aria-live="polite">
          <p>{location} · After-tax profit · {machines} {machines === 1 ? "machine" : "machines"} · {period}</p>
          <output aria-label="Projected net profit" className="my-1 block break-all text-4xl font-semibold tracking-tight">{money(result.net)}</output>
          <p className="text-emerald-200">{money(result.net / months)} per month · {result.margin === null ? "No income" : result.margin.toFixed(1) + "% net margin"}</p>
        </div>
        <div role="group" aria-label="Forecast period" className="flex flex-wrap gap-1 rounded-xl bg-black/25 p-1">
          {periods.map(n => <button type="button" key={n} aria-pressed={months === n}
            className="min-h-11 rounded-lg px-3 font-medium aria-pressed:bg-white aria-pressed:text-emerald-950"
            onClick={() => setMonths(n)}>{n} mo</button>)}
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-4 border-t border-white/20 pt-4 sm:grid-cols-4">
        {([["Income", result.income], ["Expenses", result.expenses], ["Pre-tax profit", result.beforeTax], ["Est. income tax", result.tax]] as const)
          .map(([label, value]) => <div key={label}><dt className="text-emerald-200">{label}</dt><dd className="break-all text-xl font-semibold">{money(value)}</dd></div>)}
      </dl>
    </section>
    <section className={panel}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Daily P/L</h2>
        <label className="flex min-h-10 items-center gap-2 font-medium">
          <input type="checkbox" className="size-4 accent-emerald-600" checked={includePurchase}
            onChange={e => setIncludePurchase(e.target.checked)} /> Include outright purchase
        </label>
      </div>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {([["Daily income", daily.income], ["Daily expenses", daily.expenses], ["Tax reserve", daily.tax],
          ["Daily net profit", daily.net]] as const).map(([label, value]) =>
          <div key={label} className="rounded-xl bg-muted p-3">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="break-all text-lg font-semibold">{cents.format(value)}</dd>
          </div>)}
      </dl>
      <p className="text-muted-foreground">Average across {plan.days} trading days per month for the whole fleet. Monthly bills are spread over trading days.</p>
      {includePurchase && <div className="grid gap-3 rounded-xl border p-3 sm:grid-cols-3">
        <div>Buy {machines} outright<strong className="block">{money(result.capital)}</strong></div>
        <div>Day one cash<strong className="block">{cents.format(daily.firstDayCash)}</strong></div>
        <div>Cash after {period}<strong className="block">{money(result.cash)}</strong></div>
        <p className="text-muted-foreground sm:col-span-3">The full purchase comes out once on day one. It does not reduce operating profit or repeat on later days.</p>
      </div>}
    </section>
    <section className="grid gap-3 sm:grid-cols-3" aria-label="Compare fleet sizes">
      {scales.map(n => {
        const scenario = project(plan, n, months);
        return <button type="button" key={n} aria-label={n + (n === 1 ? " machine" : " machines")} aria-pressed={n === machines}
          className="rounded-xl border bg-card p-4 text-left hover:border-emerald-600 aria-pressed:border-emerald-600 aria-pressed:ring-1 aria-pressed:ring-emerald-600"
          onClick={() => setMachines(n)}>
          <span className="font-medium">{n} {n === 1 ? "machine" : "machines"}</span>
          <span className="mt-1 block text-xl font-semibold">{money(scenario.net)} <span className="text-xs font-normal text-muted-foreground">net</span></span>
          <span className="text-xs text-muted-foreground">{money(scenario.net / n)} per machine · {period}</span>
          <span className="mt-2 block border-t pt-2">{scenario.paybackDays === null ? "No payback at this rate" : "Payback in " + scenario.paybackDays + " trading days"}</span>
        </button>;
      })}
    </section>
    <div className="sticky top-2 z-10 flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-card p-3 shadow-sm">
      <span>{machines} × {period} · {modes[plan.mode]}</span>
      <strong className={result.net < 0 ? "text-destructive" : "text-emerald-700 dark:text-emerald-400"}>{money(result.net)} after tax</strong>
    </div>
    <div className="grid items-start gap-5 md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
      <div className="min-w-0 space-y-5" key={key + reset}>
        <section className={panel}>
          <h2 className="text-lg font-semibold">Sales assumptions</h2>
          <Amount label="Number of machines" min={1} max={1000} whole value={machines} change={setMachines} />
          <Tabs value={plan.known ? "actual" : "traffic"} onValueChange={v => update({ known: v === "actual" })}>
            <TabsList aria-label="Sales input"><TabsTrigger value="traffic">Footfall</TabsTrigger><TabsTrigger value="actual">Known sales</TabsTrigger></TabsList>
            <TabsContent value="traffic" className="mt-3 space-y-3">
              {field("traffic","Daily visitors per site",1000000,true)}
              {field("conversion","Visitors who buy (%)",100)}
              <input type="range" min="0" max="100" step="0.5" className="w-full accent-emerald-600" aria-label="Adjust conversion"
                value={plan.conversion} onChange={e => update({ conversion: Number(e.target.value) })} />
            </TabsContent>
            <TabsContent value="actual" className="mt-3">{field("revenue","Monthly sales per machine ($)")}</TabsContent>
          </Tabs>
          {field("days","Trading days per month",31,true,1)}
          {field("price","Average sale ($)",1000000,false,0.01)}
          <p className="rounded-lg bg-muted p-3">{Math.round(result.orders / months).toLocaleString(locale)} sales per month across the fleet · {money(result.sales / months)} revenue</p>
          {field("other","Other monthly income across all sites ($)")}
        </section>
        <section className={panel}>
          <h2 className="text-lg font-semibold">Wholesale sourcing</h2>
          <label className="flex items-center gap-2"><input type="checkbox" checked={plan.wholesale}
            onChange={e => update({ wholesale: e.target.checked })} /> Use a wholesale carton quote</label>
          {plan.wholesale ? <>
            <p className="text-muted-foreground">One unit represents one average sale. Include the supplier’s delivery to your warehouse here.</p>
            <div className={fields}>{field("carton","Carton price ($)")}{field("units","Units per carton",100000,true,1)}
              {field("freight","Freight per carton ($)")}</div>
          </> : field("stock","Stock per sale ($)")}
          <p className="rounded-lg bg-muted p-3">{cents.format(result.unitCost)} landed cost per sale · {cents.format(result.contribution)} left after variable costs</p>
          {plan.wholesale && <p>Order about {Math.ceil(result.orders / months * (1 + plan.waste / 100) / plan.units).toLocaleString(locale)} cartons per month including spoilage. Profit uses stock consumed.</p>}
        </section>
        <section className={panel}>
          <h2 className="text-lg font-semibold">Shared warehouse</h2>
          <p className="text-muted-foreground">Use your share of the floor space. Set all four costs to zero if you store supplies at home for free.</p>
          <div className={fields}>{field("area","Area (sq ft)")}{field("rate","Monthly rent / sq ft ($)")}
            {field("warehouseBills","Monthly bills ($)")}{field("staff","Monthly wages ($)")}</div>
          <p className="rounded-lg bg-muted p-3">{money(result.warehouse)} per month · {money(result.warehouse / machines)} per machine</p>
        </section>
        <section className={panel}>
          <h2 className="text-lg font-semibold">Restocking & delivery</h2>
          <div className="space-y-2" role="group" aria-label="Delivery model">
            {options.map(o => <button type="button" key={o.mode} aria-pressed={o.mode === plan.mode}
              onClick={() => update({ mode: o.mode })}
              className="flex min-h-12 w-full flex-wrap items-center justify-between gap-1 rounded-xl border p-3 text-left aria-pressed:border-emerald-600 aria-pressed:bg-emerald-500/10">
              <span>{modes[o.mode]}</span><strong>{money(o.net)} net</strong>
            </button>)}
          </div>
          <p className="text-muted-foreground">After tax over {period}. Management includes delivery. Self-delivery excludes unpaid time.</p>
          <div className={fields}>
            {field("visits","Visits per site / month",1000,true)}{field("fuel","Fuel & tolls / visit ($)")}
            {field("hours","Your hours / visit",24)}{field("hourly","Your time / hour ($)")}
            {field("hire","Hired cost / visit ($)")}{field("management","Managed fee (% sales)",100)}
          </div>
          <p className="rounded-lg bg-muted p-3">Self-delivery takes {(plan.visits * plan.hours * machines * months).toFixed(1)} hours over {period}.
            After valuing that time at {money(options[0].ownerTime)}, you keep {money(options[0].net - options[0].ownerTime)}.</p>
        </section>
        <section className={panel}>
          <h2 className="text-lg font-semibold">Expenses & tax</h2>
          <p className="text-muted-foreground">Monthly per machine unless marked shared. Use zero for costs you don’t pay.</p>
          <div className={fields}>
            {field("rent","Site rent ($)")}{field("utilities","Power & data ($)")}
            {field("service","Maintenance ($)")}{field("overhead","Shared overhead ($)")}
            {field("commission","Site % of sales",100)}{field("processing",india ? "Non-UPI fee (%)" : "Payment fees (%)",100)}
            {india && field("upi","UPI sales share (%)",100)}{india && field("upiFee","UPI fee (%)",100)}
            {field("waste","Spoilage % of stock",100)}{field("tax","Income tax (%)",100)}
          </div>
          {india && <p className="text-muted-foreground">Blended payment fee {result.fee.toFixed(2)}%. Use your provider’s rates and your business’s effective income tax rate. The example is not a statutory rate.</p>}
          {plan.extras.map((e, i) => {
            const edit = (patch: Partial<typeof e>) =>
              update({ extras: plan.extras.map((row, j) => j === i ? { ...row, ...patch } : row) });
            return <div key={i} className="space-y-2 rounded-lg border p-3">
              <div className={fields}>
                <label className="space-y-1.5">Expense {i + 1}<Input aria-label={"Expense " + (i + 1)} value={e.label}
                  placeholder="Insurance" maxLength={50} onChange={ev => edit({ label: ev.target.value })} /></label>
                <Amount label={(e.daily ? "Daily" : "Monthly") + " cost (" + symbol + ")"} value={e.amount} change={amount => edit({ amount })} />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label><input type="checkbox" checked={!!e.daily} onChange={ev => edit({ daily: ev.target.checked })} /> Daily</label>
                <label><input type="checkbox" checked={e.perSite} onChange={ev => edit({ perSite: ev.target.checked })} /> Per machine</label>
                <Button variant="outline" aria-label={"Remove expense " + (i + 1)} onClick={() => update({ extras: plan.extras.filter((_, j) => i !== j) })}><Trash2 size={15} /></Button>
              </div>
            </div>;
          })}
          <Button variant="outline" onClick={() => update({ extras: [...plan.extras, { label: "", amount: 0, perSite: false }] })}><Plus size={16} /> Add expense</Button>
        </section>
      </div>
      <div className="min-w-0 space-y-5">
        <section className={panel}>
          <h2 className="text-lg font-semibold">Where the money goes</h2>
          <p className="text-muted-foreground">{modes[plan.mode]} · {period} · Share of operating expenses</p>
          {result.costs.length === 0 && <p>No expenses entered.</p>}
          {result.costs.map(({ label, value }, i) => <div key={i} className="space-y-1.5">
            <div className="flex justify-between gap-3"><span className="break-all">{label}</span>
              <span className="shrink-0 font-medium">{money(value)} · {Math.round(value / result.expenses * 100)}%</span></div>
            <div className="h-2 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-emerald-600" style={{ width: value / result.expenses * 100 + "%" }} /></div>
          </div>)}
        </section>
        <section className={panel}>
          <h2 className="text-lg font-semibold">Profit forecast</h2>
          <div className="grid gap-2 sm:grid-cols-2">
            {periods.map(n => {
              const p = project(plan, machines, n);
              return <button key={n} type="button" aria-pressed={months === n} onClick={() => setMonths(n)}
                className="rounded-xl border p-3 text-left aria-pressed:border-emerald-600 aria-pressed:bg-emerald-500/10">
                <span>{n} {n === 1 ? "month" : "months"}</span>
                <strong className="block break-all text-lg">{money(p.net)} net</strong>
                <span className="text-xs text-muted-foreground">{money(p.beforeTax)} pre-tax · {money(p.tax)} tax</span>
                {includePurchase && <span className="mt-2 block border-t pt-2">{money(p.cash)} cash</span>}
              </button>;
            })}
          </div>
          <p className="rounded-xl bg-muted p-3">{result.breakEven === null ? "Each sale makes zero or negative contribution. Raise the price or reduce variable costs before expanding." :
            "Break-even across the fleet is " + result.breakEven.toLocaleString(locale) + " sales over " + period + ", about " + Math.ceil(result.breakEven / machines / months) + " per machine each month."}</p>
        </section>
        <section className={panel} key={"payback" + reset}>
          <h2 className="text-lg font-semibold">When will the machines pay for themselves?</h2>
          {field("capital","Outright purchase & setup per machine ($)")}
          <dl className="space-y-2">
            <div className="flex justify-between gap-2"><dt>Upfront investment</dt><dd>{money(result.capital)}</dd></div>
            <div className="flex justify-between gap-2"><dt>Estimated payback</dt><dd className="text-right font-semibold">{result.payback === null ? "Not reached" : result.payback.toFixed(1) + " months · " + result.paybackDays + " trading days"}</dd></div>
          </dl>
          {field("goal","Target payback (months)",120,true,1)}
          <p className="rounded-xl bg-emerald-500/10 p-3">
            {result.capital === 0 ? "No upfront purchase to recover." :
              result.payback !== null && result.payback <= plan.goal ? "At this rate you’ll meet your payback target." :
              targetPerDay === null ? "No achievable sales target at these costs and tax rate. Check your margin and tax assumptions." :
              <>Aim for <strong>{targetPerDay} sales per machine per day</strong> instead of {daily.salesPerMachine.toFixed(1)}.
                {" "}That’s about {extraSales} extra per day at each site.
                {!plan.known && (targetPerDay > plan.traffic ? " You’ll need more visitors or a higher margin." :
                  plan.traffic > 0 && " Target " + (100 * targetPerDay / plan.traffic).toFixed(1) + "% conversion.")}</>}
          </p>
        </section>
        <section className={panel}>
          <h2 className="text-lg font-semibold">Ways to improve profit</h2>
          <p className="text-muted-foreground">Extra after-tax profit over {period}, changing one assumption at a time. Price changes assume demand holds.</p>
          {improvements.map(item => <div key={item.label} className="flex justify-between gap-3 border-t pt-3">
            <span>{item.label}
              {item.days !== null && item.days > 0 && <span className="block text-xs text-muted-foreground">Payback in {item.days} trading days</span>}</span>
            <strong className="text-emerald-700 dark:text-emerald-400">+{money(item.uplift)}</strong></div>)}
          {!improvements.length && <p>Enter sales or footfall to compare changes.</p>}
        </section>
        <p className="text-xs leading-relaxed text-muted-foreground">All machines start together with equal sales per site, constant demand and no capacity limits. Enter GST-exclusive amounts. Tax is a flat estimate on positive operating profit only. Setup costs affect cash, not profit. Financing, depreciation, loss carry-forwards and personal tax brackets are excluded. Totals round to whole currency units.</p>
      </div>
    </div>
  </fieldset>;
}
