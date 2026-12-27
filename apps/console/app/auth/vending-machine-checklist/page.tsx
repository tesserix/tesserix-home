import { vendingUser } from "@/lib/vending-auth";
import { loadChecklists } from "@/lib/db/vending";
import { ChecklistEditor } from "./editor";
import { Login } from "./login";
import { signOut } from "./actions";

export const metadata = { title: "Vending machine checklist", robots: { index: false, follow: false } };

export default async function VendingPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const actor = await vendingUser();
  if (!actor) return <Login google={!!process.env.VENDING_GOOGLE_DOMAIN} failed={(await searchParams).error === "google"} />;
  const rows = await loadChecklists().catch(() => null);
  return (
    <main id="main-content" className="mx-auto max-w-4xl space-y-6 px-4 py-10">
      <header className="flex items-center justify-between gap-4">
        <div>
          <p className="mb-2 text-xs font-semibold uppercase tracking-widest text-emerald-600">Site operations</p>
          <h1 className="text-2xl font-semibold tracking-tight">Vending machine checklist</h1>
        </div>
        <form action={signOut}><button className="whitespace-nowrap text-sm underline">Sign out</button></form>
      </header>
      {rows ? <ChecklistEditor initial={rows} /> :
        <p role="alert">Could not load checklists. Reload to try again.</p>}
    </main>
  );
}
