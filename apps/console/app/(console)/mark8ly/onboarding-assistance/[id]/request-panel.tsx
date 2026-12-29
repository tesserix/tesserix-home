"use client";

import { useId, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Callout, CalloutDescription, Combobox, Textarea } from "@tesserix/web";
import { formatUSD, formatWhen, nextStatuses, queuePath, statusLabel, type QueueEnvironment, type RequestDetail } from "@/lib/onboarding-requests";
import { FileArchive, ChevronDown, LockKeyhole, UserRound } from "lucide-react";
import type { Assignee } from "@/lib/onboarding-assignees";
import { saveArchive } from "./archive";
import { changeRequestStatus, getArchiveChunk, getDownloadLink, grantAIRuns } from "../actions";

const bytes = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const when = formatWhen;

export function RequestPanel({ environment, detail, canRespond, staff = [] }: { environment: QueueEnvironment; detail: RequestDetail; canRespond: boolean; staff?: readonly Assignee[] }) {
  const router = useRouter();
  const [busy, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState(detail.staffNote);
  const noteId = useId();
  const options = staff.map(({ email, name }, index) => ({
    value: email,
    label: (name || email) + (index === 0 ? " (you)" : ""),
    description: name ? email : undefined,
    icon: <UserRound aria-hidden className="size-4" />,
  }));
  const [assignee, setAssignee] = useState(detail.assignee || staff[0]?.email || "");
  const selected = options.find((option) => option.value === assignee);
  const open = !detail.accessRevoked && !detail.filesArchived && !detail.filesDeleted;

  const files = detail.files.filter(f => f.uploaded);
  const [controller, setController] = useState<AbortController | null>(null);
  const [progress, setProgress] = useState(0);
  const [zipError, setZipError] = useState("");
  const pending = busy || !!controller;

  async function downloadAll() {
    const task = new AbortController();
    setController(task);
    setProgress(0);
    setZipError("");
    setError(null);
    let failure = "Could not create the ZIP. Try again or download files individually.";
    try {
      await saveArchive(`${detail.storeSlug}-setup.zip`, files, async (id, offset, size) => {
        task.signal.throwIfAborted();
        const result = await getArchiveChunk(environment, detail.id, id, offset, size);
        if (!result.ok) {
          failure = result.message;
          throw new Error(failure);
        }
        return Uint8Array.from(atob(result.value), char => char.charCodeAt(0));
      }, setProgress, task.signal);
    } catch (cause) {
      if (!task.signal.aborted && !(cause instanceof DOMException && cause.name === "AbortError")) setZipError(failure);
    } finally {
      setController(null);
    }
  }

  const download = (fileId: string) => {
    setError(null);
    start(async () => {
      const r = await getDownloadLink(environment, detail.id, fileId);
      if (!r.ok) return setError(r.message);
      window.open(r.value.url, "_blank", "noopener,noreferrer");
    });
  };

  const grant = () => {
    setError(null);
    start(async () => {
      const r = await grantAIRuns(environment, detail.id);
      if (!r.ok) setError(r.message);
      router.refresh();
    });
  };

  const move = (status: string) => {
    setError(null);
    start(async () => {
      const r = await changeRequestStatus(environment, detail.id, status, note, assignee);
      if (!r.ok) {
        setError(r.message);
        return router.refresh();
      }
      if (status === "ready_for_review") return router.push(queuePath(environment));
      router.refresh();
    });
  };

  return (
    <div className="space-y-6">
      {error && <Callout><CalloutDescription role="alert">{error}</CalloutDescription></Callout>}

      <section className="rounded border p-4 text-sm">
        <h2 className="font-medium">Merchant</h2>
        <dl className="mt-2 grid grid-cols-2 gap-x-6 gap-y-1">
          <dt className="text-muted-foreground">Request ID</dt><dd className="break-all font-mono text-xs">{detail.id}</dd>
          <dt className="text-muted-foreground">Tenant</dt><dd className="font-mono text-xs">{detail.tenantId}</dd>
          <dt className="text-muted-foreground">Requested</dt><dd>{when(detail.requestedAt)}</dd>
          <dt className="text-muted-foreground">Consent to access files</dt><dd>{detail.consentAt ? `Given ${when(detail.consentAt)}` : "Not recorded"}</dd>
          <dt className="text-muted-foreground">Template version</dt><dd>{detail.templateVersion || "—"}</dd>
          {detail.aiUsage && (
            <>
              <dt className="text-muted-foreground">AI cost (estimate)</dt>
              <dd>{formatUSD(detail.aiUsage.usd)} · {detail.aiUsage.calls} calls · {detail.aiUsage.inputTokens.toLocaleString("en")} in / {detail.aiUsage.outputTokens.toLocaleString("en")} out tokens</dd>
            </>
          )}
          {detail.aiRunsLeft !== null && (
            <>
              <dt className="text-muted-foreground">AI setups left</dt>
              <dd className="flex items-center gap-3">
                {detail.aiRunsLeft}
                {canRespond && <Button size="sm" variant="outline" disabled={busy} onClick={grant}>Give 3 more AI runs</Button>}
              </dd>
            </>
          )}
          <dt className="text-muted-foreground">Slack alert</dt><dd>{detail.slackNotified ? "Sent" : "Not sent — rely on this queue"}</dd>
        </dl>
        {detail.merchantNote && <p className="mt-3 whitespace-pre-wrap">{detail.merchantNote}</p>}
      </section>

      <section className="rounded border p-4 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="font-medium">Files</h2>
          {open && canRespond && files.length > 0 && (
            <div className="flex flex-wrap items-center gap-3">
              <span role="status" className="text-xs text-muted-foreground tabular-nums">
                {controller ? (progress ? `Preparing file ${progress} of ${files.length}` : "Preparing ZIP…")
                  : `${files.length} ${files.length === 1 ? "file" : "files"} · ${bytes(files.reduce((sum, f) => sum + f.sizeBytes, 0))}`}
              </span>
              {controller ? (
                <Button size="sm" variant="outline" onClick={() => controller.abort()}>Cancel</Button>
              ) : (
                <Button size="sm" disabled={pending} onClick={downloadAll}>
                  <FileArchive aria-hidden className="size-4" /> Download all (.zip)
                </Button>
              )}
            </div>
          )}
        </div>
        {zipError && <p role="alert" className="mt-2 text-destructive">{zipError}</p>}
        {!open ? (
          <p className="mt-2 text-muted-foreground">
            {detail.filesDeleted
              ? "The merchant's files have been permanently deleted."
              : detail.accessRevoked
                ? "Setup is complete, so access to the merchant's files ended automatically. They are retained for 30 days, archived for 30 more, then deleted."
                : "The files are archived and no longer available."}
          </p>
        ) : (
          <ul className="mt-2 divide-y">
            {files.map((f) => (
              <li key={f.id} className="flex items-center justify-between gap-3 py-2">
                <span className="truncate">{f.relativePath} <span className="text-muted-foreground">· {bytes(f.sizeBytes)}</span></span>
                <Button size="sm" variant="outline" disabled={!canRespond || pending} onClick={() => download(f.id)}>Download</Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {(detail.changeRequests.length > 0 || detail.status === "ready_for_review") && (
        <section className="rounded border p-4 text-sm">
          <h2 className="font-medium">Owner review</h2>
          {detail.status === "ready_for_review" && (
            <p className="mt-2">Waiting for the owner to approve or ask for changes. Sent {when(detail.reviewRequestedAt)}; approves automatically on {when(detail.autoApproveAt)}.</p>
          )}
          <p className="mt-2 text-muted-foreground">{detail.changeRoundsUsed} of {detail.changeRoundsAllowed} change requests used</p>
          <ol className="mt-2 space-y-2">
            {detail.changeRequests.map((c, i) => (
              <li key={i}>
                <span className="text-xs text-muted-foreground">Round {i + 1} · {when(c.at)}</span>
                <p className="whitespace-pre-wrap">{c.note}</p>
              </li>
            ))}
          </ol>
        </section>
      )}

      {(!canRespond || nextStatuses(detail.status).length === 0) ? (
        <section className="space-y-2 rounded-lg border p-5 text-sm">
          <h2 className="font-medium">Assignee</h2>
          <p className="break-words">{detail.assignee || "Unassigned"}</p>
          <h3 className="font-medium">Internal note</h3>
          <p className="whitespace-pre-wrap break-words">{detail.staffNote || "No note yet"}</p>
        </section>
      ) : (
        <section className="space-y-5 rounded-xl border bg-card p-5 text-sm">
          <h2 className="font-semibold">Workflow</h2>
          <div className="grid gap-5 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <div className="min-w-0 space-y-2">
              <span className="font-medium">Assignee</span>
              <div className="relative">
                <Combobox
                  aria-label="Assignee"
                  className="[&_input]:pr-9"
                  options={options}
                  value={assignee}
                  onValueChange={setAssignee}
                  placeholder="Select a responder"
                  searchPlaceholder="Search by name or email"
                  emptyText="No matching responders"
                  disabled={pending}
                />
                <ChevronDown aria-hidden className="pointer-events-none absolute right-3 top-3.5 size-4 text-muted-foreground" />
              </div>
              <p className="break-words text-xs text-muted-foreground">
                {selected ? selected.description || "Signed-in responder" : assignee
                  ? `${assignee} is unavailable. Select a signed-in responder.`
                  : "Select a signed-in responder."}
              </p>
            </div>
            <div className="min-w-0 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={noteId} className="font-medium">Internal note</label>
                <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                  <LockKeyhole aria-hidden className="size-3" /> Staff only
                </span>
              </div>
              <Textarea
                id={noteId}
                value={note}
                maxLength={2000}
                disabled={pending}
                onChange={(event) => setNote(event.target.value)}
                rows={4}
                placeholder="What did you check? What still needs attention?"
                className="min-h-28 resize-y rounded-lg bg-background p-3 leading-6"
                aria-describedby={noteId + "-hint"}
              />
              <div id={noteId + "-hint"} className="flex justify-between gap-3 text-xs text-muted-foreground">
                <span>Changes save when you update the status.</span>
                <span className="shrink-0 tabular-nums">{note.length} / 2,000</span>
              </div>
            </div>
          </div>
          <div className="flex flex-wrap gap-2 border-t pt-4">
            {nextStatuses(detail.status).map((s) => (
              <Button key={s} disabled={!selected || pending} variant={s === "ready_for_review" ? "default" : "outline"} onClick={() => move(s)}>
                {s === "ready_for_review" ? "Send for review" : s === "in_progress" && detail.status === "requested" ? "Accept request" : `Move to ${statusLabel(s).toLowerCase()}`}
              </Button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">Sending for review emails the owner. File access ends on approval or after seven days.</p>
        </section>
      )}
    </div>
  );
}
