import { ConsolePageHeader } from "@/components/kit/page-header";
// From `surface-state`, NOT `states`: this is a server component, and
// `states.tsx` carries a load-bearing `"use client"` that turns every export
// into a client reference — calling `resolveState` through it throws at
// runtime while tsc, `next build` and jsdom tests all pass.
import {
  NOT_IMPLEMENTED,
  resolveState,
  toSurfaceError,
  type SurfaceError,
  type SurfaceState,
} from "@/components/kit/surface-state";
import type { FilterDescriptor, FilterValues } from "@/components/kit/filter-bar";
import { fetchEstateSubscriptions, fetchEstateTenants, fetchEstateTrials, fetchTenantUsage } from "@/lib/platform-api";
import type { Subscription, SubscriptionPage, TrialPage } from "@/lib/billing";
import { allocateTenantCosts } from "@/lib/costs/allocate";
import { getCostSnapshot } from "@/lib/costs/snapshot";
import { storeNameMap } from "@/lib/store-names";
import { Suspense } from "react";
import {
  DEFAULT_TRIAL_WINDOW_DAYS,
  TRIAL_STATUSES,
  TRIAL_STATUS_BOTH,
  TRIAL_STATUS_TRIALING,
  TRIAL_WINDOWS,
  isTrialStatusScope,
  isTrialWindow,
  trialQueryFor,
  trialsEmptyMessage,
  type TrialScope,
} from "@/lib/trial-scope";
import { BillingViews, CatalogLink } from "./billing-views";
import { StreamedStoreCosts, type StoreCostsView } from "./store-costs";

/**
 * The estate's billing surface — contract §8.2, and the console's first
 * surface gated on the `billing` capability.
 *
 * §8.2's reason for existing, in its own words:
 *
 *   Five endpoints were enough to make a product manageable. They are not
 *   enough to make it legible as a business, and the gap is specific: a flat
 *   /admin/kpis map cannot express "which trials expire this week, with
 *   dunning state, across tenants". That is a list with per-row state, not a
 *   headline number.
 *
 * TWO READS, resolved independently — the same split the tickets page makes
 * between its queue and its analytics tab. A product outage on one endpoint
 * must not blank the other: trials and subscriptions are separate federated
 * calls, and a caller who can still see expiring trials while subscriptions
 * are unreachable is strictly better off than one who sees neither.
 */

/**
 * Copy for the 501, which is NOT an error.
 *
 * A 501 here means no product declares §8.2 — which is a real and different
 * thing from "the estate has no customers". §8.2 forbids a product returning
 * an empty list to mean "no billing" for exactly that reason, and the same
 * distinction has to survive to the page: an unconfigured console must not
 * render as a solvent estate with nobody paying.
 */
export const BILLING_UNAVAILABLE_TITLE = "Billing is not switched on";
export const BILLING_UNAVAILABLE_MESSAGE =
  "No product is federating billing to the console yet. Nothing is broken and " +
  "there is nothing to retry — this surface turns on when at least one product " +
  "declares the billing endpoints.";

export function billingReadError(caught: unknown): SurfaceError | null {
  const error = toSurfaceError(caught);
  if (error === null || error.status !== NOT_IMPLEMENTED) return error;
  return {
    ...error,
    unavailable: { title: BILLING_UNAVAILABLE_TITLE, message: BILLING_UNAVAILABLE_MESSAGE },
  };
}

/**
 * The only product this surface reads. The billing section lives on mark8ly's
 * rail, so the trials request always carries `source=mark8ly` and no URL can
 * widen or redirect it.
 */
const BILLING_SOURCE = "mark8ly";

