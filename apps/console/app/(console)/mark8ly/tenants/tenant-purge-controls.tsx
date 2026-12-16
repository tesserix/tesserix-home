"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Button,
  Callout,
  CalloutDescription,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
} from "@tesserix/web";
import {
  ERASURE_REQUEST,
  MAX_PURGE_REASON,
  PURGE_REASON_CODES,
  isPurgeable,
  type StorePurgePreview,
} from "@/lib/tenant-purge";
import type { EstateTenant } from "@/lib/tenants";
import { previewStorePurgeAction, purgeStoreAction } from "./actions";

/**
 * "Delete store…" on a suspended row (#722): preview, reason, typed name.
 *
 * Shown only for a suspended tenant and a session holding `hard-delete`. Both
 * are re-checked server-side; this only decides what an operator is offered.
 */

// Reached only when the server action call itself rejects.
const NOT_CONFIRMED =
  "The deletion could not be confirmed. Reload the preview to see the store's current state before trying again.";

type Step = "preview" | "reason" | "confirm";

export interface TenantPurgeActionProps {
  tenant: EstateTenant;
  /** Whether the session holds `hard-delete` (the page reads it). */
  canHardDelete: boolean;
  /** Shows an outcome above the table: this row unmounts once the refresh
   *  drops the deleted store, so the notice cannot live here. */
  onNotice: (message: string) => void;
  /** Injected for tests; default to the real server actions. */
  onPreview?: typeof previewStorePurgeAction;
  onPurge?: typeof purgeStoreAction;
}

function rows(n: number): string {
  return `${n.toLocaleString("en-GB")} ${n === 1 ? "row" : "rows"}`;
}

