"use client";

import { use } from "react";
import Link from "next/link";
import type { QueueRow } from "@/lib/db/crm-repo";

export interface StripData {
  due: readonly QueueRow[];
  dueTotal: number;
  driftingTotal: number;
}

// Fixed, so the server's render and the browser's agree; the team works in India time.
const DUE_DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });

/**
 * The follow-ups queue in brief, above the leads list. Takes the read as a
 * promise, under a Suspense boundary, so a slow platform API delays only this
 * strip and never the list. A failed read (null) hides it.
 */
export function FollowUpsStrip({ data }: { data: Promise<StripData | null> }) {
  const strip = use(data);
  if (!strip) return null;
  return (
    <section aria-label="Follow-ups" className="flex flex-col gap-2 rounded-md border border-border p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm font-medium tabular-nums">
          {strip.dueTotal} due · {strip.driftingTotal} drifting
        </p>
        <Link href="/platform/crm/follow-ups" className="text-sm text-muted-foreground hover:text-foreground hover:underline">
          All follow-ups →
        </Link>
      </div>
      {strip.due.length > 0 ? (
        <ul className="flex flex-col gap-1 text-sm">
          {strip.due.map((row) => (
            <li key={row.id} className="flex flex-wrap gap-x-3">
              <Link href={`/platform/crm/${row.organisationId}`} className="font-medium hover:underline">
                {row.organisationName}
              </Link>
              {row.nextActionNote ? <span className="text-muted-foreground">{row.nextActionNote}</span> : null}
              {row.nextActionAt ? (
                <span className="text-muted-foreground tabular-nums">{DUE_DATE.format(new Date(row.nextActionAt))}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
