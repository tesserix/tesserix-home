import { formatMoney } from "@/lib/money";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import type { CostSnapshot } from "@/lib/costs/assemble";
import type { CostSnapshotResult } from "@/lib/costs/snapshot";
import type { Subscription } from "@/lib/billing";
import type { TenantUsage, TenantUsageReport } from "@/lib/tenant-usage";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/mark8ly/billing",
  useSearchParams: () => new URLSearchParams(),
}));

const usage = vi.fn<(month: string) => Promise<TenantUsageReport>>();
const tenants = vi.fn(async (..._a: unknown[]) => ({
  tenants: [{ id: "mark8ly:t-b", name: "Bravo Store", status: "active", source: "mark8ly" }],
  failures: [],
}));
const snapshot = vi.fn<() => Promise<CostSnapshotResult>>();
vi.mock("@/lib/platform-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform-api")>()),
  fetchTenantUsage: (m: string) => usage(m),
  fetchEstateTenants: (...a: unknown[]) => tenants(...a),
  fetchEstateSubscriptions: async () => ({ data: [], total: 0, failures: [] }),
  fetchEstateTrials: async () => ({ data: [], total: 0, failures: [] }),
}));
vi.mock("@/lib/costs/snapshot", () => ({ getCostSnapshot: () => snapshot() }));

const { default: EstateBilling, STORE_COST_NOTES, loadStoreCosts } = await import("./page");
const { STORE_COST_NOTE_ASSUMPTION } = await import("./store-costs");
const { StoreCosts } = await import("./store-costs");

const row = (tenantId: string, over: Partial<TenantUsage> = {}): TenantUsage => ({
  tenantId,
  slug: `${tenantId}-slug`,
  status: "active",
  orders: 0,
  emailsSent: 0,
  mediaBytes: 0,
  customDomains: 0,
  ...over,
});
const report = (month: string, rows: TenantUsage[]): TenantUsageReport => ({ month, generatedAt: "x", tenants: rows });

const SNAPSHOT = {
  generatedAt: "2026-12-16T00:00:00Z",
  months: ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"],
  currentMonth: "2026-12",
  mark8lyByService: {
    accountId: "838547582458",
    months: { "2026-11": { "AWS Lambda": 10 }, "2026-12": { "AWS Lambda": 4, "Amazon Simple Storage Service": 6 } },
  },
} as unknown as CostSnapshot;
const ok = (s: CostSnapshot = SNAPSHOT): CostSnapshotResult => ({ state: "ok", snapshot: s, fetchedAt: "x", stale: false });

const SUBS: Subscription[] = [
  {
    source: "mark8ly",
    tenantId: "t-a",
    tenantName: "Alpha Shop",
    plan: "pro",
    period: "monthly",
    status: "active",
    amount: { amount: 49900, currency: "INR" },
    cancelAtPeriodEnd: false,
  },
];

