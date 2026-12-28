/**
 * One month of each mark8ly tenant's usage — platform-api's `tenantusage`
 * module, proxying mark8ly's `GET /admin/usage`. The drivers the per-store
 * cost estimates split the AWS bill by (lib/costs/allocate.ts).
 *
 * No imports: client components may import the types.
 */

export interface TenantUsage {
  readonly tenantId: string;
  readonly slug: string;
  /** mark8ly's vocabulary: active | suspended | archived. */
  readonly status: string;
  readonly orders: number;
  readonly emailsSent: number;
  readonly mediaBytes: number;
  readonly customDomains: number;
  /** Estimated AI setup spend in USD (AI gateway, not AWS); absent = mark8ly does not report it yet. */
  readonly aiUsd?: number;
}

export interface TenantUsageReport {
  readonly month: string;
  readonly generatedAt: string;
  readonly tenants: readonly TenantUsage[];
}

const DRIVERS = ["orders", "emailsSent", "mediaBytes", "customDomains"] as const;

/** Throws on anything that isn't the contract: a wrong number would be a confident wrong split. */
export function parseTenantUsage(value: unknown): TenantUsageReport {
  const v = record(value, "usage");
  if (!Array.isArray(v.tenants)) throw new Error("tenant usage: tenants is not an array");
  return {
    month: text(v.month, "month"),
    generatedAt: text(v.generatedAt, "generatedAt"),
    tenants: v.tenants.map((item, i) => {
      const t = record(item, `tenants[${i}]`);
      const counts = Object.fromEntries(
        DRIVERS.map((d) => {
          const n = t[d];
          if (typeof n !== "number" || !Number.isFinite(n) || n < 0) throw new Error(`tenant usage: tenants[${i}].${d} is not a count`);
          return [d, n];
        }),
      ) as Record<(typeof DRIVERS)[number], number>;
      return {
        tenantId: text(t.tenantId, `tenants[${i}].tenantId`),
        slug: typeof t.slug === "string" ? t.slug : "",
        status: text(t.status, `tenants[${i}].status`),
        ...counts,
        ...aiUsd(t.aiUsd, i),
      };
    }),
  };
}

/** Optional, so an older mark8ly still parses; present but not a non-negative number is still a contract break. */
function aiUsd(value: unknown, i: number): { aiUsd?: number } {
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`tenant usage: tenants[${i}].aiUsd is not an amount`);
  return { aiUsd: value };
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`tenant usage: ${what} is not an object`);
  return value as Record<string, unknown>;
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value === "") throw new Error(`tenant usage: ${what} is missing`);
  return value;
}
