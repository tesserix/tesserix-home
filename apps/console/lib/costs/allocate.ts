import type { TenantUsage } from "../tenant-usage";

/**
 * Splits one month of mark8ly production's AWS bill, per service, across its
 * stores by usage (issue #721, weights approved 2026-12-15). Pure.
 *
 * Storage by media, email by sends, the domain services by custom domains;
 * every other service half evenly across active stores and half by orders. A
 * driver nobody used falls back to an even split across active stores, so the
 * whole bill is always allocated while any store is active.
 */

export type UsageDriver = "mediaBytes" | "emailsSent" | "customDomains";

export const SERVICE_DRIVERS: Readonly<Record<string, UsageDriver>> = {
  "Amazon Simple Storage Service": "mediaBytes",
  "Amazon Simple Email Service": "emailsSent",
  "Amazon CloudFront": "customDomains",
  "Amazon Route 53": "customDomains",
  "AWS Certificate Manager": "customDomains",
};

export interface TenantCost {
  readonly tenantId: string;
  /** USD, unrounded. */
  readonly cost: number;
}

/** One entry per tenant, in input order; empty when no tenant is active (nothing is allocated). */
export function allocateTenantCosts(serviceCosts: Record<string, number>, tenants: readonly TenantUsage[]): TenantCost[] {
  const active = tenants.map((t): number => (t.status === "active" ? 1 : 0));
  const activeCount = active.reduce((a, b) => a + b, 0);
  if (activeCount === 0) return [];
  const cost = tenants.map(() => 0);

  const split = (amount: number, weights: number[]) => {
    const total = weights.reduce((a, b) => a + b, 0);
    const [w, sum] = total > 0 ? [weights, total] : [active, activeCount];
    w.forEach((x, i) => (cost[i] += (amount * x) / sum));
  };

  for (const [service, amount] of Object.entries(serviceCosts)) {
    const driver = SERVICE_DRIVERS[service];
    if (driver) {
      split(amount, tenants.map((t) => t[driver]));
    } else {
      split(amount / 2, active);
      split(amount / 2, tenants.map((t) => t.orders));
    }
  }
  return tenants.map((t, i) => ({ tenantId: t.tenantId, cost: cost[i] }));
}
