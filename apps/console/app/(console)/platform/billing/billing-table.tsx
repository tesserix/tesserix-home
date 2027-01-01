"use client";

import Link from "next/link";
import { ConsoleDataTable, type Column } from "@/components/kit/console-data-table";
import { SwitchControl, type SwitchTarget } from "./switch-dialog";

/** One app's row, amounts already formatted. */
export interface BillingTableRow {
  readonly key: string;
  readonly name: string;
  readonly detail: string | null;
  readonly href: string;
  readonly status: string;
  /** Who switched it, when and why; null while running. */
  readonly statusDetail: readonly string[];
  /** null = the viewer can't switch (no kill-switch). */
  readonly switchTargets: readonly SwitchTarget[];
  readonly hosting: string;
  readonly lastMonth: string;
  readonly shared: string;
  readonly ai: string;
  readonly total: string;
}

// Fixed widths, so the Client and Tesserix tables line up column for column.
const MONEY = "w-[9%] text-right";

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
      className: "w-[18%]",
      cell: (row) => (
        <div className="flex flex-col">
          <Link href={row.href} className="font-medium underline-offset-2 hover:underline">
            {row.name}
          </Link>
          {row.detail ? <span className="text-[12px] text-muted-foreground">{row.detail}</span> : null}
        </div>
      ),
    },
    {
      key: "status",
      header: "Status",
      className: "w-[16%]",
      cell: (row) => (
        <div className="flex flex-col">
          <span>{row.status}</span>
          {row.statusDetail.map((line) => (
            <span key={line} className="text-[12px] text-muted-foreground">
              {line}
            </span>
          ))}
        </div>
      ),
    },
    { key: "hosting", header: "Hosting · to date", cell: money((r) => r.hosting), className: MONEY },
    { key: "shared", header: "Shared · to date", cell: money((r) => r.shared), className: MONEY },
    { key: "total", header: "Total · to date (estimate)", cell: money((r) => r.total), className: MONEY },
    { key: "lastMonth", header: "Hosting · last month", cell: money((r) => r.lastMonth), className: MONEY },
    { key: "ai", header: "AI · this month", cell: money((r) => r.ai), className: MONEY },
    ...(rows.some((r) => r.switchTargets.length > 0)
      ? [
          {
            key: "switch",
            header: "Switches",
            className: "w-[21%]",
            cell: (row: BillingTableRow) => (
              <div className="flex flex-wrap items-center gap-2">
                {row.switchTargets.map((t) => (
                  <SwitchControl key={t.kind} target={t} />
                ))}
              </div>
            ),
          },
        ]
      : []),
  ];
  return (
    <ConsoleDataTable
      label={label}
      fixedLayout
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
