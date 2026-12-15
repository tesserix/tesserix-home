"use client";

import { X } from "lucide-react";
import type { FilterDescriptor, FilterValues } from "./filter-bar";

/**
 * The active filters as removable chips, beside a `FilterBar`: what is in
 * effect at a glance, and one click to drop a single filter. Renders nothing
 * when no filter is set.
 */
export function FilterChips({
  descriptors,
  values,
  onRemove,
}: {
  descriptors: readonly FilterDescriptor[];
  values: FilterValues;
  onRemove(key: string): void;
}) {
  const active = descriptors.filter((d) => values[d.key]);
  if (active.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-2" aria-label="Active filters">
      {active.map((d) => {
        const value = values[d.key];
        const text = `${d.label}: ${d.options?.find((o) => o.value === value)?.label ?? value}`;
        return (
          <li key={d.key}>
            <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2.5 py-0.5 text-xs">
              <span>{text}</span>
              <button
                type="button"
                aria-label={`Remove ${text}`}
                onClick={() => onRemove(d.key)}
                className="rounded-full p-0.5 text-muted-foreground hover:bg-background hover:text-foreground"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </span>
          </li>
        );
      })}
    </ul>
  );
}
