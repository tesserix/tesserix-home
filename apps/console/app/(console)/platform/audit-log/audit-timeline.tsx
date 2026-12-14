"use client";

import {
  AuditLogViewer,
  Badge,
  Callout,
  CalloutDescription,
  CalloutTitle,
} from "@tesserix/web";
import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle } from "lucide-react";
import {
  FilterBar,
  useUrlFilters,
  type FilterDescriptor,
  type FilterValues,
} from "@/components/kit/filter-bar";
import { SurfaceStateView } from "@/components/kit/states";
import type { SurfaceState } from "@/components/kit/surface-state";
import type { AuditSourceFailure, SourcedAuditEntry } from "@/lib/audit";
import { sourceLabel } from "@/lib/audit";
import type { DescribedEntry } from "@/lib/audit-describe";
import { AuditMetadata } from "./audit-metadata";

/**
 * The client half of the audit timeline.
 *
 * A client component for one reason: the design-system components it renders
 * come from `@tesserix/web`, whose barrel is `"use client"`, and `FilterBar`
 * takes callbacks a server component cannot supply. The page itself stays a
 * server component so both reads happen on the server — the same split as
 * `tickets/queue-view.tsx`.
 */

/**
 * A source that could not be read at all.
 *
 * Distinct from `AuditSourceFailure`, which the aggregate endpoint reports for
 * a source that failed WITHIN an otherwise successful response. This one is a
 * whole read that threw, so it carries a `SurfaceState` and gets the kit's
 * standard rendering — which is how a 501 reaches the operator as
 * "instrumentation unavailable" rather than as a retryable error.
 */
export interface SourceNotice {
  readonly source: string;
  readonly label: string;
  readonly state: SurfaceState;
}

export interface AuditTimelineProps {
  /** Each row in plain words, keyed by entry id (`lib/audit-present.ts`). A
   *  row without one renders as recorded. */
  described?: Readonly<Record<string, DescribedEntry>>;
  /** For tests; the browser's own zone otherwise. */
  timeZone?: string;
  descriptors: FilterDescriptor[];
  /** The filters the server actually applied — see QueueView's `values`. */
  values: FilterValues;
  entries: SourcedAuditEntry[];
  state: SurfaceState;
  emptyMessage: string;
  /** Sources whose read failed outright. */
  notices: readonly SourceNotice[];
  /** Sources the aggregate endpoint could not read, from its own `failures`. */
  failures: readonly AuditSourceFailure[];
  /** What the timeline does and does not reach back to. */
  scopeNote: string;
}

/**
 * The "this timeline is incomplete" banner.
 *
 * Exported so a test can assert it renders the source AND the reason, and so
 * the no-failures case can be asserted to render nothing at all — a test that
 * only checks the surface "renders without error" passes just as happily when
 * the failure list is dropped on the floor, which is the bug worth guarding.
 *
 * Why it exists at all: a reader draws conclusions from what is ABSENT from an
 * audit log. A timeline that quietly omits Kora tells them Kora recorded
 * nothing, which is a stronger and more wrong claim than any error message.
 */
export function IncompleteSources({
  failures,
}: {
  failures: readonly AuditSourceFailure[];
}) {
  if (failures.length === 0) return null;
  return (
    <Callout variant="warning">
      <div className="flex items-center gap-2">
        <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
        <CalloutTitle>This timeline is incomplete</CalloutTitle>
      </div>
      <CalloutDescription>
        {failures.length === 1
          ? "One source could not be read. Events it recorded are missing from the list below."
          : `${failures.length} sources could not be read. Events they recorded are missing from the list below.`}
      </CalloutDescription>
      <ul className="mt-2 space-y-1 text-sm">
        {failures.map((failure) => (
          <li key={failure.source}>
            <span className="font-medium">{sourceLabel(failure.source)}</span>
            {" — "}
            {failure.message}
          </li>
        ))}
      </ul>
    </Callout>
  );
}

/**
 * The Source cell for a row, passed to `AuditLogViewer`'s `renderSource`.
 *
 * `sr-only` label because a bare "Fe3dr" badge is unambiguous to a sighted
 * reader scanning a column and meaningless read aloud in sequence.
 *
 * A `Badge`, not bare text: the viewer's default renders `source` as plain
 * muted text next to the timestamp, where it reads as part of the timestamp.
 * `Badge` is a `<span>`, so it nests legally inside the `<span>` the viewer
 * wraps this in.
 */
function renderSource(source: string) {
  return (
    <Badge variant="secondary">
      <span className="sr-only">Source: </span>
      {sourceLabel(source)}
    </Badge>
  );
}

/**
 * Reshapes entries for `AuditLogViewer`: `metadata` becomes `detail`.
 *
 * The viewer renders `entry.metadata` inline and ALWAYS EXPANDED whenever it
 * is set — that check is independent of `detail`, so passing `metadata`
 * through unchanged would render the same content twice: once raw and
 * inline (the legacy path, kept for callers who never adopted the
 * disclosure), once formatted behind the new collapsed control. Moving it
 * into `detail` and dropping `metadata` is what actually relocates it rather
 * than duplicating it.
 *
 * `detail` is `undefined`, not an empty `<AuditMetadata>`, when there is no
 * metadata — the viewer renders a disclosure control only when `detail` is
 * present, and most `console_audit_log` rows carry none. A disclosure with
 * nothing behind it is a control that promises detail and delivers none.
 *
 * See `audit-metadata.tsx` for why the content is not the raw JSON string.
 */
