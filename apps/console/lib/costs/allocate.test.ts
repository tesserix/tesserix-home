import { describe, expect, it } from "vitest";
import type { TenantUsage } from "../tenant-usage";
import { allocateTenantCosts, SERVICE_DRIVERS } from "./allocate";

const tenant = (tenantId: string, over: Partial<TenantUsage> = {}): TenantUsage => ({
  tenantId,
  slug: tenantId,
  status: "active",
  orders: 0,
  emailsSent: 0,
  mediaBytes: 0,
  customDomains: 0,
  ...over,
});
const costOf = (out: { tenantId: string; cost: number }[], id: string) => out.find((t) => t.tenantId === id)!.cost;
const sum = (out: { cost: number }[]) => out.reduce((a, t) => a + t.cost, 0);

describe("SERVICE_DRIVERS", () => {
  it("maps storage, email and the domain services to their drivers", () => {
    expect(SERVICE_DRIVERS).toEqual({
      "Amazon Simple Storage Service": "mediaBytes",
      "Amazon Simple Email Service": "emailsSent",
      "Amazon CloudFront": "customDomains",
      "Amazon Route 53": "customDomains",
      "AWS Certificate Manager": "customDomains",
    });
  });
});

describe("allocateTenantCosts", () => {
  it("splits each driven service by its driver", () => {
    const out = allocateTenantCosts(
      { "Amazon Simple Storage Service": 10, "Amazon Simple Email Service": 4, "Amazon Route 53": 2 },
      [tenant("a", { mediaBytes: 3, emailsSent: 1, customDomains: 1 }), tenant("b", { mediaBytes: 1, emailsSent: 3 })],
    );
    expect(costOf(out, "a")).toBeCloseTo(7.5 + 1 + 2, 9);
    expect(costOf(out, "b")).toBeCloseTo(2.5 + 3 + 0, 9);
  });

  it("splits every other service half evenly across active stores and half by orders", () => {
    const out = allocateTenantCosts({ "AWS Lambda": 8 }, [tenant("a", { orders: 3 }), tenant("b", { orders: 1 })]);
    expect(costOf(out, "a")).toBeCloseTo(2 + 3, 9);
    expect(costOf(out, "b")).toBeCloseTo(2 + 1, 9);
  });

  it("gives an active store with no usage its even share of the base", () => {
    const out = allocateTenantCosts({ "AWS Lambda": 8 }, [tenant("busy", { orders: 5 }), tenant("idle")]);
    expect(costOf(out, "idle")).toBeCloseTo(2, 9);
  });

  it("gives a suspended or archived store only driver-based shares", () => {
    const out = allocateTenantCosts({ "AWS Lambda": 8, "Amazon Simple Storage Service": 6 }, [
      tenant("a", { orders: 1, mediaBytes: 1 }),
      tenant("s", { status: "suspended", orders: 1, mediaBytes: 1 }),
      tenant("x", { status: "archived" }),
    ]);
    // Base 4 all to `a`; orders 4 split 2/2; storage 6 split 3/3.
    expect(costOf(out, "a")).toBeCloseTo(4 + 2 + 3, 9);
    expect(costOf(out, "s")).toBeCloseTo(2 + 3, 9);
    expect(costOf(out, "x")).toBe(0);
  });

  it("falls back to an even split across active stores when nobody has orders", () => {
    const out = allocateTenantCosts({ "AWS Lambda": 9 }, [tenant("a"), tenant("b"), tenant("s", { status: "suspended" })]);
    expect(costOf(out, "a")).toBeCloseTo(4.5, 9);
    expect(costOf(out, "b")).toBeCloseTo(4.5, 9);
    expect(costOf(out, "s")).toBe(0);
    expect(out.every((t) => Number.isFinite(t.cost))).toBe(true);
  });

  it("falls back to an even split across active stores when a driver's total is zero", () => {
    const out = allocateTenantCosts({ "Amazon Simple Email Service": 3 }, [tenant("a"), tenant("b"), tenant("s", { status: "suspended" })]);
    expect(out.map((t) => t.cost)).toEqual([1.5, 1.5, 0]);
  });

  it("allocates the whole bill, to the cent, whenever a store is active", () => {
    const services = {
      "Amazon Simple Storage Service": 12.34,
      "Amazon Simple Email Service": 0.07,
      "Amazon CloudFront": 3.21,
      "AWS Certificate Manager": 0,
      "Amazon Relational Database Service": 40.01,
      "AWS Lambda": 1.99,
    };
    const out = allocateTenantCosts(services, [
      tenant("a", { orders: 7, mediaBytes: 123, emailsSent: 4, customDomains: 1 }),
      tenant("b", { orders: 0, mediaBytes: 0, emailsSent: 0 }),
      tenant("s", { status: "suspended", mediaBytes: 50, orders: 2 }),
    ]);
    expect(Math.abs(sum(out) - Object.values(services).reduce((a, b) => a + b, 0))).toBeLessThan(0.005);
  });

  it("allocates nothing when no store is active", () => {
    expect(allocateTenantCosts({ "AWS Lambda": 5 }, [tenant("s", { status: "suspended", orders: 3 })])).toEqual([]);
    expect(allocateTenantCosts({ "AWS Lambda": 5 }, [])).toEqual([]);
  });
});
