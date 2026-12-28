import { ClipboardCheck } from "lucide-react";

export function Login({ google, failed, app }: { google: boolean; failed: boolean; app?: string }) {
  const start = new URL("https://questionnaire.tesserix.app/auth/vending-machine-checklist/callback?start=1");
  if (app) start.searchParams.set("app", app);
  return (
    <main id="main-content" className="grid min-h-screen place-items-center bg-muted/40 p-5">
      <section className="w-full max-w-md space-y-5 rounded-2xl border bg-card p-7 shadow-sm">
        <ClipboardCheck className="text-emerald-600" size={32} />
        <h1 className="text-2xl font-semibold tracking-tight">Vending operations</h1>
        <p className="text-sm text-muted-foreground">This browser remembers your account for up to 30 days. Sign out before leaving a shared device.</p>
        <p className="text-sm text-muted-foreground">Sign in with your approved Google account to open questionnaires, site checklists and the profit planner.</p>
        {failed && <p role="alert">Google sign-in failed. Check that you selected an approved account and try again.</p>}
        {google ? <a className="block rounded-lg border p-3 text-center font-medium hover:bg-muted" href={start.href}>
          Continue with Google
        </a> : <p role="alert">Google sign-in is temporarily unavailable. Try again later.</p>}
      </section>
    </main>
  );
}
