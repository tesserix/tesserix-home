import { notFound } from "next/navigation";
import { getCurrentSession, hasCapability } from "@tesserix/platform-auth";
import { ConsolePageHeader } from "@/components/kit/page-header";
import { requiresCapability } from "@/lib/internal-access";
import { fetchOnboardingRequest, PlatformApiError } from "@/lib/platform-api";
import { nextStatuses, queueEnvironment, queuePath, statusLabel, type RequestDetail } from "@/lib/onboarding-requests";
import { onboardingAssignees } from "@/lib/onboarding-assignees";
import { RequestPanel } from "./request-panel";

export const dynamic = "force-dynamic";
export const metadata = { title: "Onboarding request" };

/** One request: merchant details, consent record, files (while access is open) and workflow controls. */
export default async function OnboardingRequestPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ environment?: string | string[] }> }) {
  const { id } = await params;
  const selected = (await searchParams).environment;
  if (selected !== undefined && selected !== "production" && selected !== "development") notFound();
  const environment = queueEnvironment(selected);
  let detail: RequestDetail;
  try {
    detail = await fetchOnboardingRequest(environment, id);
  } catch (cause) {
    if (cause instanceof PlatformApiError && cause.status === 404) notFound();
    return <p role="alert" className="text-sm text-red-700">This request could not be read. Try again shortly.</p>;
  }
  const session = await getCurrentSession();
  const canRespond = !!session && (!requiresCapability() || (
    hasCapability(session.roles, "respond") &&
    (environment === "production" || hasCapability(session.roles, "platform"))
  ));
  const staff = session && canRespond && nextStatuses(detail.status).length > 0
    ? await onboardingAssignees(session, environment)
    : [];

  return (
    <div className="space-y-6">
      <ConsolePageHeader
        title={environment === "development" ? `Development · ${detail.storeName}` : detail.storeName}
        description={`${statusLabel(detail.status)} · ${detail.storeSlug} · ${detail.countryCode}`}
        breadcrumbs={[{ label: "Onboarding assistance", href: queuePath(environment) }, { label: detail.storeName }]}
      />
      <RequestPanel key={environment + id} environment={environment} detail={detail} canRespond={canRespond} staff={staff} />
    </div>
  );
}
