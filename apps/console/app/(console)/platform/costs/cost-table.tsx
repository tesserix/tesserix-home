"use client";

import { ConsoleDataTable, type Column } from "@/components/kit/console-data-table";

export interface CostTableRow {
  readonly key: string;
  readonly label: string;
  /** Formatted amounts, keyed by column key. */
  readonly cells: Record<string, string>;
}

/** The cost table: every row on one page (a few products per account). */
export function CostTable({
  columns,
  rows,
}: {
  readonly columns: readonly { key: string; header: string }[];
  readonly rows: readonly CostTableRow[];
}) {
  const tableColumns: Column<CostTableRow>[] = [
    { key: "label", header: "Product · account", cell: (row) => row.label },
    ...columns.map((c) => ({
      key: c.key,
      header: c.header,
      cell: (row: CostTableRow) => <span className="block text-right tabular-nums">{row.cells[c.key] ?? ""}</span>,
    })),
  ];
  return (
    <ConsoleDataTable
      label="Cost per product and account"
      columns={tableColumns}
      rows={[...rows]}
      rowKey={(row) => row.key}
      total={rows.length}
      page={1}
      pageSize={Math.max(1, rows.length)}
      onPageChange={() => {}}
      state={{ kind: "ready" }}
      emptyMessage="No costs in this window."
      hidePager
    />
  );
}
