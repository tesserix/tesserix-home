import { notFound } from "next/navigation";
import { getCurrentSession, hasCapability } from "@tesserix/platform-auth";
import { ConsolePageHeader } from "@/components/kit/page-header";
import { requiresCapability } from "@/lib/internal-access";
import { fetchOnboardingRequest, PlatformApiError } from "@/lib/platform-api";
import { statusLabel, type RequestDetail } from "@/lib/onboarding-requests";
import { RequestPanel } from "./request-panel";

export const dynamic = "force-dynamic";
export const metadata = { title: "Onboarding request" };

/** One request: merchant details, consent record, files (while access is open) and workflow controls. */
export default async function OnboardingRequestPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let detail: RequestDetail;
  try {
    detail = await fetchOnboardingRequest(id);
  } catch (cause) {
    if (cause instanceof PlatformApiError && cause.status === 404) notFound();
    return <p role="alert" className="text-sm text-red-700">This request could not be read. Try again shortly.</p>;
  }
  const session = await getCurrentSession();
  const canRespond = !requiresCapability() || hasCapability(session?.roles, "respond");

  return (
    <div className="space-y-6">
      <ConsolePageHeader
        title={detail.storeName}
        description={`${statusLabel(detail.status)} · ${detail.storeSlug} · ${detail.countryCode}`}
        breadcrumbs={[{ label: "Onboarding assistance", href: "/mark8ly/onboarding-assistance" }, { label: detail.storeName }]}
      />
      <RequestPanel detail={detail} canRespond={canRespond} />
    </div>
  );
}