beforeEach(() => {
  vi.stubEnv("MARK8LY_PRODUCTION_ACCOUNT_ID", "838547582458");
  snapshot.mockResolvedValue(ok());
  usage.mockImplementation(async (month) =>
    month === "2026-12"
      ? report(month, [
          row("t-a", { orders: 1, mediaBytes: 1_000_000, aiUsd: 0.75 }),
          row("t-b", { orders: 3, mediaBytes: 5_000_000, emailsSent: 7, customDomains: 1 }),
          row("t-c", { status: "suspended" }),
        ])
      : report(month, [row("t-a", { orders: 1 }), row("t-b", { orders: 1 })]),
  );
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("loadStoreCosts", () => {
  it("estimates this month and last per store, highest this month first", async () => {
    const view = await loadStoreCosts(SUBS);
    if (view.kind !== "ready") throw new Error(view.message);
    expect(usage.mock.calls.map((c) => c[0]).sort()).toEqual(["2026-11", "2026-12"]);
    expect(view.rows.map((r) => r.tenantId)).toEqual(["t-b", "t-a", "t-c"]);
    // Dec: Lambda 4 = 2 even (1+1) + 2 by orders (0.5/1.5); S3 6 by media (1/5).
    const [b, a, c] = view.rows;
    expect(b.thisMonth).toBeCloseTo(1 + 1.5 + 5, 9);
    expect(a.thisMonth).toBeCloseTo(1 + 0.5 + 1, 9);
    expect(c.thisMonth).toBe(0);
    expect(a.lastMonth).toBeCloseTo(5, 9);
    expect(c.lastMonth).toBeNull();
    expect(b.thisMonth + a.thisMonth + c.thisMonth).toBeCloseTo(10, 9);
  });

  it("shows AI setup spend beside the AWS split, never inside it", async () => {
    const view = await loadStoreCosts(SUBS);
    if (view.kind !== "ready") throw new Error(view.message);
    const ai = Object.fromEntries(view.rows.map((r) => [r.tenantId, r.aiSetup]));
    expect(ai).toEqual({ "t-a": 0.75, "t-b": undefined, "t-c": undefined });
    expect(view.rows.reduce((sum, r) => sum + r.thisMonth, 0)).toBeCloseTo(10, 9);
  });

  it("leaves last month unknown when nothing was billed then", async () => {
    snapshot.mockResolvedValue(ok({ ...SNAPSHOT, mark8lyByService: { ...SNAPSHOT.mark8lyByService!, months: { "2026-12": { "AWS Lambda": 4 } } } }));
    const view = await loadStoreCosts(SUBS);
    if (view.kind !== "ready") throw new Error(view.message);
    expect(view.rows.map((r) => r.lastMonth)).toEqual([null, null, null]);
  });

  it("names stores from the subscription, then the tenant directory, then the slug", async () => {
    const view = await loadStoreCosts(SUBS);
    if (view.kind !== "ready") throw new Error(view.message);
    const names = Object.fromEntries(view.rows.map((r) => [r.tenantId, r.name]));
    expect(names).toEqual({ "t-a": "Alpha Shop", "t-b": "Bravo Store", "t-c": "t-c-slug" });
    expect(view.rows.find((r) => r.tenantId === "t-a")).toMatchObject({
      revenue: { amount: 49900, currency: "INR" },
      period: "monthly",
    });
  });

  it("says not configured when the account isn't set, without reading anything", async () => {
    vi.stubEnv("MARK8LY_PRODUCTION_ACCOUNT_ID", "");
    expect(await loadStoreCosts(SUBS)).toEqual({ kind: "note", message: STORE_COST_NOTES.notConfigured });
    expect(snapshot).not.toHaveBeenCalled();
    expect(usage).not.toHaveBeenCalled();
  });

  it("waits for the next refresh when the snapshot predates the by-service figures", async () => {
    const { mark8lyByService: _, ...older } = SNAPSHOT;
    snapshot.mockResolvedValue(ok(older as CostSnapshot));
    expect(await loadStoreCosts(SUBS)).toEqual({ kind: "note", message: STORE_COST_NOTES.pending });
    expect(STORE_COST_NOTES.pending).toContain("estimates appear after the next cost refresh (within 6 hours)");
  });

  it("notes a failed cost read", async () => {
    snapshot.mockResolvedValue({ state: "unavailable" });
    expect(await loadStoreCosts(SUBS)).toEqual({ kind: "note", message: STORE_COST_NOTES.costsUnavailable });
  });

  it("notes a failed usage read, and logs why", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    usage.mockRejectedValue(Object.assign(new Error("tenant usage: tenants[0].orders is not a number"), { name: "PlatformApiError" }));
    expect(await loadStoreCosts(SUBS)).toEqual({ kind: "note", message: STORE_COST_NOTES.usageUnavailable });
    expect(warn).toHaveBeenCalledWith(
      "[store-costs] tenant usage read failed",
      expect.objectContaining({ cause: "PlatformApiError", message: expect.stringContaining("tenants[0].orders") }),
    );
  });

  it("logs a thrown cost read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    snapshot.mockRejectedValue(new Error("db down"));
    expect(await loadStoreCosts(SUBS)).toEqual({ kind: "note", message: STORE_COST_NOTES.costsUnavailable });
    expect(warn).toHaveBeenCalledWith("[store-costs] cost snapshot read failed", expect.objectContaining({ message: "db down" }));
  });

  it("states the one-product-per-account assumption", () => {
    expect(STORE_COST_NOTE_ASSUMPTION).toMatch(/mark8ly is the only product in its production AWS account/);
  });

  it("says so when no store is active", async () => {
    usage.mockImplementation(async (m) => report(m, [row("t-c", { status: "archived", orders: 2 })]));
    expect(await loadStoreCosts(SUBS)).toEqual({ kind: "note", message: STORE_COST_NOTES.noActive });
  });
});