export function TenantPurgeAction({
  tenant,
  canHardDelete,
  onNotice,
  onPreview = previewStorePurgeAction,
  onPurge = purgeStoreAction,
}: TenantPurgeActionProps) {
  const router = useRouter();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>("preview");
  const [preview, setPreview] = useState<StorePurgePreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [reasonCode, setReasonCode] = useState("");
  const [reason, setReason] = useState("");
  const [typed, setTyped] = useState("");
  // Disables the delete button, so a double click sends one request; a retry
  // after success is refused server-side as already deleted.
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!canHardDelete || !isPurgeable(tenant.status)) return null;

  const loadPreview = async (message: string | null) => {
    setStep("preview");
    setPreview(null);
    setTyped("");
    setError(message);
    setLoading(true);
    try {
      const result = await onPreview(tenant.id);
      if (result.ok) {
        setPreview(result.preview);
      } else {
        setError(result.message);
        if (result.gone) router.refresh();
      }
    } catch {
      setError(NOT_CONFIRMED);
    } finally {
      setLoading(false);
    }
  };

  const start = () => {
    setReasonCode("");
    setReason("");
    setOpen(true);
    void loadPreview(null);
  };

  const finish = (message: string) => {
    onNotice(message);
    setOpen(false);
    router.refresh();
  };

  const submit = async () => {
    if (!preview) return;
    setPending(true);
    setError(null);
    try {
      const result = await onPurge({
        tenantId: tenant.id,
        // The preview's slugs, never anything the operator typed.
        storeSlugs: preview.storeSlugs,
        reasonCode,
        reason: reasonCode === ERASURE_REQUEST ? "" : reason,
      });
      if (result.ok) {
        const what =
          result.totalRows === null
            ? `Deleted ${preview.tenantName}.`
            : `Deleted ${preview.tenantName}: ${rows(result.totalRows)}.`;
        finish(result.warning ? `${what} ${result.warning}` : what);
      } else if (result.kind === "gone") {
        finish(`${preview.tenantName} was already deleted.`);
      } else if (result.kind === "unconfirmed") {
        finish(result.message);
      } else if (result.kind === "stale") {
        await loadPreview(result.message);
      } else {
        setError(result.message);
      }
    } catch {
      setError(NOT_CONFIRMED);
    } finally {
      setPending(false);
    }
  };

  const suspended = preview !== null && isPurgeable(preview.status);
  const withRows = preview?.tables.filter((t) => t.rows > 0) ?? [];
  const erasure = reasonCode === ERASURE_REQUEST;

  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        type="button"
        variant="destructive"
        size="sm"
        aria-label={`Delete store ${tenant.name}`}
        onClick={start}
      >
        Delete store…
      </Button>

      <Dialog open={open} onOpenChange={(next) => (pending ? undefined : setOpen(next))}>
        <DialogContent className="sm:max-w-[520px]">
          <DialogHeader>
            <DialogTitle>Delete {tenant.name}?</DialogTitle>
            <DialogDescription>
              This permanently deletes the store and everything in it. This cannot be undone.
            </DialogDescription>
          </DialogHeader>

          {error ? (
            <Callout role="alert" variant="destructive">
              <CalloutDescription>{error}</CalloutDescription>
            </Callout>
          ) : null}

          {step === "preview" ? (
            loading ? (
              <p className="text-sm text-muted-foreground">Reading what would be deleted…</p>
            ) : preview ? (
              <div className="flex flex-col gap-3 text-sm">
                {!suspended ? (
                  <Callout variant="warning">
                    <CalloutDescription>
                      Only a suspended store can be deleted. mark8ly reports {preview.tenantName} as{" "}
                      {preview.status}.
                    </CalloutDescription>
                  </Callout>
                ) : null}
                <div>
                  <p className="font-medium">{preview.tenantName}</p>
                  {preview.storeSlugs.length > 0 ? (
                    <ul className="mt-1 flex flex-wrap gap-2 font-mono text-xs">
                      {preview.storeSlugs.map((slug) => (
                        <li key={slug}>{slug}</li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-muted-foreground">No stores.</p>
                  )}
                </div>
                {withRows.length > 0 ? (
                  <ul aria-label="Rows deleted per table" className="flex flex-col gap-0.5 text-xs">
                    {withRows.map((t) => (
                      <li key={t.table} className="flex justify-between gap-4">
                        <span className="font-mono">{t.table}</span>
                        <span className="tabular-nums">{t.rows.toLocaleString("en-GB")}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <p className="font-medium">{rows(preview.totalRows)} in total. This cannot be undone.</p>
                <p className="text-xs text-muted-foreground">
                  mark8ly keeps only the records the law requires (its billing archive and attestations).
                </p>
              </div>
            ) : null
          ) : null}

          {step === "reason" ? (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${id}-reason-code`}>Reason</Label>
                <Select
                  value={reasonCode}
                  onValueChange={(code) => {
                    setReasonCode(code);
                    if (code === ERASURE_REQUEST) setReason("");
                  }}
                >
                  <SelectTrigger id={`${id}-reason-code`} className="w-full">
                    <SelectValue placeholder="Choose a reason…" />
                  </SelectTrigger>
                  <SelectContent>
                    {PURGE_REASON_CODES.map((c) => (
                      <SelectItem key={c.code} value={c.code}>
                        {c.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${id}-reason`}>Notes (optional)</Label>
                <Textarea
                  id={`${id}-reason`}
                  value={reason}
                  rows={3}
                  maxLength={MAX_PURGE_REASON}
                  disabled={erasure}
                  aria-describedby={erasure ? `${id}-erasure` : undefined}
                  placeholder={erasure ? "" : "Anything the next operator should know."}
                  onChange={(event) => setReason(event.target.value)}
                />
                {erasure ? (
                  <span id={`${id}-erasure`} className="text-xs text-muted-foreground">
                    Free text is not kept for erasure requests, so there is nothing to add here.
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}

          {step === "confirm" && preview ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-typed`}>
                Type <code className="whitespace-pre rounded bg-muted px-1 font-mono">{preview.tenantName}</code>{" "}
                to confirm
              </Label>
              <Input
                id={`${id}-typed`}
                value={typed}
                autoComplete="off"
                disabled={pending}
                onChange={(event) => setTyped(event.target.value)}
              />
            </div>
          ) : null}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            {step === "preview" && suspended ? (
              <Button type="button" onClick={() => setStep("reason")}>
                Continue
              </Button>
            ) : null}
            {step === "reason" ? (
              <Button type="button" disabled={reasonCode === ""} onClick={() => setStep("confirm")}>
                Continue
              </Button>
            ) : null}
            {step === "confirm" && preview ? (
              <Button
                type="button"
                variant="destructive"
                disabled={pending || typed.length === 0 || typed !== preview.tenantName}
                onClick={() => void submit()}
              >
                {pending ? "Deleting…" : "Delete store permanently"}
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
