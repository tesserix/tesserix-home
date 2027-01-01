"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input } from "@tesserix/web";
import { DestructiveConfirmDialog } from "@/components/kit/destructive-confirm-dialog";
import {
  cutAiAction,
  freezeAction,
  offlineAction,
  restoreAiAction,
  restoreAllAction,
  restoreOfflineAction,
  resumeSpendAction,
  stopSpendAction,
} from "./actions";

/** What a row's switch button needs: plain data, so the server view can pass it. */
export type SwitchTarget = {
  readonly appId: string;
  readonly production: boolean;
  /** This switch is on for the app, so the control restores it. */
  readonly active: boolean;
} & (
  | {
      readonly kind: "cut-ai";
      readonly gatewayActor: string | null;
      /** The app has an AI cap; restoring may need allow over cap (the server decides). */
      readonly capped: boolean;
    }
  | {
      /** Stop spend and Full freeze (Stop spend, then Cut AI); a freeze is never `active`. */
      readonly kind: "offline" | "stop-spend" | "freeze";
      /** What the switch does for this app (its driver's description); null = not wired. */
      readonly description: string | null;
    }
  | {
      /** Undo every active switch; offered only while one is on, never `active`. */
      readonly kind: "restore-all";
      /** AI is cut on a capped app, so the AI restore may need allow over cap. */
      readonly capped: boolean;
    }
);

const LABELS = {
  "cut-ai": { apply: "Cut AI", restore: "Restore AI" },
  offline: { apply: "Take offline", restore: "Bring back online" },
  "stop-spend": { apply: "Stop spend", restore: "Resume spend" },
  freeze: { apply: "Full freeze", restore: "Full freeze" },
  "restore-all": { apply: "Restore everything", restore: "Restore everything" },
} as const;

const ACTIONS = {
  "cut-ai": { apply: cutAiAction, restore: restoreAiAction },
  offline: { apply: offlineAction, restore: restoreOfflineAction },
  "stop-spend": { apply: stopSpendAction, restore: resumeSpendAction },
  freeze: { apply: freezeAction, restore: freezeAction },
  "restore-all": { apply: restoreAllAction, restore: restoreAllAction },
} as const;

/** One switch for one app: its button and confirm dialog. */
export function SwitchControl({ target }: { readonly target: SwitchTarget }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState("");
  const [allowOverCap, setAllowOverCap] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  if (target.kind === "cut-ai" && !target.gatewayActor) {
    return <span className="text-[12px] text-muted-foreground">no AI caller</span>;
  }
  if (target.kind === "offline" && !target.description) {
    return <span className="text-[12px] text-muted-foreground">Offline not wired</span>;
  }
  if (target.kind === "stop-spend" && !target.description) {
    return <span className="text-[12px] text-muted-foreground">Stop spend not wired</span>;
  }
  if (target.kind === "freeze" && !target.description) return null;

  const restoring = target.active;
  const verb = restoring ? LABELS[target.kind].restore : LABELS[target.kind].apply;
  const id = `switch-${target.kind}-${target.appId}`;
  const ready = reason.trim().length >= 10 && (!target.production || confirm.trim() === target.appId);
  const description = (() => {
    switch (target.kind) {
      case "cut-ai":
        return restoring
          ? `Unblock ${target.gatewayActor} at the AI gateway; its calls work again within a minute.`
          : `Block ${target.gatewayActor} at the AI gateway; its calls get 403 within a minute.`;
      case "offline":
        return restoring ? `Undo: ${target.description}.` : `${target.description}. Nothing is stopped or deleted.`;
      case "stop-spend":
        return restoring
          ? "Put back what Stop spend saved. The app stays offline until you bring it back online."
          : `${target.description}. Data is kept.`;
      case "freeze":
        return `${target.description}, and cut AI. Data is kept.`;
      case "restore-all":
        return "Undo every switch on this app: Cut AI, then Stop spend, then Offline. Stops at the first that fails.";
    }
  })();
  const overCapBox = (target.kind === "cut-ai" && restoring && target.capped) || (target.kind === "restore-all" && target.capped);

  async function submit() {
    setBusy(true);
    setMessage(null);
    const input = { appId: target.appId, reason, confirm };
    const result = await ACTIONS[target.kind][restoring ? "restore" : "apply"]({
      ...input,
      allowOverCap,
    });
    setBusy(false);
    if (!result.ok) return setMessage(result.message);
    setReason("");
    setConfirm("");
    setAllowOverCap(false);
    router.refresh();
    // A notice (maintenance changed since, a step that failed) is worth reading before the dialog goes.
    if (result.notice) return setMessage(result.notice);
    setOpen(false);
  }

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          setMessage(null);
          setOpen(true);
        }}
      >
        {verb}…
      </Button>
      <DestructiveConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={`${verb} for ${target.appId}?`}
        description={description}
        confirmLabel={verb}
        confirmId={`${id}-confirm`}
        statusId={`${id}-status`}
        loading={busy}
        confirmDisabled={!ready}
        onConfirm={() => void submit()}
      >
        <div className="space-y-3">
          <div className="space-y-2">
            <label htmlFor={`${id}-reason`} className="text-sm font-medium">
              Reason
            </label>
            <Input id={`${id}-reason`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
          </div>
          {target.production ? (
            <div className="space-y-2">
              <label htmlFor={`${id}-confirm-id`} className="text-sm font-medium">
                Type {target.appId} to confirm
              </label>
              <Input id={`${id}-confirm-id`} value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" />
            </div>
          ) : null}
          {overCapBox ? (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={allowOverCap} onChange={(e) => setAllowOverCap(e.target.checked)} />
              Allow over cap this month
            </label>
          ) : null}
          <p id={`${id}-status`} role="status" className="text-[13px]">
            {message}
          </p>
        </div>
      </DestructiveConfirmDialog>
    </>
  );
}
