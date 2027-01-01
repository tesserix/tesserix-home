import { formatMoney } from "@tesserix/console-core";
import { StatTile } from "@/components/kit/stat-tile";
import { SurfaceStateView } from "@/components/kit/states";
import type { AiUsageBreakdownRow } from "@/lib/ai-usage";
import { appCosts, type AppCostRow } from "@/lib/app-costs/true-cost";
import type { BillingApp } from "@/lib/app-costs/registry";
import type { CostSnapshotResult } from "@/lib/costs/snapshot";
import { BillingTable, type BillingTableRow } from "./billing-table";

/** The Billing page body: each app's estimated true cost. Switches arrive in later plans. */
export function BillingView({
  result,
  apps,
  ai,
}: {
  readonly result: CostSnapshotResult;
  readonly apps: readonly BillingApp[] | "unavailable";
  readonly ai: readonly AiUsageBreakdownRow[] | "unavailable";
}) {
  // Same notices as Cloud costs: a missing bill must not read as $0.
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

  if (apps === "unavailable") {
    return (
      <SurfaceStateView
        state={{ kind: "error", message: "Couldn't read the app list. Try again in a few minutes." }}
        emptyMessage=""
      />
    );
  }

  const rows = appCosts(apps, result.snapshot, ai);
  const clients = rows.filter((r) => r.app.kind === "client");
  const tesserix = rows.filter((r) => r.app.kind === "tesserix");
  const monthToDate = rows.reduce((sum, r) => sum + r.totalMonthToDate, 0);
  return (
    <div className="flex flex-col gap-6">
      {result.stale ? (
        <p role="status" className="rounded-md border border-border px-3 py-2 text-[13px]">
          Couldn&apos;t refresh from AWS. Showing the figures read at {utc(result.fetchedAt)}.
        </p>
      ) : null}

      {result.snapshot.untaggedMonths.includes(result.snapshot.currentMonth) ? (
        <p className="rounded-md border border-border px-3 py-2 text-[13px]">
          No product tags in this month&apos;s bill yet, so each app&apos;s hosting reads $0.00 and the cost sits
          under shared on Cloud costs. AWS catches up within a day.
        </p>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-3">
        <StatTile label="This month, all apps (estimate)" value={usd(monthToDate)} />
        <StatTile label="Client apps" value={String(clients.length)} />
        <StatTile label="Tesserix apps" value={String(tesserix.length)} />
      </div>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium">Client apps</h2>
        <BillingTable label="Client apps" rows={clients.map(tableRow)} />
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium">Tesserix apps</h2>
        <BillingTable label="Tesserix apps" rows={tesserix.map(tableRow)} />
      </section>

      <p className="text-[12px] text-muted-foreground">
        Estimates · as of {utc(result.fetchedAt)}. Hosting is the app&apos;s <code>sst:app</code> cost in its
        account. A client app also carries a share of the clients account&apos;s untagged cost, split by hosting
        (evenly when none has any); Tesserix accounts&apos; untagged cost stays on Cloud costs. AI is the
        gateway&apos;s estimate for the last 30 days, so it is not in the total; the gateway does not record an
        environment, so a product&apos;s development calls count on its production row.
      </p>
    </div>
  );
}

function tableRow(r: AppCostRow): BillingTableRow {
  const { app, hosting } = r;
  return {
    key: app.id,
    name: app.name,
    detail: app.clientName,
    href: `/platform/costs?${new URLSearchParams({ account: app.accountId, ...(app.costKey ? { product: app.costKey } : {}) })}`,
    status: "Running",
    hosting: cell(hosting.monthToDate),
    lastMonth: cell(hosting.lastMonth),
    shared: app.kind === "client" ? cell(hosting.sharedMonthToDate) : "—",
    ai: r.ai === null ? "—" : r.ai === "unavailable" ? "unavailable" : cell(r.ai.last30Days),
    total: cell(r.totalMonthToDate),
  };
}

function usd(amount: number) {
  return { minor: Math.round(amount * 100), currency: "USD" } as const;
}

function cell(amount: number): string {
  return formatMoney(usd(amount));
}

function utc(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}