/**
 * The trials tab's two filters.
 *
 * `days` is the platform API's own parameter name, so the descriptor key, the
 * URL param and the upstream param are one name — the same choice the ticket
 * queue makes. `status` is the exception and deliberately so: the API expresses this scope as a widening boolean (`include_signup`),
 * and a URL reading `include_signup=false` would name a parameter the request
 * never sends. The key says what the operator chose; `trialQueryFor` turns it
 * into what the API accepts.
 *
 * Both carry a `defaultValue` because neither unset state is "no filter": the
 * product applies a 7-day expiry window whether or not anyone asked, and the
 * status default is a real scope the request opts into. See
 * `FilterDescriptor.defaultValue`.
 */
export const TRIAL_FILTERS: FilterDescriptor[] = [
  {
    key: "days",
    label: "Expiring",
    type: "select",
    defaultValue: String(DEFAULT_TRIAL_WINDOW_DAYS),
    options: TRIAL_WINDOWS.map((window) => ({ value: window.value, label: window.label })),
  },
  {
    key: "status",
    label: "Status",
    type: "select",
    defaultValue: TRIAL_STATUS_BOTH,
    options: TRIAL_STATUSES.map((status) => ({ value: status.value, label: status.label })),
  },
];

export type BillingSearchParams = Record<string, string | string[] | undefined>;

/**
 * Read the trials scope out of the URL.
 *
 * `source` is pinned to mark8ly and never read from the URL.
 *
 * Untrusted input, so a value survives only if this surface offers it. An
 * unrecognised window falls back to the default rather than travelling on: the
 * platform boundary would clamp or refuse it, and the bar would then display a
 * scope that is not the one in effect. A repeated param arrives as an array
 * and is ignored for the same reason — the endpoint takes one value per key.
 *
 * `days` is always resolved to a number: the default is a SELECTION, not an
 * absence. What the request omits is decided by `trialQueryFor`, not here.
 */
export function readTrialScope(searchParams: BillingSearchParams): TrialScope {
  const rawDays = searchParams.days;
  const days =
    typeof rawDays === "string" && isTrialWindow(rawDays)
      ? Number(rawDays)
      : DEFAULT_TRIAL_WINDOW_DAYS;

  // Only the NARROWING is recorded. `all` is the widest scope this surface
  // asks for, so an absent status hides nothing — and normalising an explicit
  // `?status=all` to the same absence keeps one scope from having two
  // representations. Anything else (including the product's own `signup`,
  // which is a row status rather than a filter this surface offers) falls back
  // to the default, as an unoffered window does.
  const rawStatus = searchParams.status;
  const status =
    typeof rawStatus === "string" && isTrialStatusScope(rawStatus)
      ? rawStatus
      : TRIAL_STATUS_BOTH;

  const narrowed = status === TRIAL_STATUS_TRIALING ? { status } : {};
  return { days, source: BILLING_SOURCE, ...narrowed };
}

/**
 * The applied scope as the bar's display values — what the server actually
 * asked for, never what the URL happens to say. The two differ when a URL
 * carries a value no descriptor offers, and a bar showing a filter that is not
 * in effect is the same class of lie as a scope that is invisible.
 *
 * The default window is omitted rather than written out: `FilterBar` renders
 * the descriptor's `defaultValue` for an absent value, and including it would
 * light up "Clear filters" for something nobody chose.
 */
export function toTrialFilterValues(scope: TrialScope): FilterValues {
  const values: FilterValues = {};
  if (scope.days !== DEFAULT_TRIAL_WINDOW_DAYS) values.days = String(scope.days);
  // Same omission as the window, for the same reason: `FilterBar` renders the
  // descriptor's `defaultValue` for an absent value, and writing it out would
  // light up "Clear filters" for a scope nobody chose.
  if (scope.status === TRIAL_STATUS_TRIALING) values.status = scope.status;
  return values;
}

export interface ViewStateInput {
  readonly error: unknown;
  readonly rows: readonly unknown[];
}

