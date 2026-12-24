"use client";

import { useState, useTransition } from "react";

import { DestructiveConfirmDialog } from "@/components/kit/destructive-confirm-dialog";
import {
  MAINTENANCE_SURFACES,
  MAX_MAINTENANCE_MESSAGE,
  listSurfaces,
  type MaintenanceChange,
  type MaintenanceEnvironment,
  type MaintenanceState,
} from "@/lib/maintenance";
import { setMaintenanceAction } from "./actions";

/** "2026-12-24 10:00 UTC". UTC so server and client render the same text. */
function when(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** An ISO instant as the value a datetime-local input expects, in local time. */
function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

/** One environment's switch: its state, its controls and its history. */
export function MaintenanceView({
  product,
  environment,
  state,
  history,
  canManage,
}: {
  product: string;
  environment: MaintenanceEnvironment;
  state: MaintenanceState;
  history: MaintenanceChange[];
  canManage: boolean;
}) {
  return (
    <div className="space-y-8">
      <Status environment={environment} state={state} />
      {canManage ? (
        <Controls product={product} environment={environment} state={state} />
      ) : (
        <p className="text-sm text-muted-foreground">
          You can see maintenance mode but not change it. That needs the manage-maintenance permission.
        </p>
      )}
      <History history={history} />
    </div>
  );
}

/** "Production" or "Development": every card names its environment, since the two tabs otherwise look alike. */
function label(environment: MaintenanceEnvironment): string {
  return environment === "production" ? "Production" : "Development";
}

function Status({ environment, state }: { environment: MaintenanceEnvironment; state: MaintenanceState }) {
  if (!state.active) {
    return (
      <section role="status" className="rounded border p-4">
        <p className="font-medium">{label(environment)} maintenance is off.</p>
        {state.updated_at && (
          <p className="text-xs text-muted-foreground">Last changed {when(state.updated_at)}</p>
        )}
      </section>
    );
  }
  return (
    <section role="status" className="rounded border border-destructive p-4">
      <p className="font-medium text-destructive">
        {label(environment)} maintenance is ON for {listSurfaces(state.surfaces)}.
      </p>
      <p className="text-sm">{state.message ?? "Showing the product's default message."}</p>
      <p className="text-xs text-muted-foreground">
        {state.updated_at && <>Since {when(state.updated_at)}. </>}
        {state.ends_at ? <>Expected end {when(state.ends_at)} (shown to visitors only; it does not switch off).</> : "No expected end shown."}
      </p>
    </section>
  );
}

function Controls({
  product,
  environment,
  state,
}: {
  product: string;
  environment: MaintenanceEnvironment;
  state: MaintenanceState;
}) {
  // Named in every confirmation, so production is never flipped from the wrong tab.
  const where = `${product} ${environment}`;
  const [surfaces, setSurfaces] = useState<string[]>(
    state.active ? state.surfaces : [...MAINTENANCE_SURFACES],
  );
  const [message, setMessage] = useState(state.message ?? "");
  const [endsAt, setEndsAt] = useState(toLocalInput(state.ends_at));
  const [confirming, setConfirming] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function submit(active: boolean) {
    start(async () => {
      setFeedback(null);
      const result = await setMaintenanceAction({
        environment,
        active,
        surfaces,
        message,
        // datetime-local has no zone: read it as the operator's local time.
        ends_at: active && endsAt ? new Date(endsAt).toISOString() : null,
      });
      setConfirming(false);
      setFeedback(result.ok ? `${label(environment)} maintenance is ${active ? "on" : "off"}.` : result.message);
    });
  }

  const toggle = (s: string) =>
    setSurfaces((current) => (current.includes(s) ? current.filter((x) => x !== s) : [...current, s]));
  const chosen = MAINTENANCE_SURFACES.filter((s) => surfaces.includes(s));

  return (
    <section className="space-y-3 rounded border p-4">
      <h2 className="font-medium">
        {state.active ? `Change or end ${environment} maintenance` : `Turn on ${environment} maintenance`}
      </h2>

      <fieldset className="flex flex-wrap gap-4 text-sm">
        <legend className="mb-1 text-sm">Surfaces</legend>
        {MAINTENANCE_SURFACES.map((s) => (
          <label key={s} className="flex items-center gap-1.5">
            <input type="checkbox" checked={surfaces.includes(s)} onChange={() => toggle(s)} />
            {s}
          </label>
        ))}
      </fieldset>

      <label className="block text-sm">
        Public message (optional)
        <textarea
          aria-label="Public message"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          maxLength={MAX_MAINTENANCE_MESSAGE}
          rows={2}
          placeholder={`Leave empty to use ${product}'s default copy`}
          className="mt-1 w-full rounded border px-2 py-1"
        />
      </label>

      <label className="block text-sm">
        Expected end (optional, shown to visitors only)
        <input
          aria-label="Expected end"
          type="datetime-local"
          value={endsAt}
          onChange={(e) => setEndsAt(e.target.value)}
          className="mt-1 block rounded border px-2 py-1"
        />
      </label>

      <div className="flex gap-2">
        <button
          type="button"
          disabled={pending || chosen.length === 0}
          onClick={() => setConfirming(true)}
          className={
            // Red only where it closes live mark8ly; development still confirms, but is not an alarm.
            environment === "production"
              ? "rounded bg-destructive px-3 py-1 text-sm text-destructive-foreground disabled:opacity-50"
              : "rounded border px-3 py-1 text-sm disabled:opacity-50"
          }
        >
          {state.active ? "Save changes…" : "Turn on maintenance…"}
        </button>
        {state.active && (
          <button type="button" disabled={pending} onClick={() => submit(false)} className="rounded border px-3 py-1 text-sm">
            Turn off maintenance
          </button>
        )}
      </div>
      {chosen.length === 0 && <p className="text-xs text-muted-foreground">Choose at least one surface.</p>}
      {feedback && <p className="text-sm" role="status">{feedback}</p>}

      <DestructiveConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={`${state.active ? "Change" : "Turn on"} maintenance for ${where}?`}
        description={`${where} will close ${listSurfaces(chosen)} within about a minute, until someone turns maintenance off.`}
        confirmLabel={state.active ? "Save changes" : `Turn on for ${where}`}
        confirmId={`maintenance-confirm-${environment}`}
        loading={pending}
        onConfirm={() => submit(true)}
      >
        <ul className="list-disc pl-5 text-sm">
          {chosen.includes("storefront") && <li>Storefronts show a back-soon page and block checkout.</li>}
          {chosen.includes("admin") && <li>Admin shows a banner and refuses writes.</li>}
          {chosen.includes("onboarding") && <li>Onboarding pauses new sign-ups.</li>}
        </ul>
      </DestructiveConfirmDialog>
    </section>
  );
}

function History({ history }: { history: MaintenanceChange[] }) {
  if (history.length === 0) {
    return <p className="text-sm text-muted-foreground">Maintenance has never been switched on.</p>;
  }
  return (
    <section className="space-y-2">
      <h2 className="font-medium">History</h2>
      <ul className="divide-y rounded border text-sm">
        {history.map((c, i) => {
          const before = history[i + 1];
          return (
            <li key={`${c.changed_at}-${i}`} className="p-3">
              <p>
                <span className="font-medium">{c.changed_by}</span>{" "}
                {c.active ? `set maintenance ON for ${listSurfaces(c.surfaces)}` : "turned maintenance off"}
                <span className="text-muted-foreground"> · {when(c.changed_at)}</span>
              </p>
              <p className="text-xs text-muted-foreground">
                {/* The API returns the newest 50; past that, the prior state is not on the page. */}
                Before: {before ? (before.active ? `on for ${listSurfaces(before.surfaces)}` : "off") : history.length >= 50 ? "not shown" : "off"}
                {c.message && <> · Message: &ldquo;{c.message}&rdquo;</>}
                {c.ends_at && <> · Expected end {when(c.ends_at)}</>}
              </p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
