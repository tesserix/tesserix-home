"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@tesserix/web";
import { createCredential, isCancel, passkeysSupported } from "@/lib/auth/webauthn-browser";
import {
  completePasskeyRegistration,
  removePasskey,
  startPasskeyRegistration,
  type PasskeyList,
} from "./passkey-actions";

/** Add and remove the passkeys this person signs in with. Cognito keeps them. */
export function Passkeys({ list }: { readonly list: PasskeyList }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);
  // After mount: the server cannot know, and a first render that differs would not hydrate.
  const [supported, setSupported] = useState<boolean | null>(null);
  useEffect(() => setSupported(passkeysSupported()), []);

  function add() {
    setMessage(null);
    startTransition(async () => {
      const started = await startPasskeyRegistration();
      if (!started.ok) return setMessage(started.message);
      let credential: string;
      try {
        credential = await createCredential(started.options);
      } catch (cause) {
        return setMessage(isCancel(cause) ? "No passkey was added." : "This device couldn't create a passkey.");
      }
      const saved = await completePasskeyRegistration(credential);
      setMessage(saved.ok ? "Passkey added. Next time, sign in with it." : saved.message);
      router.refresh();
    });
  }

  function remove(id: string) {
    setMessage(null);
    startTransition(async () => {
      const removed = await removePasskey(id);
      setMessage(removed.ok ? "Passkey removed." : removed.message);
      router.refresh();
    });
  }

  return (
    <section className="flex flex-col gap-3 border-t border-border pt-4">
      <div>
        <h2 className="text-sm font-medium">Passkeys</h2>
        <p className="mt-1 text-[13px] text-muted-foreground">
          Sign in with Touch ID, Face ID or your device PIN instead of your password and code. Your
          password and authenticator app keep working as a fallback.
        </p>
      </div>

      {list.state === "no-token" ? (
        <p className="text-[13px] text-muted-foreground">Sign in again to manage passkeys.</p>
      ) : list.state === "unavailable" ? (
        <p className="text-[13px] text-muted-foreground">Passkeys are unavailable right now. Try again shortly.</p>
      ) : (
        <>
          {list.passkeys.length > 0 ? (
            <ul className="divide-y divide-border rounded-md border border-border">
              {list.passkeys.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-4 px-3 py-2 text-sm">
                  <span>{p.name}</span>
                  <span className="text-muted-foreground">
                    {p.createdAt ? `Added ${new Date(p.createdAt).toLocaleDateString()}` : null}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    aria-label={`Remove ${p.name}`}
                    onClick={() => remove(p.id)}
                  >
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          {supported === false ? (
            <p className="text-[13px] text-muted-foreground">This browser can&apos;t use passkeys.</p>
          ) : supported ? (
            <div>
              <Button size="sm" disabled={pending} onClick={add}>
                Add a passkey
              </Button>
            </div>
          ) : null}
        </>
      )}

      {message ? (
        <p role="status" className="text-[13px]">
          {message}
        </p>
      ) : null}
    </section>
  );
}
