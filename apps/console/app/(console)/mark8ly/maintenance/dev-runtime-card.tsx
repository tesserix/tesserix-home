"use client";

import { useState, useTransition } from "react";

import { DestructiveConfirmDialog } from "@/components/kit/destructive-confirm-dialog";
import type { DevRuntimeAction, DevRuntimeRun } from "@/lib/dev-runtime";
import { devRuntimeAction } from "./actions";

function when(iso: string): string {
  return `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function outcome(run: DevRuntimeRun): string {
  if (run.status !== "completed") return run.status.replace("_", " ");
  return run.conclusion ?? "completed";
}

const DONE: Record<DevRuntimeAction, string> = {
  start: "Start requested. mark8ly development is usually up within a few minutes.",
  stop: "Stop requested.",
  status: "Status check requested. Its result is in the run's summary.",
};

/**
 * mark8ly development's compute, started and stopped through mark8ly's own
 * workflow. `runs` is null when the runs could not be read.
 */
export function DevRuntimeCard({ runs, canManage }: { runs: DevRuntimeRun[] | null; canManage: boolean }) {
  const [confirmingStop, setConfirmingStop] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function run(action: DevRuntimeAction) {
    start(async () => {
      setFeedback(null);
      const result = await devRuntimeAction(action);
      setConfirmingStop(false);
      setFeedback(result.ok ? DONE[action] : result.message);
    });
  }

  return (
    <section className="space-y-3 rounded border p-4">
      <h2 className="font-medium">mark8ly development environment</h2>
      <p className="text-sm text-muted-foreground">
        Stopping scales mark8ly&apos;s development services to zero to save cost; its database, users and
        files stay. It is also stopped automatically overnight (around 1 AM Sydney) and never started
        automatically.
      </p>

      {canManage ? (
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={pending} onClick={() => run("start")} className="rounded border px-3 py-1 text-sm">
            Start
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={() => setConfirmingStop(true)}
            className="rounded bg-destructive px-3 py-1 text-sm text-destructive-foreground disabled:opacity-50"
          >
            Stop…
          </button>
          <button type="button" disabled={pending} onClick={() => run("status")} className="rounded border px-3 py-1 text-sm">
            Check status
          </button>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          You can see recent runs but not start or stop development. That needs the manage-development permission.
        </p>
      )}
      {feedback && <p className="text-sm" role="status">{feedback}</p>}

      <DestructiveConfirmDialog
        open={confirmingStop}
        onOpenChange={setConfirmingStop}
        title="Stop mark8ly development?"
        description="Everyone using mark8ly development loses it until someone starts it again. Data is kept."
        confirmLabel="Stop mark8ly development"
        confirmId="dev-runtime-stop"
        loading={pending}
        onConfirm={() => run("stop")}
      />

      <RecentRuns runs={runs} />
    </section>
  );
}

function RecentRuns({ runs }: { runs: DevRuntimeRun[] | null }) {
  if (runs === null) {
    return <p className="text-sm text-muted-foreground">Recent runs could not be loaded from GitHub.</p>;
  }
  if (runs.length === 0) {
    return <p className="text-sm text-muted-foreground">No start or stop runs yet.</p>;
  }
  return (
    <div className="space-y-1">
      <h3 className="text-sm font-medium">Recent runs</h3>
      <ul className="divide-y rounded border text-sm">
        {runs.map((r) => (
          <li key={r.url} className="flex flex-wrap justify-between gap-2 p-2">
            <span>
              {r.title}
              {r.scheduled && <span className="text-muted-foreground"> (scheduled)</span>}
            </span>
            <span className="text-muted-foreground">
              {outcome(r)} · {when(r.createdAt)} ·{" "}
              <a href={r.url} target="_blank" rel="noreferrer" className="underline">
                run
              </a>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
