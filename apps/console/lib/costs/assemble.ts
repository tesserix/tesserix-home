import type { GetCostAndUsageResponse, GetCostForecastResponse } from "@aws-sdk/client-cost-explorer";

/**
 * The Cloud costs page's figures, assembled from Cost Explorer's answers. Pure:
 * the AWS calls are in ./aws.ts, storage and refresh in ./snapshot.ts.
 * Amounts stay unrounded here; the page rounds for display.
 */

export interface CostRow {
  readonly accountId: string;
  readonly accountName: string;
  /** The `sst:app` tag; null = no tag (shared or not deployed with SST). */
  readonly product: string | null;
  /** Full months, keyed `YYYY-MM`. */
  readonly months: Record<string, number>;
  readonly monthToDate: number;
}

export interface CostSnapshot {
  readonly generatedAt: string;
  /** The last six full months, oldest first. */
  readonly months: string[];
  readonly currentMonth: string;
  /** Months with no tagged cost (before tags were switched on, or no cost at all). */
  readonly untaggedMonths: string[];
  readonly rows: CostRow[];
  /** Per month, current month included. */
  readonly totals: Record<string, number>;
  readonly monthToDate: number;
  readonly lastMonth: number;
  /** Org-wide forecast for the current month's end (month to date plus AWS's forecast for the
   *  days after today); null when AWS has none. */
  readonly forecast: number | null;
  /** Credits applied, as positive amounts, for months that had any. */
  readonly credits: Record<string, number>;
  /** mark8ly production's whole account by AWS service (usage only), for last month and this
   *  month to date; absent when the account isn't configured or the snapshot predates it. */
  readonly mark8lyByService?: { accountId: string; months: Record<string, Record<string, number>> };
}

export interface CostInputs {
  readonly usage: GetCostAndUsageResponse[];
  readonly credits: GetCostAndUsageResponse[];
  /** AWS's forecast for tomorrow to the month's end; null when it has none or none is left. */
  readonly forecast: GetCostForecastResponse | null;
  readonly accounts: readonly { id: string; name: string }[];
  /** Pages of a by-SERVICE read of one account, last month to today; absent when not configured. */
  readonly mark8lyByService?: { accountId: string; pages: GetCostAndUsageResponse[] };
}

const MONTHS_SHOWN = 6;
const TAG_PREFIX = "sst:app$";

/** The last six full months plus this month to date, in UTC. Cost Explorer's End is exclusive. */
export function costWindow(now: Date): { start: string; end: string; months: string[]; currentMonth: string } {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const month = (offset: number) => new Date(Date.UTC(y, m + offset, 1)).toISOString().slice(0, 7);
  const months = Array.from({ length: MONTHS_SHOWN }, (_, i) => month(i - MONTHS_SHOWN));
  const tomorrow = new Date(Date.UTC(y, m, now.getUTCDate() + 1)).toISOString().slice(0, 10);
  return { start: `${months[0]}-01`, end: tomorrow, months, currentMonth: month(0) };
}

export function assembleSnapshot(input: CostInputs & { now: Date }): CostSnapshot {
  const { months, currentMonth } = costWindow(input.now);
  const names = new Map(input.accounts.map((a) => [a.id, a.name]));
  const rows = new Map<string, { accountId: string; product: string | null; months: Record<string, number> }>();
  const totals: Record<string, number> = {};
  const tagged: Record<string, number> = {};

  for (const page of input.usage) {
    for (const period of page.ResultsByTime ?? []) {
      const month = period.TimePeriod?.Start?.slice(0, 7);
      if (!month) continue;
      for (const group of period.Groups ?? []) {
        const [accountId = "", tag = ""] = group.Keys ?? [];
        const amount = Number(group.Metrics?.UnblendedCost?.Amount ?? 0);
        if (!Number.isFinite(amount)) continue;
        const product = tag.startsWith(TAG_PREFIX) && tag.length > TAG_PREFIX.length ? tag.slice(TAG_PREFIX.length) : null;
        const key = `${accountId}\u0000${product ?? ""}`;
        const row = rows.get(key) ?? { accountId, product, months: {} };
        row.months[month] = (row.months[month] ?? 0) + amount;
        rows.set(key, row);
        totals[month] = (totals[month] ?? 0) + amount;
        if (product) tagged[month] = (tagged[month] ?? 0) + amount;
      }
    }
  }

  const credits: Record<string, number> = {};
  for (const page of input.credits) {
    for (const period of page.ResultsByTime ?? []) {
      const month = period.TimePeriod?.Start?.slice(0, 7);
      const amount = -Number(period.Total?.UnblendedCost?.Amount ?? 0);
      if (month && Number.isFinite(amount) && amount > 0) credits[month] = (credits[month] ?? 0) + amount;
    }
  }

  const monthToDate = totals[currentMonth] ?? 0;
  const rest = Number(input.forecast?.Total?.Amount);
  const lastDay = new Date(input.now.getTime() + 86_400_000).toISOString().slice(0, 7) !== currentMonth;
  const forecast = input.forecast && Number.isFinite(rest) ? monthToDate + rest : lastDay ? monthToDate : null;
  return {
    generatedAt: input.now.toISOString(),
    months,
    currentMonth,
    untaggedMonths: [...months, currentMonth].filter((m) => !tagged[m]),
    rows: [...rows.values()]
      .map(({ accountId, product, months: byMonth }) => {
        const { [currentMonth]: monthToDate = 0, ...full } = byMonth;
        return { accountId, accountName: names.get(accountId) ?? accountId, product, months: full, monthToDate };
      })
      .sort((a, b) => b.monthToDate - a.monthToDate || a.accountName.localeCompare(b.accountName)),
    totals,
    monthToDate,
    lastMonth: totals[months[months.length - 1]] ?? 0,
    forecast,
    credits,
    ...(input.mark8lyByService && {
      mark8lyByService: {
        accountId: input.mark8lyByService.accountId,
        months: byService(input.mark8lyByService.pages, [months[months.length - 1], currentMonth]),
      },
    }),
  };
}

function byService(pages: GetCostAndUsageResponse[], months: string[]): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = Object.fromEntries(months.map((m) => [m, {}]));
  for (const page of pages) {
    for (const period of page.ResultsByTime ?? []) {
      const month = out[period.TimePeriod?.Start?.slice(0, 7) ?? ""];
      if (!month) continue;
      for (const group of period.Groups ?? []) {
        const service = group.Keys?.[0];
        const amount = Number(group.Metrics?.UnblendedCost?.Amount ?? 0);
        if (service && Number.isFinite(amount)) month[service] = (month[service] ?? 0) + amount;
      }
    }
  }
  return out;
}
