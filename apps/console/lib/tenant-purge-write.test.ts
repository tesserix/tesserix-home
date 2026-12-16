import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The store-deletion seam: capability checks, the console's own audit row, and
 * the mapping of platform-api's answers onto what the dialog does next.
 *
 * `audit-repo` is NOT mocked — the driver is, so the real `auditedOperation`
 * and refusal recognition run and what is asserted is the row that reaches
 * Postgres (the reason `tenant-pricing-override-write.test.ts` gives).
 */
vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getCurrentSession: vi.fn(),
}));
vi.mock("@/lib/auth/operator", () => ({ checkOperatorCapabilityLive: vi.fn() }));
vi.mock("@/lib/platform-api", () => ({
  fetchStorePurgePreview: vi.fn(),
  postStorePurge: vi.fn(),
}));
vi.mock("@/lib/db/tesserix", () => ({
  isDatabaseConfigured: () => true,
  tesserixQuery: vi.fn(async () => []),
}));

import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";
import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import { tesserixQuery } from "@/lib/db/tesserix";
import { fetchStorePurgePreview, postStorePurge } from "@/lib/platform-api";
import { PlatformApiError } from "@/lib/platform-api-error";
import type { StorePurgePreview } from "./tenant-purge";
import { previewStorePurge, purgeStore } from "./tenant-purge-write";

const TENANT = "mark8ly:2b0f5f9e-1f2a-4c31-9c66-6f3d2b8e5a10";

const PREVIEW: StorePurgePreview = {
  tenantId: "2b0f5f9e-1f2a-4c31-9c66-6f3d2b8e5a10",
  tenantName: "Acme",
  status: "suspended",
  storeSlugs: ["acme"],
  tables: [{ table: "orders", rows: 12 }],
  totalRows: 12,
};

const INPUT = { tenantId: TENANT, storeSlugs: ["acme"], reasonCode: "abandoned", reason: "never onboarded" };

/** The error `platformRequest` throws for a refusal, as its envelope shapes it. */
function apiError(status: number, code: string | undefined, message: string) {
  return new PlatformApiError(`tenants: ${code ?? "UNKNOWN"} — ${message}`, status, { code });
}

/** Every audit INSERT, as [actor, action, target, occurredAt, metadata]. */
function auditRows(): unknown[][] {
  return vi
    .mocked(tesserixQuery)
    .mock.calls.filter(([sql]) => String(sql).includes("INSERT INTO console_audit_log"))
    .map(([, params]) => params as unknown[]);
}

function refuse(capability: "platform" | "hard-delete") {
  vi.mocked(checkOperatorCapabilityLive).mockImplementation(async (_s, required) => {
    if (required === capability) throw new CapabilityError(capability);
  });
}

beforeEach(() => {
  vi.mocked(getCurrentSession).mockResolvedValue({
    sub: "op-1",
    email: "op@t.test",
    roles: ["platform", "hard-delete"],
  } as never);
  vi.mocked(checkOperatorCapabilityLive).mockResolvedValue(undefined as never);
  vi.mocked(tesserixQuery).mockResolvedValue([] as never);
});

afterEach(() => {
  vi.resetAllMocks();
});

describe("previewStorePurge", () => {
  it("checks platform and hard-delete, then reads the preview", async () => {
    vi.mocked(fetchStorePurgePreview).mockResolvedValue(PREVIEW);
    await expect(previewStorePurge(TENANT)).resolves.toEqual({ ok: true, preview: PREVIEW });
    const checked = vi.mocked(checkOperatorCapabilityLive).mock.calls.map(([, c]) => c);
    expect(checked).toEqual(expect.arrayContaining(["platform", "hard-delete"]));
    expect(fetchStorePurgePreview).toHaveBeenCalledWith(TENANT);
  });

  it("refuses without hard-delete, reads nothing, and records the refusal", async () => {
    refuse("hard-delete");
    const result = await previewStorePurge(TENANT);
    expect(result).toEqual({ ok: false, message: expect.stringMatching(/permission/) });
    expect(fetchStorePurgePreview).not.toHaveBeenCalled();
    expect(auditRows().map((r) => r[1])).toContain("capability.refused.verb");
  });

  it("says a store that no longer exists is already gone", async () => {
    vi.mocked(fetchStorePurgePreview).mockRejectedValue(
      apiError(404, "NOT_FOUND", "no such store (it may already be deleted)"),
    );
    await expect(previewStorePurge(TENANT)).resolves.toMatchObject({ ok: false, gone: true });
  });

  it("does not read a codeless 404 (no route) as already deleted", async () => {
    vi.mocked(fetchStorePurgePreview).mockRejectedValue(new PlatformApiError("tenants: response was not JSON", 404));
    const result = await previewStorePurge(TENANT);
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toMatchObject({ gone: true });
  });
});