describe("StoreCosts", () => {
  it("renders the table with its labels, revenue in its own currency and cost in USD", async () => {
    render(<StoreCosts view={await loadStoreCosts(SUBS)} />);
    expect(screen.getByRole("heading", { name: "Cost per store" })).toBeInTheDocument();
    expect(screen.getByText(/Estimates: mark8ly production's AWS bill split across stores by usage/)).toBeInTheDocument();
    expect(screen.getByText(/revenue in its own currency — not converted/)).toBeInTheDocument();
    for (const header of ["Store", "Status", "Revenue", "Est. AWS cost this month to date", "Est. AI setup this month", "Est. last month", "Orders", "Emails", "Media (MB)", "Domains"]) {
      expect(screen.getByRole("columnheader", { name: header })).toBeInTheDocument();
    }
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getAllByRole("cell")[0].textContent)).toEqual(["Bravo Store", "Alpha Shop", "t-c-slug"]);
    const alpha = within(rows[1]).getAllByRole("cell").map((c) => c.textContent);
    // Compared with formatMoney's own output: its symbol depends on the machine's locale ("INR 499.00" or "₹499.00").
    expect(alpha[2]).toContain(formatMoney({ amount: 49900, currency: "INR" }));
    expect(alpha[2]).toContain("monthly");
    expect(alpha[3]).toBe(formatMoney({ amount: 250, currency: "USD" }));
    expect(alpha[4]).toBe(formatMoney({ amount: 75, currency: "USD" }));
    expect(alpha[5]).toBe(formatMoney({ amount: 500, currency: "USD" }));
    expect(alpha[8]).toBe("1.0");
    // A store with no subscription and no allocation last month shows dashes, never 0 revenue.
    const c = within(rows[2]).getAllByRole("cell").map((x) => x.textContent);
    expect(c[2]).toBe("—");
    expect(c[4]).toBe("—");
    expect(c[5]).toBe("—");
  });

  it("renders a note calmly instead of the table", () => {
    render(<StoreCosts view={{ kind: "note", message: STORE_COST_NOTES.usageUnavailable }} />);
    expect(screen.getByText(STORE_COST_NOTES.usageUnavailable)).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });
});

describe("the Billing page", () => {
  it("shows the cost per store section below the billing views", async () => {
    render(await EstateBilling({ searchParams: Promise.resolve({}) }));
    expect(await screen.findByRole("heading", { name: "Cost per store" })).toBeInTheDocument();
  });

  it("still renders when the cost read throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    snapshot.mockRejectedValue(new Error("boom"));
    render(await EstateBilling({ searchParams: Promise.resolve({}) }));
    expect(await screen.findByText(STORE_COST_NOTES.costsUnavailable)).toBeInTheDocument();
  });

  it("never waits on a hung cost read: billing renders, the section streams in later", async () => {
    snapshot.mockReturnValue(new Promise(() => {}));
    render(await EstateBilling({ searchParams: Promise.resolve({}) }));
    expect(screen.getByRole("heading", { name: "Billing" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Cost per store" })).toBeNull();
  });
});
