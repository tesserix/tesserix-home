import { ConsolePageHeader } from "@/components/kit/page-header";
// From `surface-state`, NOT `states`: this is a server component and
// `states.tsx` is a client module (see email-templates/page.tsx).
import { resolveState, toSurfaceError, type SurfaceState } from "@/components/kit/surface-state";
import {
  DEFAULT_EMAIL_VIEW,
  DEFAULT_JOB_VIEW,
  EMAIL_VIEWS,
  JOB_VIEWS,
  deliveryFailureMessage,
  emailQuery,
  jobQuery,
  type DeliveryPage,
} from "@/lib/delivery";
import { DELIVERY_PAGE_SIZE, fetchEmailSends, fetchEstateTenants, fetchOutbox } from "@/lib/platform-api";
import type { EstateTenant } from "@/lib/tenants";
import { DeliveryView, type PageOf } from "./delivery-view";

export const dynamic = "force-dynamic";

export const metadata = { title: "Delivery" };

type SearchParams = Record<string, string | string[] | undefined>;

/** A view id from the URL. Anything nobody offered, or repeated, is the default. */
export function readView(
  searchParams: SearchParams,
  key: string,
  views: readonly { value: string }[],
  fallback: string,
): string {
  const raw = searchParams[key];
  return typeof raw === "string" && views.some((view) => view.value === raw) ? raw : fallback;
}

export function readPageNumber(searchParams: SearchParams, key: string): number {
  const raw = searchParams[key];
  if (typeof raw !== "string" || !/^[1-9][0-9]*$/.test(raw)) return 1;
  return Number(raw);
}

/**
 * Which state one list is in.
 *
 * `filtered` is "not the default view": an empty default view is the good
 * answer ("nothing has failed"), an empty other view is "nothing matches".
 * The failure sentence is this console's own — the upstream message can carry
 * hostnames and is never shown.
 */
export function deliveryState(input: {
  error: unknown;
  rows: readonly unknown[];
  filtered: boolean;
}): SurfaceState {
  const error = toSurfaceError(input.error);
  return resolveState({
    isLoading: false,
    error: error
      ? {
          ...error,
          message: deliveryFailureMessage("list", input.error),
          unavailable: { message: deliveryFailureMessage("list", input.error) },
        }
      : null,
    rows: input.rows,
    filtered: input.filtered,
  });
}

async function read<T>(load: () => Promise<DeliveryPage<T>>, page: number) {
  try {
    const result = await load();
    const view: PageOf<T> = {
      rows: result.items,
      total: result.pagination.total,
      page: result.pagination.page,
      pageSize: result.pagination.limit,
    };
    return { view, error: null as unknown };
  } catch (caught) {
    const view: PageOf<T> = { rows: [], total: 0, page, pageSize: DELIVERY_PAGE_SIZE };
    return { view, error: caught };
  }
}

/**
 * mark8ly's delivery health (#142): background jobs that failed or stalled, and
 * emails that failed or bounced.
 *
 * Reaching the page requires `platform` (routes.ts); the retry and give-up
 * writes check it again in `actions.ts`. The two lists are independent reads, so
 * one failing leaves the other usable.
 */
/** mark8ly's tenant id (without the console's `mark8ly:` namespace) → name. */
export function storeNameMap(tenants: readonly EstateTenant[]): Record<string, string> {
  const names: Record<string, string> = {};
  for (const t of tenants) {
    if (t.source === "mark8ly" && t.id.startsWith("mark8ly:")) names[t.id.slice("mark8ly:".length)] = t.name;
  }
  return names;
}

export default async function DeliveryPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const params = await searchParams;
  const jobsView = readView(params, "jobs", JOB_VIEWS, DEFAULT_JOB_VIEW);
  const emailsView = readView(params, "emails", EMAIL_VIEWS, DEFAULT_EMAIL_VIEW);
  const jobsPage = readPageNumber(params, "jobs_page");
  const emailsPage = readPageNumber(params, "emails_page");

  const [jobs, emails, storeNames] = await Promise.all([
    read(() => fetchOutbox(jobQuery(jobsView), jobsPage), jobsPage),
    read(() => fetchEmailSends(emailQuery(emailsView), emailsPage), emailsPage),
    // Best-effort: a failed read shows short ids, never an error.
    fetchEstateTenants({ product: "mark8ly" })
      .then((t) => storeNameMap(t.tenants))
      .catch(() => ({})),
  ]);

  return (
    <div className="flex flex-col gap-6">
      <ConsolePageHeader
        title="Delivery"
        description="Background jobs and emails that failed or stalled, and what to do about them."
        breadcrumbs={[{ label: "mark8ly", href: "/mark8ly" }, { label: "Delivery" }]}
      />
      <DeliveryView
        storeNames={storeNames}
        jobs={jobs.view}
        emails={emails.view}
        jobsView={jobsView}
        emailsView={emailsView}
        jobsState={deliveryState({
          error: jobs.error,
          rows: jobs.view.rows,
          filtered: jobsView !== DEFAULT_JOB_VIEW,
        })}
        emailsState={deliveryState({
          error: emails.error,
          rows: emails.view.rows,
          filtered: emailsView !== DEFAULT_EMAIL_VIEW,
        })}
      />
    </div>
  );
}
