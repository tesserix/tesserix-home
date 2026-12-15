// `@tesserix/web`'s barrel is "use client", so this file carries its own
// directive; it also holds the dialog, selection and notice state.
"use client";

import { createContext, useContext, useEffect, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Button, Callout, CalloutDescription, Input } from "@tesserix/web";

import { ConsoleDataTable, type BulkAction, type Column } from "@/components/kit/console-data-table";
import { DestructiveConfirmDialog } from "@/components/kit/destructive-confirm-dialog";
import { FilterBar, useUrlFilters, type FilterDescriptor } from "@/components/kit/filter-bar";
import type { SurfaceState } from "@/components/kit/surface-state";
import { SurfaceTabs } from "@/components/kit/surface-tabs";
// `import type` only — see `lib/delivery.ts`'s header.
import {
  DEFAULT_EMAIL_VIEW,
  DEFAULT_JOB_VIEW,
  EMAIL_VIEWS,
  JOB_VIEWS,
  type EmailSendRow,
  type JobRow,
} from "@/lib/delivery";
import { giveUpJobAction, retryJobAction, retryJobsAction, type BulkRetryRow } from "./actions";

export interface PageOf<T> {
  rows: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface DeliveryViewProps {
  jobs: PageOf<JobRow>;
  emails: PageOf<EmailSendRow>;
  jobsView: string;
  emailsView: string;
  jobsState: SurfaceState;
  emailsState: SurfaceState;
  /** mark8ly tenant id → store name; best-effort, so it may be empty. */
  storeNames?: Readonly<Record<string, string>>;
}

const StoreNames = createContext<Readonly<Record<string, string>>>({});

const JOB_FILTERS: FilterDescriptor[] = [
  {
    key: "jobs",
    label: "Show",
    type: "select",
    options: JOB_VIEWS.map((view) => ({ value: view.value, label: view.label })),
    defaultValue: DEFAULT_JOB_VIEW,
  },
];

const EMAIL_FILTERS: FilterDescriptor[] = [
  {
    key: "emails",
    label: "Show",
    type: "select",
    options: EMAIL_VIEWS.map((view) => ({ value: view.value, label: view.label })),
    defaultValue: DEFAULT_EMAIL_VIEW,
  },
];

// Changing a view re-shapes the list, so the page the operator was on means
// nothing afterwards.
const DROP_JOBS_PAGE = ["jobs_page"];
const DROP_EMAILS_PAGE = ["emails_page"];

const JOB_EMPTY: Record<string, string> = {
  "needs-attention": "No background jobs have failed.",
  stuck: "No background jobs are stuck.",
  "given-up": "Nobody has given up on a job.",
  all: "mark8ly has no background jobs to show.",
};

const EMAIL_EMPTY: Record<string, string> = {
  failed: "No emails have failed.",
  bounced: "No emails have bounced.",
  complained: "Nobody has complained about an email.",
  stuck: "No emails are stuck sending.",
  all: "mark8ly has no sent emails to show.",
};

function formatInstant(value: string): string {
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? value : at.toISOString().slice(0, 16).replace("T", " ");
}

/** A job can still be worked until it is delivered or given up. */
function isWorkable(job: JobRow): boolean {
  return job.status !== "published" && job.status !== "dead_lettered";
}

/**
 * The store, as the tenant id mark8ly sent. Plain text: the tenant directory
 * searches name, owner email and store slug, not ids, and has no per-tenant page.
 */
function StoreCell({ tenantId }: { tenantId: string | null }) {
  const names = useContext(StoreNames);
  if (!tenantId) return <span className="text-muted-foreground">—</span>;
  const name = names[tenantId];
  if (name) return <span title={tenantId}>{name}</span>;
  return (
    <span className="font-mono text-xs" title={tenantId}>
      {tenantId.slice(0, 8)}…
    </span>
  );
}

function usePageChange(key: string) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  return (page: number) => {
    const next = new URLSearchParams(searchParams.toString());
    if (page <= 1) next.delete(key);
    else next.set(key, String(page));
    const query = next.toString();
    router.replace(query ? `${pathname}?${query}` : pathname);
  };
}

interface Notice {
  tone: "ok" | "warn";
  text: string;
}

