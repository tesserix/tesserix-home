"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button, Callout, CalloutDescription, Textarea } from "@tesserix/web";
import { formatWhen, nextStatuses, queuePath, statusLabel, type QueueEnvironment, type RequestDetail } from "@/lib/onboarding-requests";
import { changeRequestStatus, getDownloadLink } from "../actions";

const bytes = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const when = formatWhen;

export function RequestPanel({ environment, detail, canRespond }: { environment: QueueEnvironment; detail: RequestDetail; canRespond: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState(detail.staffNote);
  const [assignee, setAssignee] = useState(detail.assignee);
  const open = !detail.accessRevoked && !detail.filesArchived && !detail.filesDeleted;

  const download = (fileId: string) => {
    setError(null);
    start(async () => {
      const r = await getDownloadLink(environment, detail.id, fileId);
      if (!r.ok) return setError(r.message);
      window.open(r.value.url, "_blank", "noopener,noreferrer");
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
          <dt className="text-muted-foreground">Slack alert</dt><dd>{detail.slackNotified ? "Sent" : "Not sent — rely on this queue"}</dd>
        </dl>
        {detail.merchantNote && <p className="mt-3 whitespace-pre-wrap">{detail.merchantNote}</p>}
      </section>

      <section className="rounded border p-4 text-sm">
        <h2 className="font-medium">Files</h2>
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
            {detail.files.filter((f) => f.uploaded).map((f) => (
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

      {nextStatuses(detail.status).length > 0 && (
        <section className="space-y-3 rounded border p-4 text-sm">
          <h2 className="font-medium">Workflow</h2>
          <label className="block">
            <span className="text-muted-foreground">Assignee</span>
            <input value={assignee} maxLength={200} onChange={(e) => setAssignee(e.target.value)} className="mt-1 w-full rounded border p-2" />
          </label>
          <label className="block">
            <span className="text-muted-foreground">Internal note</span>
            <Textarea value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} rows={3} />
          </label>
          <div className="flex gap-2">
            {nextStatuses(detail.status).map((s) => (
              <Button key={s} disabled={!canRespond || pending} variant={s === "ready_for_review" ? "default" : "outline"} onClick={() => move(s)}>
                {s === "ready_for_review" ? "Send for review" : s === "in_progress" && detail.status === "requested" ? "Accept request" : `Move to ${statusLabel(s).toLowerCase()}`}
              </Button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">The owner is emailed to approve or request changes. File access ends when they approve, or automatically 7 days after you send it.</p>
        </section>
      )}
    </div>
  );
}
