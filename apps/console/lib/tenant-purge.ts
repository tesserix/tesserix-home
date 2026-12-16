/**
 * Deleting a mark8ly store: types, parsers and the request body.
 *
 * No imports, so the client dialog can use it without pulling server code
 * into the browser bundle (the rule `platform-api-error.ts` explains).
 */

export interface StorePurgeTable {
  readonly table: string;
  readonly rows: number;
}

/** What a deletion would remove, as platform-api reports it. */
export interface StorePurgePreview {
  readonly tenantId: string;
  readonly tenantName: string;
  readonly status: string;
  /** Sent back unchanged as the purge's confirmation; never edited. */
  readonly storeSlugs: readonly string[];
  readonly tables: readonly StorePurgeTable[];
  readonly totalRows: number;
}

export interface StorePurgeResult {
  readonly tenantName: string;
  readonly totalRows: number;
  readonly purgedAt: string;
}

export interface StorePurgeInput {
  /** The namespaced `<source>:<id>` the directory renders. */
  readonly tenantId: string;
  /** The preview's slugs, verbatim. */
  readonly storeSlugs: readonly string[];
  readonly reasonCode: string;
  readonly reason: string;
}

/** mark8ly's six purge reasons, with the words an operator reads. */
export const PURGE_REASON_CODES: readonly { readonly code: string; readonly label: string }[] = [
  { code: "merchant_request", label: "The merchant asked us to delete it" },
  { code: "erasure_request", label: "A legal data erasure request" },
  { code: "fraud", label: "Confirmed fraud" },
  { code: "abandoned", label: "Abandoned: onboarding was never finished" },
  { code: "legal", label: "Another legal or regulatory demand" },
  { code: "operator_error", label: "Created by mistake, or a test store" },
];

/** The reason whose free text is never kept, and so never sent. */
export const ERASURE_REQUEST = "erasure_request";

/** Matches platform-api's and mark8ly's limit, in characters. */
export const MAX_PURGE_REASON = 500;

/** Only a suspended store can be deleted. */
export function isPurgeable(status: string): boolean {
  return status.trim().toLowerCase() === "suspended";
}

/**
 * The POST body. The free text is dropped on an erasure request here, at the
 * wire, so no caller can forget to.
 */
export function purgeRequestBody(input: Omit<StorePurgeInput, "tenantId">): {
  store_slugs: string[];
  reason_code: string;
  reason?: string;
} {
  const reason = input.reasonCode === ERASURE_REQUEST ? "" : input.reason.trim();
  return {
    store_slugs: [...input.storeSlugs],
    reason_code: input.reasonCode,
    ...(reason ? { reason } : {}),
  };
}

function fail(what: string): never {
  throw new Error(`store purge: ${what}`);
}

function record(raw: unknown, what: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null) fail(`${what} is not an object`);
  return raw as Record<string, unknown>;
}

function str(o: Record<string, unknown>, key: string): string {
  const v = o[key];
  if (typeof v !== "string") fail(`${key} is not a string`);
  return v;
}

function count(o: Record<string, unknown>, key: string): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isFinite(v)) fail(`${key} is not a number`);
  return v;
}

/** A missing table list is "no rows" (Go encodes an empty slice as null). */
function tables(raw: unknown): StorePurgeTable[] {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw)) fail("tables is not an array");
  return raw.map((t) => {
    const o = record(t, "a table");
    return { table: str(o, "table"), rows: count(o, "rows") };
  });
}

/**
 * Strict on `store_slugs`: they are what the purge sends back as its
 * confirmation, so a preview that cannot vouch for them must not arm one.
 */
export function parseStorePurgePreview(raw: unknown): StorePurgePreview {
  const o = record(raw, "preview");
  const slugs = o.store_slugs;
  if (!Array.isArray(slugs) || !slugs.every((s) => typeof s === "string")) {
    fail("store_slugs is not a list of strings");
  }
  return {
    tenantId: str(o, "tenant_id"),
    tenantName: str(o, "tenant_name"),
    status: str(o, "status"),
    storeSlugs: slugs as string[],
    tables: tables(o.tables),
    totalRows: count(o, "total_rows"),
  };
}

export function parseStorePurgeResult(raw: unknown): StorePurgeResult {
  const o = record(raw, "result");
  return {
    tenantName: str(o, "tenant_name"),
    totalRows: count(o, "total_rows"),
    purgedAt: typeof o.purged_at === "string" ? o.purged_at : "",
  };
}
