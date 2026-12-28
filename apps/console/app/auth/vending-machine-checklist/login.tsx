"use client";

import { useState } from "react";
import { ClipboardCheck } from "lucide-react";
import { Button } from "@tesserix/web";
import { signIn } from "./actions";

export function Login({ google, failed }: { google: boolean; failed: boolean }) {
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  return (
    <main id="main-content" className="grid min-h-screen place-items-center bg-muted/40 p-5">
      <form className="w-full max-w-md space-y-5 rounded-2xl border bg-card p-7 shadow-sm"
        onSubmit={async event => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          setSending(true);
          try {
            setMessage(await signIn(data));
            setSent(true);
          } catch {
            setMessage("Connection interrupted. Try again.");
          } finally {
            setSending(false);
          }
        }}>
        <ClipboardCheck className="text-emerald-600" size={32} />
        <h1 className="text-2xl font-semibold tracking-tight">Vending machine checklist</h1>
        {failed && <p role="alert">Google sign-in failed. Try your approved account or use an email code.</p>}
        {google && <a className="block rounded-lg border p-3 text-center font-medium" href="https://questionnaire.tesserix.app/auth/vending-machine-checklist/callback?start=1">Continue with Google</a>}
        <p className="text-sm text-muted-foreground">Use your approved email address to receive a one-time sign-in code.</p>
        <label className="block text-sm">Email address
          <input type="email" name="email" autoComplete="email" required readOnly={sent} className="mt-2 block w-full rounded-lg border bg-background p-3" />
        </label>
        {sent && <label className="block text-sm">Email code
          <input name="code" autoComplete="one-time-code" inputMode="numeric" required maxLength={8} className="mt-2 block w-full rounded-lg border bg-background p-3" />
        </label>}
        <p role="status" className="text-sm">{message}</p>
        <Button className="w-full" disabled={sending} type="submit">{sending ? "Please wait…" : sent ? "Sign in" : "Email me a code"}</Button>
        {sent && <button type="button" disabled={sending} className="text-sm underline" onClick={() => { setSent(false); setMessage(""); }}>Change email or request another code</button>}
      </form>
    </main>
  );
}
