"use client";

import { use } from "react";

import { ConsoleDataTable, type Column } from "@/components/kit/console-data-table";
import { formatMoney, type Money } from "@/lib/money";

export interface StoreCostRow {
  readonly tenantId: string;
  readonly name: string;
  readonly status: string;
  /** The store's subscription price, in its own currency; absent = no subscription or no price. */
  readonly revenue?: Money;
  readonly period?: string;
  /** USD, unrounded. */
  readonly thisMonth: number;
  /** USD, unrounded; null = nothing allocated last month. */
  readonly lastMonth: number | null;
  readonly orders: number;
  readonly emailsSent: number;
  readonly mediaBytes: number;
  readonly customDomains: number;
  /** USD this month to date, AI setup runs (AI gateway, not AWS); absent = not reported. */
  readonly aiSetup?: number;
}

export type StoreCostsView = { kind: "note"; message: string } | { kind: "ready"; rows: StoreCostRow[] };

const usd = (amount: number) => formatMoney({ amount: Math.round(amount * 100), currency: "USD" });
const right = (text: string) => <span className="block text-right tabular-nums">{text}</span>;

const COLUMNS: Column<StoreCostRow>[] = [
  { key: "name", header: "Store", cell: (r) => r.name },
  { key: "status", header: "Status", cell: (r) => r.status },
  // Revenue stays in its own currency and is never added to the USD cost beside it.
  { key: "revenue", header: "Revenue", cell: (r) => (r.revenue ? `${formatMoney(r.revenue)}${r.period ? ` · ${r.period}` : ""}` : "—") },
  { key: "thisMonth", header: "Est. AWS cost this month to date", cell: (r) => right(usd(r.thisMonth)) },
  { key: "aiSetup", header: "Est. AI setup this month", cell: (r) => right(r.aiSetup === undefined ? "—" : usd(r.aiSetup)) },

  { key: "lastMonth", header: "Est. last month", cell: (r) => right(r.lastMonth === null ? "—" : usd(r.lastMonth)) },
  { key: "orders", header: "Orders", cell: (r) => right(String(r.orders)) },
  { key: "emails", header: "Emails", cell: (r) => right(String(r.emailsSent)) },
  { key: "media", header: "Media (MB)", cell: (r) => right((r.mediaBytes / 1_000_000).toFixed(1)) },
  { key: "domains", header: "Domains", cell: (r) => right(String(r.customDomains)) },
];

/** Said on the page, not only in the plan: the whole account's bill is treated as mark8ly's. */
export const STORE_COST_NOTE_ASSUMPTION =
  "Assumes mark8ly is the only product in its production AWS account.";

/**
 * Takes the section as a promise under a Suspense boundary, so the Billing
 * page never waits on the cost snapshot (which may refresh from AWS) or on
 * mark8ly's usage read.
 */
export function StreamedStoreCosts({ view }: { view: Promise<StoreCostsView> }) {
  return <StoreCosts view={use(view)} />;
}

/** The Billing page's "Cost per store" section. A note replaces the table whenever a read is missing. */
export function StoreCosts({ view }: { view: StoreCostsView }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-semibold">Cost per store</h2>
      {view.kind === "note" ? (
        <p className="text-sm text-muted-foreground">{view.message}</p>
      ) : (
        <>
          <p className="text-[12px] text-muted-foreground">
            Estimates: mark8ly production&apos;s AWS bill split across stores by usage (storage by media, email by
            sends, domains by custom domains, everything else half evenly and half by orders). AI setup is each
            store&apos;s own runs at the AI gateway&apos;s list price, billed outside AWS and not part of the split. Costs in
            USD before credits; revenue in its own currency — not converted. {STORE_COST_NOTE_ASSUMPTION}
          </p>
          <ConsoleDataTable
            label="Estimated AWS cost per store"
            columns={COLUMNS}
            rows={view.rows}
            rowKey={(r) => r.tenantId}
            total={view.rows.length}
            page={1}
            pageSize={Math.max(1, view.rows.length)}
            onPageChange={() => {}}
            state={{ kind: "ready" }}
            emptyMessage="No stores."
            hidePager
          />
        </>
      )}
    </section>
  );
}