function JobsPanel({ jobs, view, state }: { jobs: PageOf<JobRow>; view: string; state: SurfaceState }) {
  const { set, clear } = useUrlFilters(JOB_FILTERS, DROP_JOBS_PAGE);
  const onPageChange = usePageChange("jobs_page");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<Notice | null>(null);
  const [bulk, setBulk] = useState<BulkRetryRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [giveUp, setGiveUp] = useState<JobRow | null>(null);
  const [reason, setReason] = useState("");
  const [giveUpError, setGiveUpError] = useState<string | null>(null);
  const [skipped, setSkipped] = useState(0);
  // A selection belongs to the rows it was made on: a new filter, page or refresh starts empty,
  // so the bulk bar never acts on rows the operator can no longer see.
  useEffect(() => setSelected(new Set()), [jobs.rows]);

  async function retry(job: JobRow) {
    setBusy(true);
    setBulk(null);
    const result = await retryJobAction(job.id);
    setBusy(false);
    setNotice(
      result.ok
        ? { tone: "ok", text: `${job.event_type} is queued for another try.` }
        : { tone: "warn", text: result.message },
    );
  }

  async function confirmGiveUp() {
    if (!giveUp) return;
    setBusy(true);
    setGiveUpError(null);
    const result = await giveUpJobAction(giveUp.id, reason);
    setBusy(false);
    if (!result.ok) {
      setGiveUpError(result.message);
      return;
    }
    setNotice({ tone: "ok", text: `Gave up on ${giveUp.event_type}.` });
    setGiveUp(null);
    setReason("");
  }

  const bulkActions: BulkAction[] = [
    {
      id: "retry",
      label: "Retry selected",
      async run(ids) {
        setNotice(null);
        // Only jobs that can still be worked: retrying a given-up job would undo the give-up
        // (mark8ly clears its reason) and a delivered one is refused anyway.
        const workable = new Set(jobs.rows.filter(isWorkable).map((row) => row.id));
        const retryable = ids.filter((id) => workable.has(id));
        setSkipped(ids.length - retryable.length);
        if (retryable.length === 0) {
          setBulk([]);
          return;
        }
        const result = await retryJobsAction(retryable);
        // Thrown so the table keeps the selection and shows it inline: nothing
        // was retried, and clearing the rows would imply it was.
        if (!result.ok) throw new Error(result.message);
        setBulk(result.results);
      },
    },
  ];

  const columns: Column<JobRow>[] = [
    {
      key: "job",
      header: "Job",
      cell: (row) => (
        <div className="min-w-0">
          <p className="font-medium">{row.event_type}</p>
          <p className="text-xs text-muted-foreground">
            {row.aggregate} {row.aggregate_id}
          </p>
        </div>
      ),
    },
    {
      key: "status",
      header: "Status",
      cell: (row) => (
        <div className="min-w-0">
          <p>{row.status}</p>
          {row.dead_letter_reason ? (
            <p className="text-xs text-muted-foreground">Given up: {row.dead_letter_reason}</p>
          ) : null}
        </div>
      ),
    },
    { key: "store", header: "Store", cell: (row) => <StoreCell tenantId={row.tenant_id} /> },
    {
      key: "error",
      header: "Error",
      cell: (row) =>
        row.error ? (
          <span className="text-sm text-destructive">{row.error}</span>
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      key: "created",
      header: "Created",
      cell: (row) => (
        <span className="whitespace-nowrap tabular-nums text-sm text-muted-foreground">
          {formatInstant(row.created_at)}
        </span>
      ),
    },
    {
      key: "actions",
      header: "Actions",
      cell: (row) =>
        isWorkable(row) ? (
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              aria-label={`Retry ${row.id}`}
              onClick={() => void retry(row)}
            >
              Retry
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              aria-label={`Give up ${row.id}`}
              onClick={() => {
                setGiveUp(row);
                setReason("");
                setGiveUpError(null);
              }}
            >
              Give up
            </Button>
          </div>
        ) : null,
    },
  ];

  const bulkFailed = bulk?.filter((row) => !row.ok) ?? [];

  return (
    <div className="space-y-4">
      <FilterBar
        descriptors={JOB_FILTERS}
        values={view === DEFAULT_JOB_VIEW ? {} : { jobs: view }}
        onChange={set}
        onClear={clear}
      />

      {notice ? (
        <Callout variant={notice.tone === "ok" ? "info" : "warning"} role="status">
          <CalloutDescription>{notice.text}</CalloutDescription>
        </Callout>
      ) : null}

      {bulk ? (
        <Callout variant={bulkFailed.length > 0 ? "warning" : "info"} role="status">
          <CalloutDescription>
            {bulk.length - bulkFailed.length} queued for another try, {bulkFailed.length} not retried.
            {skipped > 0 ? ` ${skipped} skipped: already delivered or given up.` : ""}
          </CalloutDescription>
          {bulkFailed.length > 0 ? (
            <ul className="mt-1 list-disc pl-5 text-sm">
              {bulkFailed.map((row) => (
                <li key={row.id}>{`${row.id} — ${row.message ?? "Could not retry"}`}</li>
              ))}
            </ul>
          ) : null}
        </Callout>
      ) : null}

      <ConsoleDataTable
        columns={columns}
        rows={jobs.rows}
        rowKey={(row) => row.id}
        rowLabel={(row) => `${row.event_type} ${row.aggregate_id}`}
        label="Background jobs"
        total={jobs.total}
        page={jobs.page}
        pageSize={jobs.pageSize}
        onPageChange={onPageChange}
        state={state}
        emptyMessage={JOB_EMPTY[view] ?? JOB_EMPTY.all!}
        selection={{ selected, onChange: setSelected }}
        bulkActions={bulkActions}
        onClearFilters={clear}
      />

      <DestructiveConfirmDialog
        open={giveUp !== null}
        onOpenChange={(open) => {
          if (!open) setGiveUp(null);
        }}
        title="Give up on this job?"
        description="mark8ly stops retrying it and keeps your reason with the job. It will not be delivered."
        confirmLabel="Give up on this job"
        confirmId="give-up-confirm"
        loading={busy}
        confirmDisabled={reason.trim().length === 0 || reason.trim().length > 500}
        onConfirm={() => void confirmGiveUp()}
      >
        <div className="space-y-2">
          <label htmlFor="give-up-reason" className="text-sm font-medium">
            Reason
          </label>
          <Input
            id="give-up-reason"
            value={reason}
            maxLength={500}
            onChange={(event) => setReason(event.target.value)}
          />
          {giveUpError ? (
            <p role="alert" className="text-sm text-destructive">
              {giveUpError}
            </p>
          ) : null}
        </div>
      </DestructiveConfirmDialog>
    </div>
  );
}

const EMAIL_COLUMNS: Column<EmailSendRow>[] = [
  {
    key: "recipient",
    header: "Recipient",
    cell: (row) => <span className="font-medium">{row.recipient}</span>,
  },
  { key: "kind", header: "Kind", cell: (row) => <span>{row.kind}</span> },
  { key: "status", header: "Status", cell: (row) => <span>{row.status}</span> },
  { key: "store", header: "Store", cell: (row) => <StoreCell tenantId={row.tenant_id} /> },
  {
    key: "error",
    header: "Error",
    cell: (row) =>
      row.error ? (
        <span className="text-sm text-destructive">{row.error}</span>
      ) : (
        <span className="text-muted-foreground">—</span>
      ),
  },
  {
    key: "created",
    header: "Created",
    cell: (row) => (
      <span className="whitespace-nowrap tabular-nums text-sm text-muted-foreground">
        {formatInstant(row.created_at)}
      </span>
    ),
  },
];

function EmailsPanel({
  emails,
  view,
  state,
}: {
  emails: PageOf<EmailSendRow>;
  view: string;
  state: SurfaceState;
}) {
  const { set, clear } = useUrlFilters(EMAIL_FILTERS, DROP_EMAILS_PAGE);
  const onPageChange = usePageChange("emails_page");
  return (
    <div className="space-y-4">
      <FilterBar
        descriptors={EMAIL_FILTERS}
        values={view === DEFAULT_EMAIL_VIEW ? {} : { emails: view }}
        onChange={set}
        onClear={clear}
      />
      <ConsoleDataTable
        columns={EMAIL_COLUMNS}
        rows={emails.rows}
        rowKey={(row) => row.id}
        rowLabel={(row) => row.kind}
        label="Emails"
        total={emails.total}
        page={emails.page}
        pageSize={emails.pageSize}
        onPageChange={onPageChange}
        state={state}
        emptyMessage={EMAIL_EMPTY[view] ?? EMAIL_EMPTY.all!}
        onClearFilters={clear}
      />
    </div>
  );
}

export function DeliveryView({
  jobs,
  emails,
  jobsView,
  emailsView,
  jobsState,
  emailsState,
  storeNames = {},
}: DeliveryViewProps) {
  return (
    <StoreNames.Provider value={storeNames}>
    <SurfaceTabs
      label="Delivery views"
      tabs={[
        {
          id: "jobs",
          label: "Background jobs",
          content: <JobsPanel jobs={jobs} view={jobsView} state={jobsState} />,
        },
        {
          id: "emails",
          label: "Emails",
          content: <EmailsPanel emails={emails} view={emailsView} state={emailsState} />,
        },
      ]}
    />
    </StoreNames.Provider>
  );
}
