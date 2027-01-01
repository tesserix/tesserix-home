"use client";

import { useState } from "react";
import {
  BulkActionsBar,
  Checkbox,
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@tesserix/web";
import { ArrowDown, ArrowUp, ChevronsUpDown } from "lucide-react";
import { SurfaceStateView, type SurfaceState } from "./states";

export interface Column<T> {
  key: string;
  header: string;
  sortable?: boolean;
  cell: (row: T) => React.ReactNode;
  /** Classes for the column's header and cells, e.g. a width or `text-right`. */
  className?: string;
}

export interface SortSpec {
  key: string;
  dir: "asc" | "desc";
}

export interface BulkAction {
  id: string;
  label: string;
  destructive?: boolean;
  run(ids: string[]): Promise<void>;
}

export type BulkActionOutcome =
  | { ok: true }
  | { ok: false; message: string };

const BULK_ACTION_FALLBACK_MESSAGE = "The action failed. Nothing was changed for certain — re-check the selected rows.";

/**
 * Runs a bulk action and converts a rejection into a value.
 *
 * A bulk action that rejects must never become an unhandled promise
 * rejection: the operator would see the bar re-enable with the selection
 * intact and no indication of whether the work happened. On a destructive
 * action that ambiguity is dangerous, so the failure is captured here and
 * reported to the caller instead of escaping.
 */
export async function runBulkAction(
  action: Pick<BulkAction, "run">,
  ids: string[],
): Promise<BulkActionOutcome> {
  try {
    await action.run(ids);
    return { ok: true };
  } catch (error: unknown) {
    const message =
      error instanceof Error && error.message ? error.message : BULK_ACTION_FALLBACK_MESSAGE;
    return { ok: false, message };
  }
}

export interface ConsoleDataTableProps<T> {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  /**
   * Accessible name for a row's selection checkbox. `rowKey` is an opaque
   * composite key — `(run_id, gate_name)` — so defaulting to it makes a screen
   * reader announce "Select row run-1:gate-a" before a destructive bulk
   * action. Surfaces should pass something a human recognises.
   */
  rowLabel?: (row: T) => string;
  total: number;
  page: number;
  pageSize: number;
  onPageChange(page: number): void;
  sort?: SortSpec;
  onSortChange?(s: SortSpec): void;
  state: SurfaceState;
  emptyMessage: string;
  /** Accessible name for the grid. Defaults to "Results". */
  label?: string;
  selection?: { selected: Set<string>; onChange(s: Set<string>): void };
  bulkActions?: BulkAction[];
  /** Notified when a bulk action fails, in addition to the inline message. */
  onActionError?(actionId: string, message: string): void;
  onRetry?: () => void;
  onClearFilters?: () => void;
  /** Hide the "Showing … / Page … of …" bar, for a table that always fits on one page. */
  hidePager?: boolean;
  /** Fixed table layout: widths come from each column's className, so tables with the same columns line up. */
  fixedLayout?: boolean;
}

/** Accessible name for the grid, so a screen-reader user knows what they landed in. */
const DEFAULT_TABLE_LABEL = "Results";

/**
 * The sort a click on `key` should move to: the same column flips direction,
 * a new column starts ascending.
 *
 * Exported so a surface that hand-rolls its own table — `OrganisationsView`,
 * which keeps `ResultPager`'s link controls and so cannot adopt this
 * component — writes the toggle once rather than restating it.
 */
export function nextSort(current: SortSpec | undefined, key: string): SortSpec {
  if (current?.key === key) {
    return { key, dir: current.dir === "asc" ? "desc" : "asc" };
  }
  return { key, dir: "asc" };
}

/** Exported alongside `nextSort`, and for the same reason. */
export function SortIndicator({ sort, columnKey }: { sort?: SortSpec; columnKey: string }) {
  if (sort?.key !== columnKey) {
    return <ChevronsUpDown className="h-3.5 w-3.5 opacity-40" aria-hidden="true" />;
  }
  return sort.dir === "asc" ? (
    <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
  ) : (
    <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
  );
}

/**
 * Server-driven table. It never sorts or paginates in memory — `rows` is
 * exactly the page the caller fetched, and every interaction is reported
 * upward through `onPageChange`/`onSortChange`.
 *
 * Built alongside `@tesserix/web`'s `DataTable` rather than on top of it:
 * that one is entirely client-side and has no notion of a total count or a
 * page change, so a server-paged surface cannot be expressed with it.
 */
export function ConsoleDataTable<T>({
  columns,
  rows,
  rowKey,
  rowLabel,
  total,
  page,
  pageSize,
  onPageChange,
  sort,
  onSortChange,
  state,
  emptyMessage,
  label,
  selection,
  bulkActions,
  onActionError,
  onRetry,
  onClearFilters,
  hidePager,
  fixedLayout,
}: ConsoleDataTableProps<T>) {
  const [runningAction, setRunningAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  if (state.kind !== "ready") {
    return (
      <SurfaceStateView
        state={state}
        emptyMessage={emptyMessage}
        onRetry={onRetry}
        onClearFilters={onClearFilters}
      />
    );
  }

  const pageKeys = rows.map(rowKey);
  const selected = selection?.selected ?? new Set<string>();
  const allOnPageSelected = pageKeys.length > 0 && pageKeys.every((key) => selected.has(key));
  const someOnPageSelected = pageKeys.some((key) => selected.has(key));

  function toggleRow(key: string, checked: boolean) {
    if (!selection) return;
    const next = new Set(selection.selected);
    if (checked) {
      next.add(key);
    } else {
      next.delete(key);
    }
    selection.onChange(next);
  }

  function togglePage(checked: boolean) {
    if (!selection) return;
    const next = new Set(selection.selected);
    for (const key of pageKeys) {
      if (checked) {
        next.add(key);
      } else {
        next.delete(key);
      }
    }
    selection.onChange(next);
  }

  async function dispatchBulkAction(actionId: string) {
    const action = bulkActions?.find((candidate) => candidate.id === actionId);
    if (!action || !selection) return;

    setRunningAction(actionId);
    setActionError(null);
    const outcome = await runBulkAction(action, [...selection.selected]);
    setRunningAction(null);

    if (outcome.ok) {
      selection.onChange(new Set());
      return;
    }
    // Keep the selection intact on failure: the operator needs the same rows
    // still selected to retry, and clearing them would imply the work landed.
    setActionError(outcome.message);
    onActionError?.(actionId, outcome.message);
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const firstRow = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const lastRow = Math.min(page * pageSize, total);
  const showBulkBar = Boolean(bulkActions?.length) && selected.size > 0;

  return (
    <div className="space-y-3">
      {showBulkBar ? (
        <div className="space-y-2">
          <BulkActionsBar
            selectedCount={selected.size}
            actions={(bulkActions ?? []).map((action) => ({
              id: action.id,
              label: action.label,
              dangerous: action.destructive,
              disabled: runningAction !== null,
            }))}
            onAction={(actionId) => void dispatchBulkAction(actionId)}
            onClearSelection={() => {
              setActionError(null);
              selection?.onChange(new Set());
            }}
          />
          {actionError ? (
            <p
              role="alert"
              className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"
            >
              {actionError}
            </p>
          ) : null}
        </div>
      ) : null}

      <Table
        aria-label={label ?? DEFAULT_TABLE_LABEL}
        className={fixedLayout ? "table-fixed" : undefined}
      >
        <TableHeader>
          <TableRow>
            {selection ? (
              <TableHead className="w-10">
                <Checkbox
                  aria-label="Select all rows on this page"
                  checked={
                    allOnPageSelected ? true : someOnPageSelected ? "indeterminate" : false
                  }
                  onCheckedChange={(checked) => togglePage(checked === true)}
                />
              </TableHead>
            ) : null}
            {columns.map((column) => {
              const sorted = sort?.key === column.key;
              const canSort = Boolean(column.sortable && onSortChange);
              return (
                <TableHead
                  key={column.key}
                  className={column.className}
                  // "none" on an inactive sortable column is what tells
                  // assistive tech the column *can* be sorted; omitting the
                  // attribute makes it indistinguishable from a static one.
                  aria-sort={
                    sorted
                      ? sort?.dir === "asc"
                        ? "ascending"
                        : "descending"
                      : canSort
                        ? "none"
                        : undefined
                  }
                >
                  {canSort ? (
                    <button
                      type="button"
                      className="inline-flex items-center gap-1 hover:text-foreground"
                      onClick={() => onSortChange?.(nextSort(sort, column.key))}
                    >
                      {column.header}
                      <SortIndicator sort={sort} columnKey={column.key} />
                    </button>
                  ) : (
                    column.header
                  )}
                </TableHead>
              );
            })}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => {
            const key = rowKey(row);
            return (
              <TableRow key={key} data-state={selected.has(key) ? "selected" : undefined}>
                {selection ? (
                  <TableCell className="w-10">
                    <Checkbox
                      aria-label={`Select ${rowLabel ? rowLabel(row) : `row ${key}`}`}
                      checked={selected.has(key)}
                      onCheckedChange={(checked) => toggleRow(key, checked === true)}
                    />
                  </TableCell>
                ) : null}
                {columns.map((column) => (
                  <TableCell key={column.key} className={column.className}>
                    {column.cell(row)}
                  </TableCell>
                ))}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>

      {hidePager ? null : (
        <div className="flex items-center justify-between">
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {`Showing ${firstRow}–${lastRow} of ${total}`}
          </p>
          <Pagination>
            <PaginationContent>
              <PaginationItem>
                <PaginationPrevious
                  disabled={page <= 1}
                  onClick={() => onPageChange(page - 1)}
                />
              </PaginationItem>
              <PaginationItem>
                <span className="px-3 text-sm text-muted-foreground">
                  {`Page ${page} of ${totalPages}`}
                </span>
              </PaginationItem>
              <PaginationItem>
                <PaginationNext
                  disabled={page >= totalPages}
                  onClick={() => onPageChange(page + 1)}
                />
              </PaginationItem>
            </PaginationContent>
          </Pagination>
        </div>
      )}
    </div>
  );
}
