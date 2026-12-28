"use client";

import { useState } from "react";
import { Plus, RotateCcw, Trash2 } from "lucide-react";
import { Button, Input, Tabs, TabsContent, TabsList, TabsTrigger } from "@tesserix/web";
import { example, modes, project, type Mode, type Plan } from "@/lib/vending-profit";

const dollars = new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD", maximumFractionDigits: 0 });
const money = (n: number) => dollars.format(Math.abs(n) < 0.5 ? 0 : n);
const periods = [1, 3, 6, 12];
const scales = [1, 3, 10];
const modeKeys = Object.keys(modes) as Mode[];
const panel = "min-w-0 space-y-4 rounded-2xl border bg-card p-4 shadow-sm sm:p-5";
const fields = "grid grid-cols-2 gap-3";
type Numeric = { [K in keyof Plan]: Plan[K] extends number ? K : never }[keyof Plan];

function Amount({ label, value, change, min = 0, max = 1000000, whole = false }: {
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

export function ProfitPlanner() {
  const [plan, setPlan] = useState(example);
  const [machines, setMachines] = useState(1);
  const [months, setMonths] = useState(3);
  const [reset, setReset] = useState(0);
  const update = (patch: Partial<Plan>) => setPlan(old => ({ ...old, ...patch }));
  const field = (key: Numeric, label: string, max?: number, whole = false, min = 0) =>
    <Amount key={key} label={label} value={plan[key]} max={max} whole={whole} min={min}
      change={n => update({ [key]: n })} />;
  const result = project(plan, machines, months);
  const options = modeKeys.map(mode => ({ mode, ...project({ ...plan, mode }, machines, months) }));
  const improvements = [
    { label: "Buy stock for 10% less", stock: plan.stock * 0.9 },
    { label: "Cut spoilage in half", waste: plan.waste / 2 },
    { label: "Negotiate 2 points off commission", commission: Math.max(0, plan.commission - 2) },
    { label: "Raise the basket by $0.25 at the same volume", price: plan.price + 0.25,
      revenue: plan.revenue / plan.price * (plan.price + 0.25) },
    ...(!plan.known ? [{ label: "Convert one more visitor per 100", conversion: Math.min(100, plan.conversion + 1) }] : []),
  ].map(({ label, ...patch }) => ({ label, uplift: project({ ...plan, ...patch }, machines, months).net - result.net }))
    .filter(item => item.uplift >= 0.5).sort((a,b) => b.uplift - a.uplift).slice(0, 3);
  const period = months === 1 ? "1 month" : months + " months";
  return <div className="space-y-5 text-sm tabular-nums">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-muted-foreground">Example figures · AUD excluding GST · Changes stay on this page</p>
      <Button type="button" variant="outline" onClick={() => {
        setPlan(example); setMachines(1); setMonths(3); setReset(reset + 1);
      }}><RotateCcw size={15} /> Reset example</Button>
    </div>
    <section className="space-y-5 rounded-2xl bg-emerald-950 p-5 text-emerald-50 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div aria-live="polite">
          <p>After-tax profit · {machines} {machines === 1 ? "machine" : "machines"} · {period}</p>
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
    <section className="grid gap-3 sm:grid-cols-3" aria-label="Compare fleet sizes">
      {scales.map(n => {
        const scenario = project(plan, n, months);
        return <button type="button" key={n} aria-label={n + (n === 1 ? " machine" : " machines")} aria-pressed={n === machines}
          className="rounded-xl border bg-card p-4 text-left hover:border-emerald-600 aria-pressed:border-emerald-600 aria-pressed:ring-1 aria-pressed:ring-emerald-600"
          onClick={() => setMachines(n)}>
          <span className="font-medium">{n} {n === 1 ? "machine" : "machines"}</span>
          <span className="mt-1 block text-xl font-semibold">{money(scenario.net)} <span className="text-xs font-normal text-muted-foreground">net</span></span>
          <span className="text-xs text-muted-foreground">{money(scenario.net / n)} per machine · {period}</span>
        </button>;
      })}
    </section>
    <div className="sticky top-2 z-10 flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-card p-3 shadow-sm">
      <span>{machines} × {period} · {modes[plan.mode]}</span>
      <strong className={result.net < 0 ? "text-destructive" : "text-emerald-700 dark:text-emerald-400"}>{money(result.net)} after tax</strong>
    </div>
    <div className="grid items-start gap-5 md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
      <div className="min-w-0 space-y-5" key={reset}>
        <section className={panel}>
          <h2 className="text-lg font-semibold">Sales assumptions</h2>
          <Amount label="Number of machines" min={1} max={1000} whole value={machines} change={setMachines} />
          <Tabs value={plan.known ? "actual" : "traffic"} onValueChange={v => update({ known: v === "actual" })}>
            <TabsList aria-label="Sales input"><TabsTrigger value="traffic">Footfall</TabsTrigger><TabsTrigger value="actual">Known sales</TabsTrigger></TabsList>
            <TabsContent value="traffic" className="mt-3 space-y-3">
              <div className={fields}>{field("traffic","Daily visitors per site",1000000,true)}{field("days","Days per month",31,true,1)}</div>
              {field("conversion","Visitors who buy (%)",100)}
              <input type="range" min="0" max="100" step="0.5" className="w-full accent-emerald-600" aria-label="Adjust conversion"
                value={plan.conversion} onChange={e => update({ conversion: Number(e.target.value) })} />
            </TabsContent>
            <TabsContent value="actual" className="mt-3">{field("revenue","Monthly sales per machine ($)")}</TabsContent>
          </Tabs>
          <div className={fields}>{field("price","Average sale ($)",1000000,false,0.01)}{field("stock","Stock per sale ($)")}</div>
          <p className="rounded-lg bg-muted p-3">{Math.round(result.orders / months).toLocaleString("en-AU")} sales per month across the fleet · {money(result.sales / months)} revenue</p>
          {field("other","Other monthly income across all sites ($)")}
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
            {field("commission","Site % of sales",100)}{field("processing","Payment fees (%)",100)}
            {field("waste","Spoilage % of stock",100)}{field("tax","Income tax (%)",100)}
          </div>
          {plan.extras.map((e, i) => {
            const edit = (patch: Partial<typeof e>) =>
              update({ extras: plan.extras.map((row, j) => j === i ? { ...row, ...patch } : row) });
            return <div key={i} className="space-y-2 rounded-lg border p-3">
              <div className={fields}>
                <label className="space-y-1.5">Expense {i + 1}<Input aria-label={"Expense " + (i + 1)} value={e.label}
                  placeholder="Insurance" maxLength={50} onChange={ev => edit({ label: ev.target.value })} /></label>
                <Amount label="Monthly cost ($)" value={e.amount} change={amount => edit({ amount })} />
              </div>
              <div className="flex items-center justify-between">
                <label><input type="checkbox" checked={e.perSite} onChange={ev => edit({ perSite: ev.target.checked })} /> Per machine</label>
                <Button variant="outline" aria-label={"Remove expense " + (i + 1)} onClick={() => update({ extras: plan.extras.filter((_, j) => i !== j) })}><Trash2 size={15} /></Button>
              </div>
            </div>;
          })}
          <Button variant="outline" onClick={() => update({ extras: [...plan.extras, { label: "", amount: 0, perSite: false }] })}><Plus size={16} /> Add expense</Button>
          {field("capital","One-time purchase & setup per machine ($)")}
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
          <table className="w-full text-right text-xs sm:text-sm">
            <thead className="text-muted-foreground"><tr><th className="text-left">Months</th><th>Pre-tax</th><th>Tax</th><th>Net</th></tr></thead>
            <tbody>{periods.map(n => {
              const p = project(plan, machines, n);
              return <tr className={n === months ? "border-t bg-emerald-500/10" : "border-t"} key={n}>
                <th scope="row" className="py-3 text-left">{n}</th>
                <td className="break-all">{money(p.beforeTax)}</td><td className="break-all">{money(p.tax)}</td><td className="break-all font-semibold">{money(p.net)}</td>
              </tr>;
            })}</tbody>
          </table>
          <p className="rounded-xl bg-muted p-3">{result.breakEven === null ? "Each sale makes zero or negative contribution. Raise the price or reduce variable costs before expanding." :
            "Break-even across the fleet is " + result.breakEven.toLocaleString("en-AU") + " sales over " + period + ", about " + Math.ceil(result.breakEven / machines / months) + " per machine each month."}</p>
          <dl className="space-y-2">
            <div className="flex justify-between gap-2"><dt>Upfront investment</dt><dd>{money(result.capital)}</dd></div>
            <div className="flex justify-between gap-2"><dt>Cash after setup & tax</dt><dd>{money(result.cash)}</dd></div>
            <div className="flex justify-between gap-2"><dt>Estimated payback</dt><dd>{result.payback === null ? "Not reached" : result.payback.toFixed(1) + " months"}</dd></div>
          </dl>
        </section>
        <section className={panel}>
          <h2 className="text-lg font-semibold">Ways to improve profit</h2>
          <p className="text-muted-foreground">Extra after-tax profit over {period}, changing one assumption at a time. Price changes assume demand holds.</p>
          {improvements.map(item => <div key={item.label} className="flex justify-between gap-3 border-t pt-3">
            <span>{item.label}</span><strong className="text-emerald-700 dark:text-emerald-400">+{money(item.uplift)}</strong></div>)}
          {!improvements.length && <p>Enter sales or footfall to compare changes.</p>}
        </section>
        <p className="text-xs leading-relaxed text-muted-foreground">All machines start together with equal sales per site, constant demand and no capacity limits. Enter GST-exclusive amounts. Tax is a flat estimate on positive operating profit only. Setup costs affect cash, not profit. Financing, depreciation, loss carry-forwards and personal tax brackets are excluded. Figures round to the nearest dollar.</p>
      </div>
    </div>
  </div>;
}
