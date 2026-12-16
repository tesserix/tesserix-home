import type { EstateTenant } from "./tenants";

/** mark8ly's tenant id (without the console's `mark8ly:` namespace) → name. */
export function storeNameMap(tenants: readonly EstateTenant[]): Record<string, string> {
  const names: Record<string, string> = {};
  for (const t of tenants) {
    if (t.source === "mark8ly" && t.id.startsWith("mark8ly:")) names[t.id.slice("mark8ly:".length)] = t.name;
  }
  return names;
}
