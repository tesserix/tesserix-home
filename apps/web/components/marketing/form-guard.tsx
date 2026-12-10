"use client";

// The browser half of lib/form-guard.ts and lib/turnstile.ts: a honeypot field,
// the signed fill-time stamp, and the Cloudflare Turnstile widget. Each form
// sends `website`, `formStamp` and `turnstileToken` with its JSON body.

import { useEffect, useRef, useState } from "react";

const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? "";
const SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

/** Whether the widget is configured; without it the token is never required. */
export const turnstileEnabled = SITE_KEY !== "";

interface TurnstileApi {
  render(el: HTMLElement, options: Record<string, unknown>): string;
  remove(id: string): void;
}
declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let loading: Promise<void> | undefined;
function loadTurnstile(): Promise<void> {
  loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      loading = undefined;
      reject(new Error("Turnstile failed to load"));
    };
    document.head.appendChild(script);
  });
  return loading;
}

/**
 * The Turnstile widget. `onToken` gets the token, or "" when it expires or
 * errors. A token is single-use: remount (change `key`) after a failed submit.
 * Cloudflare's widget is keyboard- and screen-reader-operable; most visitors
 * never see a challenge at all.
 */
export function Turnstile({ action, onToken }: { action: string; onToken: (token: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!SITE_KEY) return;
    let id: string | undefined;
    let live = true;
    loadTurnstile()
      .then(() => {
        if (!live || !ref.current || !window.turnstile) return;
        id = window.turnstile.render(ref.current, {
          sitekey: SITE_KEY,
          action,
          callback: onToken,
          "expired-callback": () => onToken(""),
          "error-callback": () => onToken(""),
          "response-field": false,
        });
      })
      .catch(() => onToken(""));
    return () => {
      live = false;
      if (id) window.turnstile?.remove(id);
    };
  }, [action, onToken]);
  return SITE_KEY ? <div ref={ref} /> : null;
}

/**
 * Hidden from people (off-screen) and from assistive tech (aria-hidden, out of
 * the tab order); a bot filling every field fills this one.
 */
export function Honeypot() {
  return (
    <div aria-hidden="true" className="pointer-events-none absolute -left-[10000px] top-auto h-px w-px overflow-hidden">
      <label>
        Leave this field empty
        <input type="text" name="website" tabIndex={-1} autoComplete="off" defaultValue="" />
      </label>
    </div>
  );
}

/** The signed fill-time stamp, fetched once when the form's page loads. */
export function useFormStamp(): string {
  const [stamp, setStamp] = useState("");
  useEffect(() => {
    let live = true;
    fetch("/api/form-stamp", { cache: "no-store" })
      .then((res) => res.json() as Promise<{ stamp?: string }>)
      .then((data) => live && setStamp(data.stamp ?? ""))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return stamp;
}
