import type { AiUsageBreakdownRow } from "@/lib/ai-usage";
import type { CostSnapshot } from "@/lib/costs/assemble";
import type { BillingApp } from "./registry";

/**
 * Each app's estimated true cost for the Billing page. Pure: the snapshot is
 * Cloud costs' stored one (no Cost Explorer call here) and AI is the
 * gateway's usage this UTC month by caller (the `service` axis, window `mtd`).
 *
 * The clients account's untagged cost (shared by every client app) is split
 * across client apps in proportion to their tagged cost, evenly when none has
 * any. Tesserix accounts' untagged cost is not split: Cloud costs already
 * shows it once per account as "shared".
 */

export const CLIENTS_ACCOUNT_ID = "326820228159";

export interface AppCostRow {
  readonly app: BillingApp;
  readonly hosting: {
    readonly monthToDate: number;
    readonly lastMonth: number;
    readonly sharedMonthToDate: number;
    readonly sharedLastMonth: number;
  };
  /** This UTC month; null = the app has no AI caller. */
  readonly ai:
    | { readonly thisMonth: number; readonly capUsd: number | null; readonly capUsedPct: number | null }
    | "unavailable"
    | null;
  /** Hosting, its shared share and this month's AI (AI left out when unavailable). */
  readonly totalMonthToDate: number;
}

export function appCosts(
  apps: readonly BillingApp[],
  snapshot: CostSnapshot,
  ai: readonly AiUsageBreakdownRow[] | "unavailable",
): AppCostRow[] {
  const lastFull = snapshot.months[snapshot.months.length - 1];
  const tagged = (app: BillingApp) => {
    const row = snapshot.rows.find((r) => r.accountId === app.accountId && r.product !== null && r.product === app.costKey);
    return { monthToDate: row?.monthToDate ?? 0, lastMonth: row?.months[lastFull] ?? 0 };
  };
  const untagged = snapshot.rows.find((r) => r.accountId === CLIENTS_ACCOUNT_ID && r.product === null);
  const clientApps = apps.filter((a) => a.kind === "client" && a.accountId === CLIENTS_ACCOUNT_ID);
  const clientTagged = new Map(clientApps.map((a) => [a.id, tagged(a)]));
  const share = (app: BillingApp, pick: "monthToDate" | "lastMonth", pool: number) => {
    if (!clientTagged.has(app.id) || pool === 0) return 0;
    // A refund can make an app's month negative; it weighs as zero in the split.
    const weight = (t: { monthToDate: number; lastMonth: number }) => Math.max(0, t[pick]);
    const sum = [...clientTagged.values()].reduce((s, t) => s + weight(t), 0);
    return sum === 0 ? pool / clientApps.length : (pool * weight(clientTagged.get(app.id)!)) / sum;
  };

  return apps.map((app) => {
    const own = tagged(app);
    const hosting = {
      ...own,
      sharedMonthToDate: share(app, "monthToDate", untagged?.monthToDate ?? 0),
      sharedLastMonth: share(app, "lastMonth", untagged?.months[lastFull] ?? 0),
    };
    const thisMonth = ai === "unavailable" ? 0 : (ai.find((r) => r.key === app.gatewayActor)?.costUsd ?? 0);
    const aiCost =
      app.gatewayActor === null
        ? null
        : ai === "unavailable"
          ? "unavailable"
          : {
              thisMonth,
              capUsd: app.aiCapUsd,
              capUsedPct: app.aiCapUsd ? Math.round((thisMonth / app.aiCapUsd) * 100) : null,
            };
    const aiTotal = typeof aiCost === "object" && aiCost !== null ? aiCost.thisMonth : 0;
    return { app, hosting, ai: aiCost, totalMonthToDate: hosting.monthToDate + hosting.sharedMonthToDate + aiTotal };
  });
}
