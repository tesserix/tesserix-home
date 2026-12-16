import { describe, expect, it } from "vitest";
import {
  PURGE_REASON_CODES,
  isPurgeable,
  parseStorePurgePreview,
  parseStorePurgeResult,
  purgeRequestBody,
} from "./tenant-purge";

const PREVIEW = {
  tenant_id: "2b0f5f9e-1f2a-4c31-9c66-6f3d2b8e5a10",
  tenant_name: "Acme",
  status: "suspended",
  store_slugs: ["acme", "acme-outlet"],
  tables: [
    { table: "orders", rows: 12 },
    { table: "reviews", rows: 0 },
  ],
  total_rows: 12,
};

describe("parseStorePurgePreview", () => {
  it("reads platform-api's preview", () => {
    expect(parseStorePurgePreview(PREVIEW)).toEqual({
      tenantId: PREVIEW.tenant_id,
      tenantName: "Acme",
      status: "suspended",
      storeSlugs: ["acme", "acme-outlet"],
      tables: [
        { table: "orders", rows: 12 },
        { table: "reviews", rows: 0 },
      ],
      totalRows: 12,
    });
  });

  it("reads a tenant with no stores and no tables", () => {
    const parsed = parseStorePurgePreview({ ...PREVIEW, store_slugs: [], tables: null, total_rows: 0 });
    expect(parsed.storeSlugs).toEqual([]);
    expect(parsed.tables).toEqual([]);
  });

  // The slugs are sent back as the confirmation. A preview that cannot vouch
  // for them must not arm a purge.
  it("refuses a preview whose store slugs are missing or not strings", () => {
    for (const store_slugs of [undefined, null, "acme", [1], [null]]) {
      expect(() => parseStorePurgePreview({ ...PREVIEW, store_slugs })).toThrow();
    }
  });

  it("refuses a preview without a name, status or total", () => {
    expect(() => parseStorePurgePreview({ ...PREVIEW, tenant_name: undefined })).toThrow();
    expect(() => parseStorePurgePreview({ ...PREVIEW, status: 1 })).toThrow();
    expect(() => parseStorePurgePreview({ ...PREVIEW, total_rows: "12" })).toThrow();
    expect(() => parseStorePurgePreview(null)).toThrow();
  });

  it("refuses a malformed table entry", () => {
    expect(() => parseStorePurgePreview({ ...PREVIEW, tables: [{ table: "orders" }] })).toThrow();
  });
});

describe("parseStorePurgeResult", () => {
  it("reads the destruction report", () => {
    expect(
      parseStorePurgeResult({
        tenant_id: "t1",
        tenant_name: "Acme",
        store_ids: ["s1"],
        store_slugs: ["acme"],
        reason_code: "abandoned",
        tables: [{ table: "orders", rows: 12 }],
        total_rows: 12,
        purged_at: "2026-12-16T10:00:00Z",
      }),
    ).toEqual({ tenantName: "Acme", totalRows: 12, purgedAt: "2026-12-16T10:00:00Z" });
  });

  it("refuses a report without a row count", () => {
    expect(() => parseStorePurgeResult({ tenant_name: "Acme" })).toThrow();
  });
});

describe("purge reason codes", () => {
  it("offers mark8ly's six codes, each with a plain-English label", () => {
    expect(PURGE_REASON_CODES.map((c) => c.code)).toEqual([
      "merchant_request",
      "erasure_request",
      "fraud",
      "abandoned",
      "legal",
      "operator_error",
    ]);
    for (const c of PURGE_REASON_CODES) expect(c.label).not.toMatch(/_/);
  });
});

describe("purgeRequestBody", () => {
  it("sends the slugs it was given, the code and the trimmed note", () => {
    expect(
      purgeRequestBody({ storeSlugs: ["acme"], reasonCode: "abandoned", reason: "  never onboarded " }),
    ).toEqual({ store_slugs: ["acme"], reason_code: "abandoned", reason: "never onboarded" });
  });

  it("omits an empty note", () => {
    expect(purgeRequestBody({ storeSlugs: [], reasonCode: "fraud", reason: "  " })).toEqual({
      store_slugs: [],
      reason_code: "fraud",
    });
  });

  // Review focus 5: the free text of an erasure request never leaves the console.
  it("never carries free text on an erasure request", () => {
    const body = purgeRequestBody({
      storeSlugs: ["acme"],
      reasonCode: "erasure_request",
      reason: "Jane Doe, jane@example.test",
    });
    expect(body).toEqual({ store_slugs: ["acme"], reason_code: "erasure_request" });
  });
});

describe("isPurgeable", () => {
  it("is true only for a suspended tenant", () => {
    expect(isPurgeable("suspended")).toBe(true);
    expect(isPurgeable(" SUSPENDED ")).toBe(true);
    for (const s of ["active", "trial", "", "suspended-pending"]) expect(isPurgeable(s)).toBe(false);
  });
});
