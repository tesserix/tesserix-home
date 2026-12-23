// A product's maintenance switch (mark8ly#1576), as the console reads and
// changes it. The API contract is docs/MAINTENANCE-API.md.

/** The parts of a product maintenance can close, in display order. */
export const MAINTENANCE_SURFACES = ["storefront", "admin", "onboarding"] as const;
export type MaintenanceSurface = (typeof MAINTENANCE_SURFACES)[number];

/** Each environment has its own switch; a product's development callers read development. */
export const MAINTENANCE_ENVIRONMENTS = ["production", "development"] as const;
export type MaintenanceEnvironment = (typeof MAINTENANCE_ENVIRONMENTS)[number];

/** Matches the API's bound and the column's CHECK. */
export const MAX_MAINTENANCE_MESSAGE = 280;

export interface MaintenanceState {
  active: boolean;
  surfaces: MaintenanceSurface[];
  message: string | null;
  ends_at: string | null;
  /** Null only when the product has never been switched. */
  updated_at: string | null;
}

/** One change, newest first. Operators only: it names who made it. */
export interface MaintenanceChange {
  active: boolean;
  surfaces: MaintenanceSurface[];
  message: string | null;
  ends_at: string | null;
  changed_by: string;
  changed_at: string;
}

export interface MaintenanceChangeRequest {
  active: boolean;
  surfaces: MaintenanceSurface[];
  message: string | null;
  ends_at: string | null;
}

/** "storefront, admin and onboarding". */
export function listSurfaces(surfaces: readonly string[]): string {
  if (surfaces.length <= 1) return surfaces.join("");
  return `${surfaces.slice(0, -1).join(", ")} and ${surfaces[surfaces.length - 1]}`;
}