/**
 * Which state one view is in.
 *
 * `filtered` stays false even though the trials tab now has filters, and that
 * is deliberate. `filtered-empty` renders the kit's fixed "No rows match the
 * current filters — clear them to see everything" copy, which cannot name the
 * window and offers a clearing that does not exist: the 7-day window is in
 * effect whether or not anyone chose it, so there is no unfiltered state to
 * return to. The `empty` copy this page supplies names the active scope
 * instead, which is the sentence the operator needed; the filter bar renders
 * above it either way, so the way out is still on screen.
 */
export function viewState(input: ViewStateInput): SurfaceState {
  return resolveState({
    isLoading: false,
    error: billingReadError(input.error),
    rows: input.rows,
    filtered: false,
  });
}

const EMPTY_SUBSCRIPTIONS: SubscriptionPage = { data: [], total: 0, failures: [] };
const EMPTY_TRIALS: TrialPage = { data: [], total: 0, failures: [] };

/**
 * The operator's own URL as a relative path, so signing in again returns them
 * to the scope they were looking at rather than to the default one. Same shape
 * `middleware.ts` and the ticket queue build.
 */
function currentPath(searchParams: BillingSearchParams): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams)) {
    if (typeof value === "string") {
      params.set(key, value);
    } else if (Array.isArray(value)) {
      for (const entry of value) params.append(key, entry);
    }
  }
  const qs = params.toString();
  return qs ? `/mark8ly/billing?${qs}` : "/mark8ly/billing";
}

export const STORE_COST_NOTES = {
  notConfigured: "Per-store cost estimates are not configured: the console has no cost role or no mark8ly production account to read.",
  costsUnavailable: "Per-store cost estimates are unavailable: the cloud cost read did not answer. They return when it does.",
  pending: "Per-store estimates appear after the next cost refresh (within 6 hours).",
  usageUnavailable: "Per-store cost estimates are unavailable: mark8ly's store usage could not be read just now.",
  noActive: "No store is active, so there is nothing to split mark8ly production's bill across.",
} as const;

/**
 * Each store's estimated share of mark8ly production's AWS bill, this month to
 * date and last month (issue #721). Best-effort: every failure is a note, never
 * an error on the Billing page.
 */
export async function loadStoreCosts(
  subscriptionsRead: readonly Subscription[] | Promise<readonly Subscription[]>,
): Promise<StoreCostsView> {
  const note = (message: string): StoreCostsView => ({ kind: "note", message });
  if (!process.env.MARK8LY_PRODUCTION_ACCOUNT_ID) return note(STORE_COST_NOTES.notConfigured);

  const result = await getCostSnapshot().catch((cause: unknown) => {
    console.warn("[store-costs] cost snapshot read failed", describe(cause));
    return { state: "unavailable" } as const;
  });
  if (result.state === "not-configured") return note(STORE_COST_NOTES.notConfigured);
  if (result.state !== "ok") return note(STORE_COST_NOTES.costsUnavailable);
  const byService = result.snapshot.mark8lyByService;
  if (!byService) return note(STORE_COST_NOTES.pending);

  const current = result.snapshot.currentMonth;
  const last = result.snapshot.months[result.snapshot.months.length - 1];
  const names = fetchEstateTenants({ product: "mark8ly" })
    .then((t) => storeNameMap(t.tenants))
    .catch((): Record<string, string> => ({}));
  let usage: Awaited<ReturnType<typeof fetchTenantUsage>>[];
  try {
    usage = await Promise.all([fetchTenantUsage(current), fetchTenantUsage(last)]);
  } catch (cause) {
    // Logged: a contract change on mark8ly's side would otherwise show this note forever, silently.
    console.warn("[store-costs] tenant usage read failed", describe(cause));
    return note(STORE_COST_NOTES.usageUnavailable);
  }
  const [now, before] = usage;

  const thisMonth = allocateTenantCosts(byService.months[current] ?? {}, now.tenants);
  if (thisMonth.length === 0) return note(STORE_COST_NOTES.noActive);
  // mark8ly lists every tenant every month, with today's status.
  // No bill last month (e.g. before the account existed) is unknown, not $0 per store.
  const lastBill = byService.months[last] ?? {};
  const lastMonth = Object.values(lastBill).some((v) => v !== 0)
    ? new Map(allocateTenantCosts(lastBill, before.tenants).map((t) => [t.tenantId, t.cost]))
    : new Map<string, number>();
  const subscriptions = await subscriptionsRead;
  const subs = new Map(subscriptions.map((s) => [s.tenantId, s]));
  const storeNames = await names;

  const rows = now.tenants.map((t, i) => {
    const sub = subs.get(t.tenantId);
    return {
      tenantId: t.tenantId,
      name: sub?.tenantName ?? storeNames[t.tenantId] ?? (t.slug || t.tenantId),
      status: t.status,
      ...(sub?.amount && { revenue: sub.amount, period: sub.period }),
      thisMonth: thisMonth[i].cost,
      lastMonth: lastMonth.get(t.tenantId) ?? null,
      orders: t.orders,
      emailsSent: t.emailsSent,
      mediaBytes: t.mediaBytes,
      customDomains: t.customDomains,
      ...(t.aiUsd !== undefined && { aiSetup: t.aiUsd }),
    };
  });
  return { kind: "ready", rows: rows.sort((a, b) => b.thisMonth - a.thisMonth) };
}

