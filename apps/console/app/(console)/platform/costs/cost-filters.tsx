"use client";

import { FilterBar, useUrlFilters, type FilterDescriptor, type FilterValues } from "@/components/kit/filter-bar";
import { FilterChips } from "@/components/kit/filter-chips";

/**
 * Account and product filters over the costs table, kept in the page's query
 * string. `values` are the filters the server applied, never what the URL
 * happens to say, as the tenant directory does.
 */
export function CostFilters({
  descriptors,
  values,
}: {
  readonly descriptors: FilterDescriptor[];
  readonly values: FilterValues;
}) {
  const { set, clear } = useUrlFilters(descriptors);
  return (
    <div className="flex flex-col gap-2">
      <FilterBar descriptors={descriptors} values={values} onChange={set} onClear={clear} />
      <FilterChips descriptors={descriptors} values={values} onRemove={(key) => set(key, "")} />
    </div>
  );
}
