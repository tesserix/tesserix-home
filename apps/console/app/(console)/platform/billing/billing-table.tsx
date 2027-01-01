"use client";

import Link from "next/link";
import { ConsoleDataTable, type Column } from "@/components/kit/console-data-table";

/** One app's row, amounts already formatted. */
export interface BillingTableRow {
  readonly key: string;
  readonly name: string;
  readonly detail: string | null;
  readonly href: string;
  readonly status: string;
  readonly hosting: string;
  readonly lastMonth: string;
  readonly shared: string;
  readonly ai: string;
  readonly total: string;
}

function money(pick: (r: BillingTableRow) => string) {
  return function MoneyCell(row: BillingTableRow) {
    return <span className="block text-right tabular-nums">{pick(row)}</span>;
  };
}

/** Client apps or Tesserix apps: every row on one page (a handful of apps). */
export function BillingTable({ label, rows }: { readonly label: string; readonly rows: readonly BillingTableRow[] }) {
  const columns: Column<BillingTableRow>[] = [
    {
      key: "name",
      header: "App",
      cell: (row) => (
        <div className="flex flex-col">
          <Link href={row.href} className="font-medium underline-offset-2 hover:underline">
            {row.name}
          </Link>
          {row.detail ? <span className="text-[12px] text-muted-foreground">{row.detail}</span> : null}
        </div>
      ),
    },
    { key: "status", header: "Status", cell: (row) => row.status },
    { key: "hosting", header: "Hosting · to date", cell: money((r) => r.hosting) },
    { key: "shared", header: "Shared · to date", cell: money((r) => r.shared) },
    { key: "total", header: "Total · to date (estimate)", cell: money((r) => r.total) },
    { key: "lastMonth", header: "Hosting · last month", cell: money((r) => r.lastMonth) },
    { key: "ai", header: "AI · last 30 days", cell: money((r) => r.ai) },
  ];
  return (
    <ConsoleDataTable
      label={label}
      columns={columns}
      rows={[...rows]}
      rowKey={(row) => row.key}
      total={rows.length}
      page={1}
      pageSize={Math.max(1, rows.length)}
      onPageChange={() => {}}
      state={{ kind: "ready" }}
      emptyMessage="No apps here yet."
      hidePager
    />
  );
}
