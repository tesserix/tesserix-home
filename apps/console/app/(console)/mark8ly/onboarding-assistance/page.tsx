import { notFound } from "next/navigation";
import Link from "next/link";
import { ConsolePageHeader } from "@/components/kit/page-header";
import { fetchOnboardingAIUsage, fetchOnboardingRequests, PlatformApiError } from "@/lib/platform-api";
import { RequestTable } from "./request-table";
import { formatUSD, queueEnvironment, queuePath, isRequestStatus, statusLabel, type AIUsageTotals, type RequestPage } from "@/lib/onboarding-requests";

export const dynamic = "force-dynamic";
export const metadata = { title: "Onboarding assistance" };

export const EMPTY_MESSAGE = "No merchant has asked for onboarding help yet.";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** `/mark8ly/onboarding-assistance` — stores that asked the team to set them up, newest first. */
export default async function OnboardingAssistancePage({ searchParams }: { searchParams: SearchParams }) {
  const { environment: selected, status: raw } = await searchParams;
  if (selected !== undefined && selected !== "production" && selected !== "development") notFound();
  const environment = queueEnvironment(selected);
  const status = typeof raw === "string" && isRequestStatus(raw) ? raw : undefined;

  let page: RequestPage | null = null;
  let failure = "";
  // Spend is secondary: if it cannot be read the queue still renders, with the line saying so.
  const spend: AIUsageTotals | null = await fetchOnboardingAIUsage(environment).catch(() => null);
  try {
    page = await fetchOnboardingRequests(environment, status);
  } catch (error) {
    const statusCode = error instanceof PlatformApiError ? error.status : 0;
    if (statusCode === 403) failure = environment === "development"
      ? "Development requests require both platform and support access."
      : "Support access is required to read these requests.";
    else if (statusCode === 401) failure = "Sign in again to read requests.";
    else if (statusCode === 501 || statusCode === 404) failure = `The ${environment} queue is unavailable. Check that the Mark8ly admin API has the onboarding requests endpoint and that the console is connected to it.`;
    else failure = `The onboarding requests could not be read${statusCode ? " (HTTP " + statusCode + ")" : ""}. This is not an empty list. Try again shortly.`;
  }

  return (
    <div className="space-y-6">
      <ConsolePageHeader
        title="Onboarding assistance"
        description="Merchants who shared their catalogue and images for the team to set up. Files are available only while a request is open."
      />
      <nav aria-label="Environment" className="flex gap-2">
        {(["production", "development"] as const).map((stage) => (
          <Link key={stage} href={queuePath(stage)} aria-current={stage === environment ? "page" : undefined}
            className={stage === environment ? "rounded bg-foreground px-3 py-2 text-sm font-medium text-background" : "rounded border px-3 py-2 text-sm"}>
            {stage === "development" ? "Development" : "Production"}
          </Link>
        ))}
      </nav>
      {environment === "development" && (
        <p className="text-sm font-medium">Development queue · Actions here affect development stores only.</p>
      )}
      <nav aria-label="Filter by status" className="flex gap-4 text-sm">
        <Link href={queuePath(environment)} className={status ? "underline" : "font-semibold"}>All</Link>
        {(["requested", "in_progress", "completed"] as const).map((s) => (
          <Link key={s} href={queuePath(environment, undefined, s)} className={status === s ? "font-semibold" : "underline"}>
            {statusLabel(s)}
          </Link>
        ))}
      </nav>
      <p className="text-sm" aria-label="AI setup spend">
        {spend
          ? `AI setup, last ${spend.days} days: ${formatUSD(spend.usd)} across ${spend.runs} ${spend.runs === 1 ? "run" : "runs"} for ${spend.stores} ${spend.stores === 1 ? "store" : "stores"} (${spend.calls} AI calls). Estimate at list price; the gateway's own figure is under Platform › AI usage.`
          : "AI setup spend could not be read."}
      </p>
      {failure ? (
        <p role="alert" className="text-sm text-red-700">{failure}</p>
      ) : (
        <RequestTable environment={environment} rows={page?.rows ?? []} total={page?.total ?? 0} emptyMessage={status ? "No requests match this status." : EMPTY_MESSAGE} />
      )}
    </div>
  );
}