function describe(cause: unknown): { cause: string; message: string } {
  return cause instanceof Error ? { cause: cause.name, message: cause.message } : { cause: "unknown", message: String(cause) };
}

export default async function EstateBilling({
  searchParams,
}: {
  searchParams: Promise<BillingSearchParams>;
}) {
  const resolvedSearchParams = await searchParams;
  const scope = readTrialScope(resolvedSearchParams);

  // Fetched together and settled independently — one endpoint failing must not
  // take the other's tab down with it. `Promise.allSettled`, not `all`, for
  // exactly that reason: `all` rejects on the first failure and would discard
  // a perfectly good second answer.
  //
  // Only the trials read is scoped. The subscriptions tab is a different
  // question with no expiry window, and it already answers "every tenant on a
  // trial" through its own `plan` filter.
  const subsRead = fetchEstateSubscriptions(BILLING_SOURCE);
  // Started now, alongside the billing reads, and rendered under Suspense: the
  // cost section may refresh from AWS and must never hold up Billing.
  const storeCosts = loadStoreCosts(subsRead.then((p) => p.data).catch((): Subscription[] => []));
  const [subsResult, trialsResult] = await Promise.allSettled([
    subsRead,
    fetchEstateTrials(trialQueryFor(scope)),
  ]);

  const subscriptions =
    subsResult.status === "fulfilled" ? subsResult.value : EMPTY_SUBSCRIPTIONS;
  const trials = trialsResult.status === "fulfilled" ? trialsResult.value : EMPTY_TRIALS;

  return (
    <div className="flex flex-col gap-6">
      <ConsolePageHeader
        title="Billing"
        description="Mark8ly's recurring revenue and expiring trials, in one place."
        actions={<CatalogLink />}
      />

      <BillingViews
        subscriptions={subscriptions}
        trials={trials}
        subscriptionsState={viewState({
          error: subsResult.status === "rejected" ? subsResult.reason : null,
          rows: subscriptions.data,
        })}
        trialsState={viewState({
          error: trialsResult.status === "rejected" ? trialsResult.reason : null,
          rows: trials.data,
        })}
        trialFilters={TRIAL_FILTERS}
        trialFilterValues={toTrialFilterValues(scope)}
        trialsEmptyMessage={trialsEmptyMessage({
          days: scope.days,
          status: scope.status,
        })}
        reauthReturnTo={currentPath(resolvedSearchParams)}
      />

      <Suspense fallback={null}>
        <StreamedStoreCosts view={storeCosts} />
      </Suspense>
    </div>
  );
}
