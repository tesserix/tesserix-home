"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, Input } from "@tesserix/web";
import { DestructiveConfirmDialog } from "@/components/kit/destructive-confirm-dialog";
import { cutAiAction, restoreAiAction } from "./actions";

/** What a row's switch button needs: plain data, so the server view can pass it. */
export interface SwitchTarget {
  readonly appId: string;
  readonly gatewayActor: string | null;
  readonly production: boolean;
  readonly cut: boolean;
  /** The app has an AI cap; restoring may need allow over cap (the server decides). */
  readonly capped: boolean;
}

/** Cut AI… or Restore AI… for one app, with its confirm dialog. */
export function SwitchControl({ target }: { readonly target: SwitchTarget }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState("");
  const [allowOverCap, setAllowOverCap] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!target.gatewayActor) return <span className="text-[12px] text-muted-foreground">no AI caller</span>;

  const restoring = target.cut;
  const verb = restoring ? "Restore AI" : "Cut AI";
  const id = `switch-${target.appId}`;
  const ready = reason.trim().length >= 10 && (!target.production || confirm.trim() === target.appId);

  async function submit() {
    setBusy(true);
    setError(null);
    const input = { appId: target.appId, reason, confirm };
    const result = restoring ? await restoreAiAction({ ...input, allowOverCap }) : await cutAiAction(input);
    setBusy(false);
    if (!result.ok) return setError(result.message);
    setOpen(false);
    setReason("");
    setConfirm("");
    router.refresh();
  }

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        {verb}…
      </Button>
      <DestructiveConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={`${verb} for ${target.appId}?`}
        description={
          restoring
            ? `Unblock ${target.gatewayActor} at the AI gateway; its calls work again within a minute.`
            : `Block ${target.gatewayActor} at the AI gateway; its calls get 403 within a minute.`
        }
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
          {restoring && target.capped ? (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={allowOverCap} onChange={(e) => setAllowOverCap(e.target.checked)} />
              Allow over cap this month
            </label>
          ) : null}
          <p id={`${id}-status`} role="status" className="text-[13px] text-destructive">
            {error}
          </p>
        </div>
      </DestructiveConfirmDialog>
    </>
  );
}
