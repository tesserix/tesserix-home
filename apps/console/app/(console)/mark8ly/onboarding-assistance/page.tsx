import Link from "next/link";
import { ConsolePageHeader } from "@/components/kit/page-header";
import { fetchOnboardingRequests } from "@/lib/platform-api";
import { RequestTable } from "./request-table";
import { isRequestStatus, statusLabel, type RequestPage } from "@/lib/onboarding-requests";

export const dynamic = "force-dynamic";
export const metadata = { title: "Onboarding assistance" };

export const EMPTY_MESSAGE = "No merchant has asked for onboarding help yet.";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** `/mark8ly/onboarding-assistance` — stores that asked the team to set them up, newest first. */
export default async function OnboardingAssistancePage({ searchParams }: { searchParams: SearchParams }) {
  const raw = (await searchParams).status;
  const status = typeof raw === "string" && isRequestStatus(raw) ? raw : undefined;

  let page: RequestPage | null = null;
  let failed = false;
  try {
    page = await fetchOnboardingRequests(status);
  } catch {
    failed = true;
  }

  return (
    <div className="space-y-6">
      <ConsolePageHeader
        title="Onboarding assistance"
        description="Merchants who shared their catalogue and images for the team to set up. Files are available only while a request is open."
      />
      <nav aria-label="Filter by status" className="flex gap-4 text-sm">
        <Link href="/mark8ly/onboarding-assistance" className={status ? "underline" : "font-semibold"}>All</Link>
        {(["requested", "in_progress", "completed"] as const).map((s) => (
          <Link key={s} href={`/mark8ly/onboarding-assistance?status=${s}`} className={status === s ? "font-semibold" : "underline"}>
            {statusLabel(s)}
          </Link>
        ))}
      </nav>
      {failed ? (
        <p role="alert" className="text-sm text-red-700">The onboarding requests could not be read. This is not an empty list; try again shortly.</p>
      ) : (
        <RequestTable rows={page?.rows ?? []} total={page?.total ?? 0} emptyMessage={EMPTY_MESSAGE} />
      )}
    </div>
  );
}
