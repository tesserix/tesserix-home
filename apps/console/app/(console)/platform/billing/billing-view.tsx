import { formatMoney } from "@tesserix/console-core";
import { StatTile } from "@/components/kit/stat-tile";
import { SurfaceStateView } from "@/components/kit/states";
import type { AiUsageBreakdownRow } from "@/lib/ai-usage";
import { appCosts, type AppCostRow } from "@/lib/app-costs/true-cost";
import type { ActiveSwitch, BillingApp } from "@/lib/app-costs/registry";
import type { CostSnapshotResult } from "@/lib/costs/snapshot";
import { BillingTable, type BillingTableRow } from "./billing-table";

/** The Billing page body: each app's estimated true cost, its status and, for kill-switch holders, Cut AI. */
export function BillingView({
  result,
  apps,
  ai,
  switches = [],
  canSwitch = false,
  offlineDescriptions = {},
  offlineDrift = [],
}: {
  readonly result: CostSnapshotResult;
  readonly apps: readonly BillingApp[] | "unavailable";
  readonly ai: readonly AiUsageBreakdownRow[] | "unavailable";
  readonly switches?: readonly ActiveSwitch[] | "unavailable";
  readonly canSwitch?: boolean;
  /** Per app id: what Offline does (its driver's description). Built server-side in page.tsx. */
  readonly offlineDescriptions?: Readonly<Record<string, string>>;
  /** Offline apps whose maintenance was turned off elsewhere (offlineDrift). */
  readonly offlineDrift?: readonly string[];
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
  const known = switches !== "unavailable";
  const switchedOff = known ? String(new Set(switches.map((s) => s.appId)).size) : "unknown";
  const tableRow = (r: AppCostRow) =>
    toTableRow(
      r,
      known ? switches.filter((s) => s.appId === r.app.id) : "unknown",
      canSwitch && known,
      offlineDescriptions[r.app.id] ?? null,
      offlineDrift.includes(r.app.id),
    );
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
        <StatTile label="Apps" value={`${clients.length} client · ${tesserix.length} Tesserix`} />
        <StatTile label="Apps switched off" value={switchedOff} />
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
        gateway&apos;s estimate for this month by the app&apos;s caller, and is in the total (left out when
        unavailable).
      </p>
    </div>
  );
}

const CAP_ACTOR = "system:ai-cap";

function toTableRow(
  r: AppCostRow,
  switched: readonly ActiveSwitch[] | "unknown",
  canSwitch: boolean,
  offlineDescription: string | null,
  drifted: boolean,
): BillingTableRow {
  const on = switched === "unknown" ? [] : switched;
  const cut = on.find((s) => s.switch === "cut-ai") ?? null;
  const offline = on.find((s) => s.switch === "offline") ?? null;
  const { app, hosting } = r;
  const ai = r.ai;
  return {
    key: app.id,
    name: app.name,
    detail: app.clientName,
    href: `/platform/costs?${new URLSearchParams({ account: app.accountId, ...(app.costKey ? { product: app.costKey } : {}) })}`,
    status:
      switched === "unknown"
        ? "Status unknown"
        : [offline && (drifted ? "Offline (maintenance was turned off elsewhere; restore to clear)" : "Offline"), cut && (cut.actor === CAP_ACTOR ? "AI cut by the monthly cap" : "AI cut")]
            .filter(Boolean)
            .join(" · ") || "Running",
    statusDetail: [offline, cut]
      .filter((s): s is ActiveSwitch => s !== null)
      .map((s) => `${s.actor === CAP_ACTOR ? "automatic" : s.actor} · ${utc(s.appliedAt)} · ${s.reason}`),
    switchTargets: canSwitch
      ? [
          {
            kind: "cut-ai",
            appId: app.id,
            production: app.production,
            active: cut !== null,
            gatewayActor: app.gatewayActor,
            capped: app.aiCapUsd !== null,
          },
          {
            kind: "offline",
            appId: app.id,
            production: app.production,
            active: offline !== null,
            description: app.offlineTarget ? offlineDescription : null,
          },
        ]
      : [],
    hosting: cell(hosting.monthToDate),
    lastMonth: cell(hosting.lastMonth),
    shared: app.kind === "client" ? cell(hosting.sharedMonthToDate) : "—",
    ai: aiCell(ai),
    total: cell(r.totalMonthToDate),
  };
}

function aiCell(ai: AppCostRow["ai"]): string {
  if (ai === null) return "—";
  if (ai === "unavailable") return "unavailable";
  if (ai.capUsd === null || ai.capUsedPct === null) return cell(ai.thisMonth);
  const near = ai.capUsedPct >= 80 ? " · near cap" : "";
  return `${cell(ai.thisMonth)} of ${cell(ai.capUsd)} (${ai.capUsedPct}%)${near}`;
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
