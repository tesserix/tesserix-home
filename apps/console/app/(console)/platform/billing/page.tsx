import { ConsolePageHeader } from "@/components/kit/page-header";
import { listBillingApps } from "@/lib/app-costs/registry";
import { getCostSnapshot } from "@/lib/costs/snapshot";
import { fetchAiUsageBreakdown } from "@/lib/platform-api";
import { BillingView } from "./billing-view";

export const dynamic = "force-dynamic";

/**
 * What each client and Tesserix app costs to run (`billing`, enforced by the
 * console layout gate). Reads Cloud costs' snapshot (which refreshes from Cost
 * Explorer when 6 hours old, shared with that page) and the AI gateway's usage.
 */
export default async function BillingPage() {
  const [result, apps, ai] = await Promise.all([
    getCostSnapshot(),
    listBillingApps().catch((error: unknown) => {
      console.error("billing: app registry unavailable", error instanceof Error ? error.name : "unknown");
      return "unavailable" as const;
    }),
    // AI down must not take the costs with it.
    fetchAiUsageBreakdown("product", { window: "30d" }).then(
      (b) => b.rows,
      (error: unknown) => {
        console.error("billing: AI usage unavailable", error instanceof Error ? error.name : "unknown");
        return "unavailable" as const;
      },
    ),
  ]);
  return (
    <div className="flex flex-col gap-6">
      <ConsolePageHeader
        title="Billing"
        description="What each app costs to run, client apps and Tesserix apps. Switches to take an app offline arrive here."
      />
      <BillingView result={result} apps={apps} ai={ai} />
    </div>
  );
}
