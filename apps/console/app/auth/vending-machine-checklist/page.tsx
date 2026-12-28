import Link from "next/link";
import { vendingPath, vendingUser } from "@/lib/vending-auth";
import { apps } from "@/lib/vending-surveys";
import { loadChecklists, loadPlans, loadRevenue, recentSurveys } from "@/lib/db/vending";
import { ChecklistEditor } from "./editor";
import { Login } from "./login";
import { signOut } from "./actions";
import { SurveyForm } from "./survey";
import { ProfitPlanner } from "./profit";
import { RevenueDashboard } from "./revenue";

export const metadata = { title: "Vending operations", robots: { index: false, follow: false } };

export default async function VendingPage({ searchParams }: { searchParams: Promise<{ error?: string; app?: string; currency?: string; month?: string }> }) {
  const actor = await vendingUser();
  const { app, error, currency, month } = await searchParams;
  if (!actor) return <Login app={app} google={!!process.env.VENDING_GOOGLE_DOMAIN} failed={error === "google"} />;
  const active = app === "vending-revenue" || app === "vending-profit" || app === "vending-customers" || app === "vending-business" || app === "vending-machine-checklist" ? app : null;
  const plans = active === "vending-revenue" || active === "vending-profit" ? await loadPlans().catch(() => null) : [];
  const initialCurrency = currency === "AUD" ? "AUD" : "INR";
  const start = plans?.find(p => p.currency === initialCurrency && p.month === month)?.month;
  const history = active === "vending-revenue" ? await loadRevenue().catch(() => null) : null;
  const currentMonth = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit" }).format(new Date());
  const rows = active === "vending-machine-checklist" ? await loadChecklists().catch(() => null) : null;
  const responses = active === "vending-customers" || active === "vending-business" ? await recentSurveys(active).catch(() => null) : null;
  return (
    <main id="main-content" className="mx-auto max-w-5xl space-y-6 px-4 py-10">
      <header className="flex items-center justify-between gap-4">
        <div>
          <Link href={vendingPath} className="text-xs font-semibold uppercase tracking-widest text-emerald-600">{active ? "← All apps" : "Vending operations"}</Link>
          <h1 className="mt-2 text-2xl font-semibold tracking-tight">{active ? apps[active].title : "Vending dashboard"}</h1>
        </div>
        <form action={signOut}><button className="whitespace-nowrap text-sm underline">Sign out</button></form>
      </header>
      {!active ? <nav className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">{Object.entries(apps).map(([id, info], index) =>
        <Link key={id} href={vendingPath + "?app=" + id} className={id === "vending-revenue" ? "rounded-xl border border-emerald-600 bg-emerald-500/10 p-5 hover:bg-emerald-500/20 sm:col-span-2" : "rounded-xl border bg-card p-5 hover:border-emerald-600"}>
          <span className="text-sm text-emerald-600">0{index + 1} ↗</span>
          <h2 className="mb-2 mt-5 text-lg font-semibold">{info.title}</h2>
          <p className="text-sm text-muted-foreground">{info.description}</p>
        </Link>)}</nav> :
        active === "vending-revenue" ? history && plans ? <RevenueDashboard initial={history} plans={plans} initialCurrency={initialCurrency} initialMonth={start} currentMonth={currentMonth} /> :
          <p role="alert">Could not load revenue. Reload before entering figures.</p> :
        active === "vending-profit" ? plans ? <ProfitPlanner initial={plans} initialCurrency={initialCurrency} currentMonth={start ?? currentMonth} /> :
          <p role="alert">Could not load shared plans. Reload before editing.</p> :
        active === "vending-machine-checklist" ?
          rows ? <ChecklistEditor initial={rows} /> : <p role="alert">Could not load checklists. Reload to try again.</p> :
          <>
            <SurveyForm key={active} form={active} />
            <h2 className="font-semibold">Latest responses · up to 25</h2>
            {!responses ? <p role="alert">Could not load responses. Reload to retry.</p> :
              responses.length === 0 ? <p>No responses yet.</p> : responses.map(({ site, answers }, index) =>
                <details className="rounded-lg border p-4 text-sm" key={index}>
                  <summary className="cursor-pointer">{site} · {answers.choice ?? answers.traffic}</summary>
                  {Object.entries(answers).map(([key, value]) => <p key={key} className="mt-2 break-words"><strong className="capitalize">{key}</strong> · {Array.isArray(value) ? value.join(", ") : value}</p>)}
                </details>)}
          </>}
    </main>
  );
}
