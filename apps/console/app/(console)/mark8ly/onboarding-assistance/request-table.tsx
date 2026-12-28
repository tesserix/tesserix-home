"use client";

import Link from "next/link";
import { ConsoleDataTable, type Column } from "@/components/kit/console-data-table";
import { formatUSD, formatWhen, queuePath, statusLabel, type QueueEnvironment, type RequestRow } from "@/lib/onboarding-requests";

const columns = (environment: QueueEnvironment): Column<RequestRow>[] => [
  {
    key: "store",
    header: "Store",
    cell: (r) => (
      <>
        <Link href={queuePath(environment, r.id)} className="font-medium underline">{r.storeName}</Link>
        <span className="ml-2 text-muted-foreground">{r.storeSlug} · {r.countryCode}</span>
      </>
    ),
  },
  { key: "status", header: "Status", cell: (r) => statusLabel(r.status) },
  { key: "files", header: "Files", cell: (r) => r.uploadedFiles },
  { key: "ai", header: "AI cost", cell: (r) => (r.aiUsage ? formatUSD(r.aiUsage.usd) : "—") },
  { key: "assignee", header: "Assignee", cell: (r) => r.assignee || "—" },
  { key: "requested", header: "Requested", cell: (r) => formatWhen(r.requestedAt) },
  { key: "slack", header: "Slack alert", cell: (r) => (r.slackNotified ? "Sent" : "Not sent") },
];

export function RequestTable({ environment, rows, total, emptyMessage }: { environment: QueueEnvironment; rows: readonly RequestRow[]; total: number; emptyMessage: string }) {
  return (
    <ConsoleDataTable
      label="Onboarding requests"
      columns={columns(environment)}
      rows={[...rows]}
      rowKey={(r) => r.id}
      total={total}
      page={1}
      pageSize={Math.max(1, rows.length)}
      onPageChange={() => {}}
      state={{ kind: rows.length ? "ready" : "empty" }}
      emptyMessage={emptyMessage}
      hidePager
    />
  );
}
