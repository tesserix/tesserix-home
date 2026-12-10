/**
 * What the bell shows.
 *
 * A notification is DERIVED — a ticket that arrived or a merchant who
 * replied — read from the rows themselves. There is no notifications table and no
 * writer, so an item cannot drift from the thing it describes and cannot
 * outlive it. Both kinds link to a ticket a human can open.
 */

/**
 * Every kind a `NotificationItem` can carry. This array is the source of
 * truth: `NotificationKind` is derived FROM it (`(typeof
 * NOTIFICATION_KINDS)[number]`), not the other way around. That direction is
 * load-bearing, not stylistic — a `NotificationKind` union declared first
 * with this array typed as `readonly NotificationKind[]` would let the array
 * stay a stale 3-element literal after the union grows to four, with no
 * compile error anywhere, because a shorter array is still assignable to
 * that element type. Deriving the type from the array instead makes adding a
 * kind without adding it here a type error at every place a full
 * `NotificationKind` is expected (`CAPABILITY_FOR_KIND` in `route.ts`, the
 * `assertNever` switches in `notification-bell.tsx`).
 *
 * `notification-bell.tsx`'s shape validator checks an incoming item's `kind`
 * against this same array — an unlisted kind fails `hasRecognisedKind`,
 * which fails `isNotificationFeedShape`, which disables the bell entirely
 * (`UNAVAILABLE`) for every operator on every page. That failure mode is why
 * this being the actual, compiler-enforced source of truth matters more than
 * it looks.
 */
export const NOTIFICATION_KINDS = [
  "ticket_created",
  "merchant_reply",
] as const;

export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface TicketNotification {
  /** `${kind}:${row id}` — the merged list holds every kind, and a bare row
   *  id could collide across sources. */
  readonly id: string;
  readonly kind: "ticket_created" | "merchant_reply";
  /** The ticket's uuid. The detail route keys on this, never the number. */
  readonly ticketId: string;
  readonly ticketNumber: string;
  readonly productId: string;
  readonly subject: string;
  readonly actor: string;
  readonly at: string;
}

export type NotificationItem = TicketNotification;

export interface NotificationFeed {
  readonly items: readonly NotificationItem[];
  readonly unread: number;
  readonly lastSeenAt: string | null;
}

export const FEED_LIMIT = 20;
export const FEED_WINDOW_DAYS = 14;

export interface TicketEventRow {
  readonly id: string;
  readonly product_id: string;
  readonly ticket_number: string;
  readonly subject: string;
  readonly submitted_by_name: string;
  readonly created_at: string;
}

export interface ReplyEventRow {
  readonly id: string;
  readonly ticket_id: string;
  readonly author_name: string;
  readonly created_at: string;
  readonly ticket_number: string;
  readonly product_id: string;
  readonly subject: string;
}

export function toTicketEvent(row: TicketEventRow): TicketNotification {
  return {
    id: `ticket_created:${row.id}`,
    kind: "ticket_created",
    ticketId: row.id,
    ticketNumber: row.ticket_number,
    productId: row.product_id,
    subject: row.subject,
    actor: row.submitted_by_name || "Unknown sender",
    at: row.created_at,
  };
}

export function toReplyEvent(row: ReplyEventRow): TicketNotification {
  return {
    id: `merchant_reply:${row.id}`,
    kind: "merchant_reply",
    ticketId: row.ticket_id,
    ticketNumber: row.ticket_number,
    productId: row.product_id,
    subject: row.subject,
    actor: row.author_name || "Merchant",
    at: row.created_at,
  };
}

/** Newest first, then truncated — truncating before sorting would drop new
 *  events from whichever source happened to be longer. */
export function mergeEvents(
  sources: readonly (readonly NotificationItem[])[],
  limit: number,
): NotificationItem[] {
  return sources
    .flat()
    .sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0))
    .slice(0, limit);
}

/**
 * Unread is derived, never stored.
 *
 * `null` last-seen means the operator has never opened the panel, and that
 * reads as ZERO rather than as the entire window. The alternative ships a bell
 * with every ticket ever in it on the day it launches, which trains everyone
 * to ignore it.
 *
 * `lastSeenAt` is ONE watermark per operator, shared across every kind.
 */
export function countUnread(
  items: readonly NotificationItem[],
  lastSeenAt: string | null,
): number {
  if (!lastSeenAt) return 0;
  return items.filter((item) => item.at > lastSeenAt).length;
}