function toViewerEntries(
  entries: readonly SourcedAuditEntry[],
  described: Readonly<Record<string, DescribedEntry>> | undefined,
  timeZone: string | undefined,
) {
  const format = new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone,
  });
  return entries.map(({ metadata, ...entry }) => {
    const at = new Date(entry.timestamp);
    const valid = !Number.isNaN(at.getTime());
    const words = described?.[entry.id];
    return {
      ...entry,
      // The viewer also builds each row's accessible name from these, so they
      // carry the words, not the raw sub and action key.
      ...(words ? { actor: words.actor, action: words.verb, target: words.target?.text } : {}),
      // Shown in the reader's zone; the exact instant stays on <time dateTime>.
      timestamp: valid ? format.format(at) : entry.timestamp,
      dateTime: valid ? at.toISOString() : undefined,
      severity: described?.[entry.id]?.severity,
      detail: metadata ? <AuditMetadata metadata={metadata} /> : undefined,
    };
  });
}

/** The row's headline as a sentence, with the target linked when it can be. */
function renderSummary(described: Readonly<Record<string, DescribedEntry>> | undefined) {
  // `entry` is the viewer's row type; only its id and raw fields are read here.
  return function Summary(entry: { id: string; actor: string; action: string; target?: string }) {
    const d = described?.[entry.id];
    if (!d) return [entry.actor, entry.action, entry.target].filter(Boolean).join(" ");
    return (
      <span>
        <span className="font-medium">{d.actor}</span> {d.verb}
        {d.target ? (
          <>
            {" "}
            {d.target.href ? (
              <Link href={d.target.href} className="underline underline-offset-2">
                {d.target.text}
              </Link>
            ) : (
              d.target.text
            )}
          </>
        ) : null}
      </span>
    );
  };
}

export function AuditTimeline({
  descriptors,
  values,
  entries,
  state,
  emptyMessage,
  notices,
  failures,
  scopeNote,
  described,
  timeZone,
}: AuditTimelineProps) {
  const { set, clear } = useUrlFilters(descriptors);
  // The server renders in UTC; switching to the reader's zone after mount keeps
  // the first client render identical to the server's (no hydration mismatch).
  const [zone, setZone] = useState<string | undefined>(timeZone ?? "UTC");
  useEffect(() => {
    if (!timeZone) setZone(undefined);
  }, [timeZone]);

  return (
    <div className="flex flex-col gap-4">
      <FilterBar
        descriptors={descriptors}
        values={values}
        onChange={set}
        onClear={clear}
      />

      {/* Source status comes FIRST, above the list. An operator who scrolls a
          timeline and only afterwards learns a source was missing has already
          drawn a conclusion from it. */}
      {notices.map((notice) => (
        <section key={notice.source} aria-label={`${notice.label} audit source`}>
          <p className="pb-1 text-xs font-medium text-muted-foreground">
            {notice.label}
          </p>
          <SurfaceStateView state={notice.state} emptyMessage={emptyMessage} />
        </section>
      ))}

      <IncompleteSources failures={failures} />

      {/* The list renders whatever rows the working sources produced, each with
          the source that produced it. It is shown alongside the notices above,
          never instead of them: one source being down must not blank out the
          others' rows.

          This used to be `sourced-audit-list.tsx`, a local re-implementation of
          `AuditLogViewer`'s markup that existed only because the viewer's row
          type had no `source` and its props had no slot to put one in. That
          gap is closed as of `@tesserix/web` 1.13.0 (design-system#12), so the
          local copy is deleted and this is the viewer again — with the
          attribution supplied through `renderSource` rather than smuggled into
          `target` or `metadata`, which carry the source's own audit data and
          must keep saying what the source recorded.

          No `onEntrySelect`: there is no entry-detail view on this surface, and
          as of 2.1.0 the viewer renders a row as a plain element rather than a
          `<button>` when the callback is absent — so omitting it is now the
          whole fix for what used to be a focusable control that did nothing.

          `detail`, not `renderMetadata`: before 2.2.0 the viewer had no
          disclosure slot, so `renderMetadata` was the only place metadata
          could go and it rendered inline on every row, always expanded — a
          timeline of thirty entries became thirty stacked metadata blocks,
          each headline pushed down by the body above it. `toViewerEntries`
          moves the same content behind a per-row disclosure that starts
          collapsed, so metadata a reader isn't looking at stays out of the
          way — and out of the accessibility tree entirely, not just visually
          hidden. */}
      {state.kind === "ready" ? (
        <AuditLogViewer
          entries={toViewerEntries(entries, described, zone)}
          emptyMessage={emptyMessage}
          renderSource={renderSource}
          renderSummary={renderSummary(described)}
        />
      ) : (
        <SurfaceStateView
          state={state}
          emptyMessage={emptyMessage}
          onClearFilters={clear}
        />
      )}

      <p className="text-xs text-muted-foreground">{scopeNote}</p>
    </div>
  );
}
