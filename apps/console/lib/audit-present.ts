import type { SourcedAuditEntry } from "./audit";
import { describeEntry, type ActorLabelLike, type DescribedEntry } from "./audit-describe";

/**
 * The audit page's read model: each row described in plain words, the
 * person and action filters applied to the loaded rows, and the people present
 * offered as filter options. Pure; the page resolves actors and keys first.
 */

export const ACTION_FAMILIES = [
  { value: "crm", label: "CRM" },
  { value: "keys", label: "Keys" },
  { value: "billing", label: "Billing" },
  { value: "refusals", label: "Access refused" },
  { value: "products", label: "Product actions" },
] as const;
export type ActionFamily = (typeof ACTION_FAMILIES)[number]["value"];

export function isActionFamily(value: string): value is ActionFamily {
  return ACTION_FAMILIES.some((f) => f.value === value);
}

export function actionFamily(entry: SourcedAuditEntry): ActionFamily {
  if (entry.source !== "console") return "products";
  if (entry.action.startsWith("capability.refused")) return "refusals";
  if (entry.action.startsWith("crm.key.") || entry.action.startsWith("auth.passkey.")) return "keys";
  if (entry.action.startsWith("billing.")) return "billing";
  return "crm";
}

export interface TimelineFilters {
  actor?: string;
  action?: ActionFamily;
}

export function presentTimeline(
  rows: readonly SourcedAuditEntry[],
  actors: ReadonlyMap<string, ActorLabelLike>,
  keys: ReadonlyMap<string, string>,
  filters: TimelineFilters,
): {
  entries: SourcedAuditEntry[];
  described: Record<string, DescribedEntry>;
  actorOptions: { value: string; label: string }[];
} {
  const labelOf = (actor: string) => actors.get(actor)?.label ?? actor;
  const actorOptions = [...new Set(rows.map((r) => r.actor))]
    .map((value) => ({ value, label: labelOf(value) }))
    .sort((a, b) => a.label.localeCompare(b.label));

  const entries = rows.filter(
    (r) => (!filters.actor || r.actor === filters.actor) && (!filters.action || actionFamily(r) === filters.action),
  );
  const described = Object.fromEntries(entries.map((e) => [e.id, describeEntry(e, actors, keys)]));
  return { entries, described, actorOptions };
}
