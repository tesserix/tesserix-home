import type { IconKey } from "./icons";
import type { RouteId } from "./routes";

export interface NavItem {
  name: string;
  route: RouteId;
  icon: IconKey;
}

export interface NavGroup {
  name: string;
  icon: IconKey;
  items: readonly NavItem[];
}

export type NavEntry = NavItem | NavGroup;

export function isNavGroup(e: NavEntry): e is NavGroup {
  return "items" in e;
}

/**
 * Every NavItem in a rail, with groups flattened away.
 *
 * Exported rather than left as a local helper in each caller, because there
 * are now two kinds of caller and they must agree: nav.test.ts walks the rails
 * to assert what they do and do not carry, and the console's command palette
 * walks them to decide what it may still advertise (a pending route with no
 * rail entry says LESS in the palette than the deleted rail did — see
 * `routeEntries` in apps/console/lib/search.ts). A second walker that stopped
 * descending into groups would silently report an empty rail, which is exactly
 * the failure mode nav.test.ts guards against for its own copy.
 */
export function navItems(entries: readonly NavEntry[]): readonly NavItem[] {
  return entries.flatMap((entry) =>
    isNavGroup(entry) ? navItems(entry.items) : [entry],
  );
}

/**
 * Mark8ly's product rail: an overview, one entry per §3.4 entity type the
 * product declares, the transactional email template registry, and the CSM
 * migration fast-path review queue.
 *
 * WHY THIS WAS ONE ENTRY UNTIL NOW — and why the record below is still true
 * of the surfaces it is about. Everything from here to the `inbox` note is
 * about the queue and the two surfaces deferred alongside it; the three
 * entries added since are a different set, described after it.
 *
 * The design (§2.3) names three: the CSM migration fast-path review queue,
 * arbitrage appeals, and app credentials. Only the first is built against
 * anything. The other two are deferred BY DECISION rather than by absence —
 * §5: arbitrage appeals and app credentials "are not on the list…
 * /admin/inbox already carries the appeal queue as a `kind`. A dedicated
 * surface for either is reassessed after the queue lands." App credentials
 * additionally live on mark8ly's own admin surface rather than /admin/*, and
 * are gated on a `rotate-credentials` capability the console has no way to
 * hold. Recorded here so a reader does not conclude two entries were
 * forgotten: this rail is §5's own sequencing, and this issue is the "after
 * the queue lands" the deferrals wait on.
 *
 * WHY A PRODUCT RAIL AT ALL, given §8.5 retired Kora's feedback into the
 * estate Inbox for implementing the same `/admin/inbox` contract: mark8ly's
 * migration offer is its own commercial product, and nothing else in the
 * estate has one. The review step presupposes mark8ly's migration model in a
 * way "what is waiting on a human" does not, so this queue fails §2's
 * decisive test — two products' rows could not sit in one table without a
 * column meaning something different in each. The full argument is on the
 * route in routes.ts; it is repeated here because this is the file where the
 * Kora precedent is visible three lines away.
 *
 * Not seeded from apps/web, unlike koraNav and platformNav: apps/web's
 * mark8ly rail is eight entries of tenant/onboarding/subscription surfaces
 * and contains nothing resembling this queue. This rail is console-native.
 *
 * `inbox` icon rather than a new key: the queue IS `/admin/inbox`'s
 * `migration_fast_path` kind, so the shared icon says something true about
 * it. Not a cost argument — a new key is one entry in one registry, and
 * icons.ts says why.
 *
 * THE THREE ENTRIES ADDED SINCE ARE NOT §2.3's OTHER TWO. Overview, Tenants
 * and Users are the generic `[product]` surfaces: `/mark8ly` reads §3.1
 * `kpis`, and `/mark8ly/tenants` and `/mark8ly/users` read §3.4 `entities`,
 * one page per type in `PRODUCTS.mark8ly.entities`. They are served by
 * `app/(console)/[product]/page.tsx` and `[product]/[entity]/page.tsx` with no
 * mark8ly page file of their own. So they are not arbitrage appeals or app
 * credentials arriving early — those two are still deferred by §5, exactly as
 * recorded above.
 *
 * They are listed here now rather than when their route ids were declared
 * because a rail entry advertises a door: routes.ts declared the ids ahead of
 * the pages on purpose (so the capability gate applied from the first day),
 * and the pages landed afterwards. This is the change that opens the doors.
 *
 * EMAIL TEMPLATES IS NOT §2.3's THIRD EITHER (#588, part of the #586 epic). It
 * is the console's own take on apps/web's
 * `/admin/apps/mark8ly/notifications/templates` — the product's transactional
 * email copy, reached through platform-api's federation rather than through
 * apps/web's cross-database grant, for the reason routes.ts states on the id.
 * It was a SOON badge while the surface waited on mark8ly and platform-api;
 * both have landed, so it is an ordinary link now. It still reaches only the
 * MARKETPLACE half of mark8ly's registry — the auth mails live in a service
 * federation does not reach (mark8ly#720) — and the page itself says so, which
 * is where that belongs rather than on a rail entry with no room for it.
 */
