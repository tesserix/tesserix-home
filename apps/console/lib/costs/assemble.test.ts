import { describe, expect, it } from "vitest";
import type { GetCostAndUsageResponse, GetCostForecastResponse } from "@aws-sdk/client-cost-explorer";
import { assembleSnapshot, costWindow } from "./assemble";

const NOW = new Date("2026-12-15T10:00:00Z");
const PROD = "838547582458";
const DEV = "737498657979";
const PLATFORM = "916521377677";

/** One Cost Explorer page: per month, [account, sst:app value, amount] groups. */
function page(months: Record<string, [string, string, string][]>): GetCostAndUsageResponse {
  return {
    ResultsByTime: Object.entries(months).map(([month, groups]) => ({
      TimePeriod: { Start: `${month}-01`, End: "x" },
      Groups: groups.map(([account, app, amount]) => ({
        Keys: [account, `sst:app$${app}`],
        Metrics: { UnblendedCost: { Amount: amount, Unit: "USD" } },
      })),
    })),
  };
}

const ACCOUNTS = [
  { id: PROD, name: "production" },
  { id: DEV, name: "development" },
  { id: PLATFORM, name: "platform" },
];

describe("costWindow", () => {
  it("is the last six full months plus this month to date (end exclusive)", () => {
    expect(costWindow(NOW)).toEqual({
      start: "2026-06-01",
      end: "2026-12-16",
      months: ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"],
      currentMonth: "2026-12",
    });
  });

  it("crosses the year boundary", () => {
    expect(costWindow(new Date("2027-01-01T00:30:00Z")).months[0]).toBe("2026-07");
  });
});

describe("assembleSnapshot", () => {
  const usage = [
    page({
      "2026-11": [
        [PROD, "mark8ly", "10.004"],
        [PROD, "", "5.001"],
      ],
      "2026-12": [[PROD, "mark8ly", "4.5"]],
    }),
    // A second page of the same months: Cost Explorer pages by groups.
    page({
      "2026-11": [[PLATFORM, "tesserix-platform", "7.25"]],
      "2026-12": [
        [PLATFORM, "tesserix-platform", "1.1"],
        ["111122223333", "", "0.5"],
      ],
    }),
  ];
  const credits: GetCostAndUsageResponse[] = [
    {
      ResultsByTime: [
        { TimePeriod: { Start: "2026-11-01", End: "x" }, Total: { UnblendedCost: { Amount: "-3.2", Unit: "USD" } } },
        { TimePeriod: { Start: "2026-12-01", End: "x" }, Total: { UnblendedCost: { Amount: "0", Unit: "USD" } } },
      ],
    },
  ];
  const forecast: GetCostForecastResponse = { Total: { Amount: "12.3456", Unit: "USD" } };
  const snap = assembleSnapshot({ now: NOW, usage, credits, forecast, accounts: ACCOUNTS });

  it("merges every page and keeps unrounded sums", () => {
    const mark8ly = snap.rows.find((r) => r.accountId === PROD && r.product === "mark8ly")!;
    expect(mark8ly.months["2026-11"]).toBeCloseTo(10.004, 6);
    expect(mark8ly.monthToDate).toBeCloseTo(4.5, 6);
    expect(snap.rows.find((r) => r.product === "tesserix-platform")!.months["2026-11"]).toBeCloseTo(7.25, 6);
  });

  it("turns an empty tag value into shared/untagged, per account", () => {
    const shared = snap.rows.find((r) => r.accountId === PROD && r.product === null)!;
    expect(shared.months["2026-11"]).toBeCloseTo(5.001, 6);
  });

  it("names accounts, keeping the id for one Organizations doesn't list", () => {
    expect(snap.rows.find((r) => r.accountId === PROD)!.accountName).toBe("production");
    expect(snap.rows.find((r) => r.accountId === "111122223333")!.accountName).toBe("111122223333");
  });

  it("sorts rows by month to date, highest first", () => {
    const mtd = snap.rows.map((r) => r.monthToDate);
    expect(mtd).toEqual([...mtd].sort((a, b) => b - a));
  });

  it("totals each month and the headline figures", () => {
    expect(snap.totals["2026-11"]).toBeCloseTo(22.255, 6);
    expect(snap.lastMonth).toBeCloseTo(22.255, 6);
    expect(snap.monthToDate).toBeCloseTo(6.1, 6);
    // AWS forecasts the rest of the month; the tile is month to date plus that.
    expect(snap.forecast).toBeCloseTo(6.1 + 12.3456, 6);
    expect(snap.months).toEqual(["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
    expect(snap.currentMonth).toBe("2026-12");
  });

  it("reports credits as positive amounts, only for months that had any", () => {
    expect(snap.credits).toEqual({ "2026-11": 3.2 });
  });

  it("marks months with no tagged cost at all", () => {
    // June–October have no rows; November and December have tagged cost.
    expect(snap.untaggedMonths).toEqual(["2026-06", "2026-07", "2026-08", "2026-09", "2026-10"]);
  });

  it("has no forecast when Cost Explorer gave none", () => {
    expect(assembleSnapshot({ now: NOW, usage, credits, forecast: null, accounts: ACCOUNTS }).forecast).toBeNull();
  });

  it("forecasts the month to date on the month's last day, when nothing is left to forecast", () => {
    const lastDay = new Date("2026-12-31T18:00:00Z");
    const snap = assembleSnapshot({ now: lastDay, usage, credits, forecast: null, accounts: ACCOUNTS });
    expect(snap.forecast).toBeCloseTo(6.1, 6);
  });
});

describe("assembleSnapshot: mark8ly production by AWS service", () => {
  /** One by-service page: per month, [service, amount] groups. */
  const byService = (months: Record<string, [string, string][]>): GetCostAndUsageResponse => ({
    ResultsByTime: Object.entries(months).map(([month, groups]) => ({
      TimePeriod: { Start: `${month}-01`, End: "x" },
      Groups: groups.map(([service, amount]) => ({
        Keys: [service],
        Metrics: { UnblendedCost: { Amount: amount, Unit: "USD" } },
      })),
    })),
  });
  const base = { now: NOW, usage: [], credits: [], forecast: null, accounts: ACCOUNTS };

  it("keeps last month and this month per service, merging pages and skipping an empty service", () => {
    const snap = assembleSnapshot({
      ...base,
      mark8lyByService: {
        accountId: PROD,
        pages: [
          byService({
            "2026-11": [
              ["Amazon Simple Storage Service", "1.5"],
              ["", "9"],
            ],
            "2026-12": [["AWS Lambda", "0.25"]],
          }),
          byService({ "2026-11": [["Amazon Simple Storage Service", "0.5"], ["AWS Lambda", "2"]] }),
        ],
      },
    });
    expect(snap.mark8lyByService).toEqual({
      accountId: PROD,
      months: {
        "2026-11": { "Amazon Simple Storage Service": 2, "AWS Lambda": 2 },
        "2026-12": { "AWS Lambda": 0.25 },
      },
    });
  });

  it("has both months even when AWS returned nothing for one", () => {
    const snap = assembleSnapshot({ ...base, mark8lyByService: { accountId: PROD, pages: [] } });
    expect(snap.mark8lyByService).toEqual({ accountId: PROD, months: { "2026-11": {}, "2026-12": {} } });
  });

  it("leaves the field out when the account isn't configured", () => {
    expect(assembleSnapshot(base)).not.toHaveProperty("mark8lyByService");
  });
});
