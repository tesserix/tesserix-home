import { formatMoney, type Money } from "@tesserix/console-core";
import { StatTile } from "@/components/kit/stat-tile";
import { SurfaceStateView } from "@/components/kit/states";
import type { CostRow } from "@/lib/costs/assemble";
import type { CostSnapshotResult } from "@/lib/costs/snapshot";
import { CostTable } from "./cost-table";
import { CostFilters } from "./cost-filters";
import type { FilterDescriptor } from "@/components/kit/filter-bar";

/** The Cloud costs page body. Server-rendered; amounts are USD as AWS bills them. */
/** `product: "shared"` selects the untagged rows. */
export interface CostFilterValues {
  readonly account?: string;
  readonly product?: string;
}

const SHARED = "shared";

export function CostsView({
  result,
  filters = {},
}: {
  readonly result: CostSnapshotResult;
  readonly filters?: CostFilterValues;
}) {
  if (result.state === "not-configured") {
    return (
      <SurfaceStateView
        state={{
          kind: "instrumentation-unavailable",
          title: "Cloud costs aren't connected yet",
          message: "The console has no cost role to read the AWS bill with (COST_READER_ROLE_ARN).",
        }}
        emptyMessage=""
      />
    );
  }
  if (result.state === "unavailable") {
    return (
      <SurfaceStateView
        state={{ kind: "error", message: "Couldn't read costs from AWS. Try again in a few minutes." }}
        emptyMessage=""
      />
    );
  }

  const { snapshot: s, fetchedAt, stale } = result;
  // From the first month with any cost: earlier months predate the organisation's use of AWS.
  const firstCost = s.months.findIndex((m) => (s.totals[m] ?? 0) >= 0.005);
  const columns = [...(firstCost < 0 ? [] : s.months.slice(firstCost)), s.currentMonth];
  // Rows that round to nothing in every shown column (a closed account's last fraction of a cent).
  const nonZero = s.rows.filter((r) => columns.some((m) => amountIn(r, m, s.currentMonth) >= 0.005));
  const descriptors = filterDescriptors(nonZero);
  const filtered = Boolean(filters.account || filters.product);
  const rows = nonZero.filter(
    (r) =>
      (!filters.account || r.accountId === filters.account) &&
      (!filters.product || (filters.product === SHARED ? r.product === null : r.product === filters.product)),
  );
  // Filtered: every figure is the shown rows' own. Unfiltered: the snapshot's org-wide totals.
  const totals = filtered
    ? Object.fromEntries(columns.map((m) => [m, rows.reduce((sum, r) => sum + amountIn(r, m, s.currentMonth), 0)]))
    : s.totals;
  const monthToDate = totals[s.currentMonth] ?? 0;
  const lastMonth = filtered ? (totals[s.months[s.months.length - 1]] ?? 0) : s.lastMonth;
  const untagged = s.untaggedMonths.filter((m) => (s.totals[m] ?? 0) >= 0.005);
  const credits = filtered ? {} : s.credits;
  const net = monthToDate - (credits[s.currentMonth] ?? 0);
  return (
    <div className="flex flex-col gap-6">
      {stale ? (
        <p role="status" className="rounded-md border border-border px-3 py-2 text-[13px]">
          Couldn&apos;t refresh from AWS. Showing the figures read at {utc(fetchedAt)}.
        </p>
      ) : null}

      <CostFilters
        descriptors={descriptors}
        values={{
          ...(filters.account ? { account: filters.account } : {}),
          ...(filters.product ? { product: filters.product } : {}),
        }}
      />

      {!filtered && rows.length > 0 && rows.every((r) => r.product === null) ? (
        <p className="rounded-md border border-border px-3 py-2 text-[13px]">
          No product tags in the bill yet, so every cost shows as shared. AWS starts splitting by product
          once the <code>sst:app</code> tag is switched on for billing, and earlier months fill in after the
          backfill (usually within a day).
        </p>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-3">
        <StatTile
          label="Month to date"
          value={usd(monthToDate)}
          delta={credits[s.currentMonth] ? `${formatMoney(usd(Math.max(0, net)))} after credits` : undefined}
        />
        <StatTile label="Forecast, all accounts" value={s.forecast === null ? "—" : usd(s.forecast)} />
        <StatTile label="Last month" value={usd(lastMonth)} />
      </div>

      {filtered && rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No costs match these filters.</p>
      ) : null}

      <CostTable
        columns={columns.map((m) => ({ key: m, header: columnHeader(m, s.currentMonth, untagged) }))}
        rows={[
          ...rows.map((row) => ({
            key: `${row.accountId}:${row.product ?? ""}`,
            label: rowLabel(row),
            cells: Object.fromEntries(columns.map((m) => [m, cell(m === s.currentMonth ? row.monthToDate : row.months[m])])),
          })),
          { key: "total", label: "Total", cells: Object.fromEntries(columns.map((m) => [m, cell(totals[m])])) },
          ...(Object.keys(credits).length > 0
            ? [
                {
                  key: "credits",
                  label: "Credits applied",
                  cells: Object.fromEntries(
                    columns.map((m) => [m, credits[m] ? `−${formatMoney(usd(credits[m]))}` : ""]),
                  ),
                },
              ]
            : []),
        ]}
      />

      <p className="text-[12px] text-muted-foreground">
        Usage cost in USD, before credits and tax, by the <code>sst:app</code> tag SST puts on what it deploys.
        &ldquo;Shared / untagged&rdquo; is cost no product tag covers: the shared database and network, and
        products not deployed with SST (Helivanta, co-parenting). Product tags were switched on in December 2026
        and backfilled, so an odd split in an early month is a tagging gap, not a real shift. Read from AWS at{" "}
        {utc(fetchedAt)}; refreshed every 6 hours.
      </p>
    </div>
  );
}

function amountIn(row: CostRow, month: string, current: string): number {
  return (month === current ? row.monthToDate : row.months[month]) ?? 0;
}

/** Options from the bill itself: the accounts and products that have cost in the window. */
function filterDescriptors(rows: readonly CostRow[]): FilterDescriptor[] {
  const accounts = new Map(rows.map((r) => [r.accountId, r.accountName]));
  const products = [...new Set(rows.flatMap((r) => (r.product ? [r.product] : [])))].sort();
  return [
    {
      key: "account",
      label: "Account",
      type: "select",
      options: [...accounts].sort((a, b) => a[1].localeCompare(b[1])).map(([value, label]) => ({ value, label })),
    },
    {
      key: "product",
      label: "Product",
      type: "select",
      options: [...products.map((p) => ({ value: p, label: p })), { value: SHARED, label: "Shared / untagged" }],
    },
  ];
}

function rowLabel(row: CostRow): string {
  return `${row.product ?? "Shared / untagged"} · ${row.accountName}`;
}

function usd(amount: number): Money {
  return { minor: Math.round(amount * 100), currency: "USD" };
}

function cell(amount: number | undefined): string {
  return amount ? formatMoney(usd(amount)) : "—";
}

function columnHeader(month: string, current: string, untagged: readonly string[]): string {
  const label = month === current ? `${monthLabel(month)} · to date` : monthLabel(month);
  return untagged.includes(month) ? `${label} · no product tags` : label;
}

function monthLabel(month: string): string {
  return new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });
}

function utc(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}
