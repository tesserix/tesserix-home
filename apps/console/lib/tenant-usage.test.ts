import { describe, expect, it } from "vitest";
import { parseTenantUsage } from "./tenant-usage";

const ROW = {
  tenantId: "t-1",
  slug: "acme",
  status: "active",
  orders: 3,
  gmv: { INR: "1200.00" },
  emailsSent: 9,
  mediaBytes: 1048576,
  customDomains: 1,
};

describe("parseTenantUsage", () => {
  it("keeps the drivers and drops what it doesn't use", () => {
    expect(
      parseTenantUsage({ month: "2026-11", generatedAt: "2026-12-16T09:00:00Z", tenants: [{ ...ROW, requests: 5 }] }),
    ).toEqual({
      month: "2026-11",
      generatedAt: "2026-12-16T09:00:00Z",
      tenants: [
        { tenantId: "t-1", slug: "acme", status: "active", orders: 3, emailsSent: 9, mediaBytes: 1048576, customDomains: 1 },
      ],
    });
  });

  it.each([
    ["not an object", null],
    ["no tenants", { month: "2026-11", generatedAt: "x" }],
    ["no month", { generatedAt: "x", tenants: [] }],
    ["a missing driver", { month: "2026-11", generatedAt: "x", tenants: [{ ...ROW, mediaBytes: undefined }] }],
    ["a negative driver", { month: "2026-11", generatedAt: "x", tenants: [{ ...ROW, orders: -1 }] }],
    ["a string driver", { month: "2026-11", generatedAt: "x", tenants: [{ ...ROW, emailsSent: "9" }] }],
    ["no tenant id", { month: "2026-11", generatedAt: "x", tenants: [{ ...ROW, tenantId: "" }] }],
  ])("refuses %s", (_name, value) => {
    expect(() => parseTenantUsage(value)).toThrow();
  });
});