describe("purgeStore", () => {
  it("deletes, then writes the console's own audit row with the count", async () => {
    vi.mocked(postStorePurge).mockResolvedValue({ tenantName: "Acme", totalRows: 12, purgedAt: "x" });
    await expect(purgeStore(INPUT)).resolves.toEqual({ ok: true, totalRows: 12 });

    const rows = auditRows();
    expect(rows).toHaveLength(1);
    const [actor, action, target, , metadata] = rows[0];
    expect(actor).toBe("op-1");
    expect(action).toBe("mark8ly.tenant.purge");
    expect(target).toBe(`Acme (${TENANT})`);
    expect(JSON.parse(String(metadata))).toEqual({ total_rows: 12 });
  });

  it("checks platform and hard-delete before sending", async () => {
    vi.mocked(postStorePurge).mockResolvedValue({ tenantName: "Acme", totalRows: 1, purgedAt: "x" });
    await purgeStore(INPUT);
    const checked = vi.mocked(checkOperatorCapabilityLive).mock.calls.map(([, c]) => c);
    expect(checked).toEqual(expect.arrayContaining(["platform", "hard-delete"]));
  });

  // Review focus 2: refused at the console, and the refusal is audited.
  it("refuses without hard-delete, sends nothing, and audits the refusal", async () => {
    refuse("hard-delete");
    const result = await purgeStore(INPUT);
    expect(result).toMatchObject({ ok: false, kind: "refused", message: expect.stringMatching(/permission/) });
    expect(postStorePurge).not.toHaveBeenCalled();
    const rows = auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0][1]).toBe("capability.refused");
    expect(rows[0][2]).toBe(TENANT);
    expect(JSON.parse(String(rows[0][4]))).toEqual({ hard_delete: 1 });
  });

  // ...and refused at platform-api, also audited.
  it("audits a refusal from platform-api as a capability refusal", async () => {
    vi.mocked(postStorePurge).mockRejectedValue(apiError(403, "FORBIDDEN", "missing capability"));
    const result = await purgeStore(INPUT);
    expect(result).toMatchObject({ ok: false, kind: "refused" });
    expect(auditRows().map((r) => r[1])).toEqual(["capability.refused"]);
  });

  // Review focus 3: the slugs sent are exactly the ones given (the preview's).
  it("sends the store slugs it was given, unchanged", async () => {
    vi.mocked(postStorePurge).mockResolvedValue({ tenantName: "Acme", totalRows: 1, purgedAt: "x" });
    await purgeStore({ ...INPUT, storeSlugs: ["acme", "acme-outlet"] });
    expect(vi.mocked(postStorePurge).mock.calls[0][0].storeSlugs).toEqual(["acme", "acme-outlet"]);
  });

  // Review focus 5: erasure free text is neither sent nor audited.
  it("drops free text on an erasure request before it reaches the wire or the audit log", async () => {
    vi.mocked(postStorePurge).mockResolvedValue({ tenantName: "Acme", totalRows: 1, purgedAt: "x" });
    await purgeStore({ ...INPUT, reasonCode: "erasure_request", reason: "Jane Doe, jane@example.test" });
    expect(vi.mocked(postStorePurge).mock.calls[0][0].reason).toBe("");
    expect(JSON.stringify(vi.mocked(tesserixQuery).mock.calls)).not.toContain("Jane");
  });

  it("sends a stale preview back to step one with platform-api's sentence", async () => {
    vi.mocked(postStorePurge).mockRejectedValue(
      apiError(409, "CONFLICT", "the store changed since the preview — review it again"),
    );
    await expect(purgeStore(INPUT)).resolves.toEqual({
      ok: false,
      kind: "stale",
      message: "the store changed since the preview — review it again",
    });
    expect(auditRows()).toHaveLength(0);
  });

  it("sends a store that is no longer suspended back to step one too", async () => {
    vi.mocked(postStorePurge).mockRejectedValue(apiError(409, "CONFLICT", "only a suspended store can be deleted"));
    await expect(purgeStore(INPUT)).resolves.toMatchObject({ ok: false, kind: "stale" });
  });

  // Review focus 4: a retry after success reads as already deleted.
  it("reads a 404 from platform-api as already deleted", async () => {
    vi.mocked(postStorePurge).mockRejectedValue(apiError(404, "NOT_FOUND", "no such store (it may already be deleted)"));
    await expect(purgeStore(INPUT)).resolves.toMatchObject({ ok: false, kind: "gone" });
  });

  it("does not read a codeless 404 as already deleted", async () => {
    vi.mocked(postStorePurge).mockRejectedValue(new PlatformApiError("tenants: response was not JSON", 404));
    await expect(purgeStore(INPUT)).resolves.toMatchObject({ ok: false, kind: "error" });
  });

  it("reports local cleanup still running as a deletion, and audits it", async () => {
    vi.mocked(postStorePurge).mockRejectedValue(
      apiError(502, "EXTERNAL_SERVICE_ERROR", "deleted, but mark8ly's local cleanup is still running; it retries on its own"),
    );
    const result = await purgeStore(INPUT);
    expect(result).toEqual({ ok: true, totalRows: null, warning: expect.stringMatching(/cleanup is still running/) });
    const rows = auditRows();
    expect(rows.map((r) => r[1])).toEqual(["mark8ly.tenant.purge"]);
    expect(JSON.parse(String(rows[0][4]))).toEqual({ purge_incomplete: 1 });
  });

  // The store is gone, so the dialog treats it as a deletion with a warning.
  it("audits a deletion mark8ly could not audit, and reports it as a deletion with a warning", async () => {
    vi.mocked(postStorePurge).mockRejectedValue(
      apiError(500, "INTERNAL_SERVER_ERROR", "deleted, but mark8ly could not write its audit row"),
    );
    const result = await purgeStore(INPUT);
    expect(result).toEqual({ ok: true, totalRows: null, warning: expect.stringMatching(/could not write its audit row/) });
    const rows = auditRows();
    expect(rows.map((r) => r[1])).toEqual(["mark8ly.tenant.purge"]);
    expect(JSON.parse(String(rows[0][4]))).toEqual({ purge_unaudited: 1 });
  });

  // platform-api's federation call timed out (503), or the console never got
  // platform-api's answer: mark8ly may still have finished, so this is recorded.
  it.each([
    ["a 503 from platform-api", apiError(503, "SERVICE_UNAVAILABLE", "mark8ly did not complete the store purge")],
    ["a gateway timeout", new PlatformApiError("tenants: response was not JSON", 504)],
    ["a transport failure", new PlatformApiError("tenants: request failed (socket hang up)", undefined, { cause: new Error("socket hang up") })],
  ])("records %s as an unconfirmed deletion", async (_label, error) => {
    vi.mocked(postStorePurge).mockRejectedValue(error);
    const result = await purgeStore(INPUT);
    expect(result).toEqual({
      ok: false,
      kind: "unconfirmed",
      message: expect.stringMatching(/may or may not have finished/),
    });
    const rows = auditRows();
    expect(rows.map((r) => r[1])).toEqual(["mark8ly.tenant.purge"]);
    expect(rows[0][2]).toBe(TENANT);
    expect(JSON.parse(String(rows[0][4]))).toEqual({ purge_unconfirmed: 1 });
  });

  it("does not record a failure before anything was sent as unconfirmed", async () => {
    vi.mocked(postStorePurge).mockRejectedValue(
      new PlatformApiError("tenants: could not obtain a platform API access token for this session"),
    );
    await expect(purgeStore(INPUT)).resolves.toMatchObject({ ok: false, kind: "error" });
    expect(auditRows()).toHaveLength(0);
  });

  it("does not record a 4xx refusal as a deletion", async () => {
    vi.mocked(postStorePurge).mockRejectedValue(apiError(400, "VALIDATION_FAILED", "mark8ly refused the request: invalid_request"));
    await expect(purgeStore(INPUT)).resolves.toMatchObject({ ok: false, kind: "error" });
    expect(auditRows()).toHaveLength(0);
  });

  it("does not claim a deletion for any other 500", async () => {
    vi.mocked(postStorePurge).mockRejectedValue(apiError(500, "INTERNAL_SERVER_ERROR", "boom"));
    await expect(purgeStore(INPUT)).resolves.toMatchObject({ ok: false, kind: "error" });
    expect(auditRows()).toHaveLength(0);
  });

  it("passes on the 501 sentence", async () => {
    vi.mocked(postStorePurge).mockRejectedValue(apiError(501, "NOT_IMPLEMENTED", "mark8ly does not offer store deletion"));
    await expect(purgeStore(INPUT)).resolves.toEqual({
      ok: false,
      kind: "error",
      message: "mark8ly does not offer store deletion",
    });
  });
});