export const mark8lyNav: readonly NavEntry[] = [
  // Overview first, and `layout-dashboard` to match `kora.overview`: it is the
  // same kind of surface on the other product rail, so it looks the same.
  { name: "Overview", route: "mark8ly.overview", icon: "layout-dashboard" },
  // Then one entry per declared §3.4 entity type, in the order
  // `PRODUCTS.mark8ly.entities` lists them, so the rail and the registry can
  // be read side by side without reconciling two orders.
  //
  { name: "Tenants", route: "mark8ly.tenants", icon: "globe" },
  // `users` for the same reason `kora.users` carries it.
  { name: "Users", route: "mark8ly.users", icon: "users" },
  // Billing: the revenue read of mark8ly's tenants (subscriptions and
  // expiring trials, with the plan catalog as a child page). `bar-chart` as it
  // was on the platform rail.
  { name: "Billing", route: "mark8ly.billing", icon: "bar-chart" },
  // Then the transactional email registry. After the entity surfaces because
  // it is not one: it is the product's own email copy, not a
  // `/mark8ly/<type>` entity read.
  //
  // Not pending any more — the console serves it (#588). Its position never
  // depended on that: the order is Overview, then the entity surfaces in
  // registry order, then this, because that is the product's IA. The queue
  // below is still `pending` and still last.
  //
  // `mail` rather than a new key. It is the icon CRM templates carried on the platform rail for "email copy an operator
  // edits", and this is that same KIND of surface. It sits on mark8ly's rail,
  // so nothing on this rail shares the glyph. (A new
  // key costs one registry entry — see icons.ts — so this is a sense argument,
  // not a cost one.)
  //
  // "Email templates", not "Templates": on a product rail the bare word would
  // read as "mark8ly's templates" generically, and mark8ly has storefront
  // themes too.
  // Signups is not here: it is the second tab on the Overview page.
  { name: "Announcements", route: "mark8ly.announcements", icon: "megaphone" },
  // Next to Announcements: both are what the team tells mark8ly's users, but
  // this one also closes parts of the product.
  { name: "Maintenance", route: "mark8ly.maintenance", icon: "shield" },
  { name: "Email templates", route: "mark8ly.emailTemplates", icon: "mail" },
  // Delivery health: failed background jobs and failed or bounced emails.
  // After Email templates because it is the same family — what mark8ly sends
  // and whether it arrived — and before the pending entry, which stays last.
  { name: "Delivery", route: "mark8ly.delivery", icon: "activity" },
  // Merchants asking the team to set their store up; sits with the other operator queues.
  { name: "Onboarding assistance", route: "mark8ly.onboardingAssistance", icon: "inbox" },
  // Store owners asking the team for help live; sits with the other operator queues.
  { name: "Support chat", route: "mark8ly.supportChat", icon: "message-square" },
  // Last. It was first when it was the only entry; it moves to the end
  // because it is the one entry still `pending`, and a rail whose first row
  // is an unclickable SOON badge reads as a rail that does not work. No
  // stronger claim than that — the platform rail does not order pending
  // entries consistently either way (Break-glass sits mid-Governance with
  // built entries below it).
  //
  // The name renders mark8ly's vocabulary rather than translating it: the
  // queue is over the `migration_fast_path` inbox kind, and calling it
  // anything else on the rail would make the console and the product describe
  // the same rows with two different words.
  {
    name: "Migration fast-path review",
    route: "mark8ly.migrationFastPath",
    icon: "inbox",
  },
];

/**
 * The platform rail — the console's default context, and the one its own home
 * page serves.
 *
 * apps/web renders these as a flat list. Grouped here into Home / Support / Sales /
 * Admin because a flat sixteen is a wall: the groups say what a reader is
 * looking at before they read any label. The grouping is presentational; route
 * identity is unchanged, so nothing downstream depends on it.
 *
 * Most entries are still served by apps/web; the ones the console serves itself
 * are the ones without `pending` in routes.ts. They are listed here so one
 * source describes the rail, not to imply they all moved.
 */
// Roamie's admin function serves counts, accounts and deletion requests; never trip content.
export const roamieNav: readonly NavEntry[] = [
  { name: "Overview", route: "roamie.overview", icon: "layout-dashboard" },
  { name: "Users", route: "roamie.users", icon: "users" },
  { name: "Account deletions", route: "roamie.deletionRequests", icon: "list-checks" },
];

export const platformNav: readonly NavEntry[] = [
  {
    name: "Home",
    icon: "layout-dashboard",
    items: [
      {
        name: "Dashboard",
        route: "platform.dashboard",
        icon: "layout-dashboard",
      },
    ],
  },
  {
    name: "Support",
    icon: "life-buoy",
    items: [{ name: "Tickets", route: "platform.tickets", icon: "life-buoy" }],
  },
  {
    name: "Sales",
    icon: "users",
    items: [
      // One item: leads, follow-ups, do-not-contact, templates and import
      // are tabs, links and a button on the CRM page.
      { name: "CRM", route: "platform.crm", icon: "list-checks" },
    ],
  },
  {
    name: "Costs",
    icon: "bar-chart",
    items: [
      { name: "Billing", route: "platform.billing", icon: "bar-chart" },
      { name: "Cloud costs", route: "platform.costs", icon: "bar-chart" },
    ],
  },
  {
    name: "AI",
    icon: "bar-chart",
    items: [{ name: "AI usage", route: "platform.aiUsage", icon: "bar-chart" }],
  },
  {
    name: "Admin",
    icon: "shield",
    items: [
      { name: "Audit log", route: "platform.auditLog", icon: "scroll-text" },
      { name: "Agent keys", route: "platform.agentKeys", icon: "key-round" },
    ],
  },
];
