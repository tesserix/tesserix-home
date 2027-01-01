import { describe, expect, it } from "vitest";
import type { AiUsageBreakdownRow } from "@/lib/ai-usage";
import type { CostRow, CostSnapshot } from "@/lib/costs/assemble";
import type { BillingApp } from "./registry";
import { appCosts } from "./true-cost";

const CLIENTS = "326820228159";
const PLATFORM = "916521377677";

const app = (over: Partial<BillingApp> & Pick<BillingApp, "id">): BillingApp => ({
  name: over.id,
  kind: "client",
  clientName: null,
  accountId: CLIENTS,
  costKey: over.id,
  aiProduct: null,
  production: true,
  aiCapUsd: null,
  hostingFeeUsd: null,
  gatewayActor: null,
  offlineTarget: null,
  stopTarget: null,
  ...over,
});

const row = (accountId: string, product: string | null, lastMonth: number, monthToDate: number): CostRow => ({
  accountId,
  accountName: accountId,
  product,
  months: { "2026-12": lastMonth },
  monthToDate,
});

const snapshot = (rows: CostRow[]): CostSnapshot =>
  ({ months: ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"], currentMonth: "2027-01", rows }) as unknown as CostSnapshot;

const ai = (key: string, costUsd: number): AiUsageBreakdownRow => ({
  key,
  requests: 1,
  tokens: { input: 0, output: 0, cachedInput: 0 },
  costUsd,
  errors: 0,
  blocked: 0,
});

describe("appCosts", () => {
  it("takes hosting from the app's account and sst:app row, last full month and month to date", () => {
    const [yes] = appCosts([app({ id: "yes-hospital" })], snapshot([row(CLIENTS, "yes-hospital", 4, 1.5)]), []);
    expect(yes.hosting.monthToDate).toBe(1.5);
    expect(yes.hosting.lastMonth).toBe(4);
  });

  it("gives an app with no cost row zero hosting", () => {
    const [yes] = appCosts([app({ id: "yes-hospital" })], snapshot([]), []);
    expect(yes.hosting).toEqual({ monthToDate: 0, lastMonth: 0, sharedMonthToDate: 0, sharedLastMonth: 0 });
    expect(yes.totalMonthToDate).toBe(0);
  });

  it("splits the clients account's untagged cost across client apps by their tagged cost", () => {
    const rows = appCosts(
      [app({ id: "a" }), app({ id: "b" })],
      snapshot([row(CLIENTS, "a", 3, 3), row(CLIENTS, "b", 1, 1), row(CLIENTS, null, 8, 4)]),
      [],
    );
    expect(rows.map((r) => r.hosting.sharedMonthToDate)).toEqual([3, 1]);
    expect(rows.map((r) => r.hosting.sharedLastMonth)).toEqual([6, 2]);
  });

  it("splits the untagged cost evenly when no client app has tagged cost", () => {
    const rows = appCosts([app({ id: "a" }), app({ id: "b" })], snapshot([row(CLIENTS, null, 2, 1)]), []);
    expect(rows.map((r) => r.hosting.sharedMonthToDate)).toEqual([0.5, 0.5]);
    expect(rows.map((r) => r.hosting.sharedLastMonth)).toEqual([1, 1]);
  });

  it("gives Tesserix apps no shared share", () => {
    const [platform] = appCosts(
      [app({ id: "tesserix-platform", kind: "tesserix", accountId: PLATFORM })],
      snapshot([row(PLATFORM, "tesserix-platform", 10, 5), row(PLATFORM, null, 20, 9)]),
      [],
    );
    expect(platform.hosting.sharedMonthToDate).toBe(0);
    expect(platform.hosting.sharedLastMonth).toBe(0);
  });

  it("takes this month's AI from the gateway row for the app's caller, zero if none, null without a caller", () => {
    const rows = appCosts(
      [app({ id: "k", kind: "tesserix", gatewayActor: "kora-api-production" }), app({ id: "r", kind: "tesserix", gatewayActor: "roamie-api-production" }), app({ id: "y" })],
      snapshot([]),
      [ai("kora-api-production", 2.25)],
    );
    expect(rows.map((r) => r.ai)).toEqual([
      { thisMonth: 2.25, capUsd: null, capUsedPct: null },
      { thisMonth: 0, capUsd: null, capUsedPct: null },
      null,
    ]);
  });

  it("shows how much of a capped app's AI cap is used", () => {
    const [y] = appCosts([app({ id: "y", gatewayActor: "y-api", aiCapUsd: 50 })], snapshot([]), [ai("y-api", 12)]);
    expect(y.ai).toEqual({ thisMonth: 12, capUsd: 50, capUsedPct: 24 });
  });

  it("passes unavailable AI through for apps with a caller only", () => {
    const rows = appCosts([app({ id: "k", kind: "tesserix", gatewayActor: "kora-api-production" }), app({ id: "y" })], snapshot([]), "unavailable");
    expect(rows.map((r) => r.ai)).toEqual(["unavailable", null]);
  });

  it("totals hosting, the shared share and this month's AI", () => {
    const [a] = appCosts(
      [app({ id: "a", gatewayActor: "a-api" })],
      snapshot([row(CLIENTS, "a", 0, 2), row(CLIENTS, null, 0, 1)]),
      [ai("a-api", 0.5)],
    );
    expect(a.totalMonthToDate).toBe(3.5);
  });

  it("totals without AI when AI usage is unavailable", () => {
    const [a] = appCosts([app({ id: "a", gatewayActor: "a-api" })], snapshot([row(CLIENTS, "a", 0, 2)]), "unavailable");
    expect(a.totalMonthToDate).toBe(2);
  });

  it("ignores a negative tagged cost (a refund) when splitting the shared cost", () => {
    const rows = appCosts(
      [app({ id: "a" }), app({ id: "b" })],
      snapshot([row(CLIENTS, "a", 0, 1), row(CLIENTS, "b", 0, -0.99), row(CLIENTS, null, 0, 2)]),
      [],
    );
    expect(rows.map((r) => r.hosting.sharedMonthToDate)).toEqual([2, 0]);
    expect(rows[1].hosting.monthToDate).toBe(-0.99); // the refund itself still shows
  });
});
