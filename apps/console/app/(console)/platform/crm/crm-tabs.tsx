import Link from "next/link";
import { consolePath } from "@tesserix/console-core";

export type CrmTabId = "leads" | "follow-ups" | "pending" | "rejected" | "suppressions";

const LEADS = consolePath("platform.crm");

const TABS: readonly { id: CrmTabId; label: string; href: string }[] = [
  { id: "leads", label: "Leads", href: LEADS },
  { id: "follow-ups", label: "Follow-ups", href: consolePath("platform.crmFollowUps") },
  { id: "pending", label: "Awaiting review", href: `${LEADS}?review=pending` },
  { id: "rejected", label: "Rejected", href: `${LEADS}?review=rejected` },
  { id: "suppressions", label: "Do-not-contact", href: consolePath("platform.crmSuppressions") },
];

/**
 * The CRM's sections, at the top of every CRM page: the rail has one CRM item
 * and this is how an operator moves between leads, the queue, the two review
 * lists and do-not-contact. Plain page links with `aria-current`, like the
 * queue's own view links — they navigate, they do not toggle a panel.
 *
 * `pendingCount` badges "Awaiting review" where the page has read it; a page
 * that has not (or whose count read failed) passes nothing and shows none.
 */
export function CrmTabs({ current, pendingCount }: { current: CrmTabId; pendingCount?: number | null }) {
  return (
    <nav className="flex gap-1 overflow-x-auto border-b border-border" aria-label="CRM sections">
      {TABS.map((tab) => (
        <Link
          key={tab.id}
          href={tab.href}
          aria-current={current === tab.id ? "page" : undefined}
          className={
            current === tab.id
              ? "whitespace-nowrap border-b-2 border-foreground px-3 py-2 text-sm font-medium text-foreground"
              : "whitespace-nowrap border-b-2 border-transparent px-3 py-2 text-sm text-muted-foreground hover:text-foreground"
          }
        >
          {tab.label}
          {tab.id === "pending" && pendingCount ? (
            <span className="ml-2 rounded-full bg-muted px-2 py-0.5 text-xs tabular-nums">{pendingCount}</span>
          ) : null}
        </Link>
      ))}
    </nav>
  );
}
