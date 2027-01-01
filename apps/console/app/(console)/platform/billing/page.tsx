import { getCurrentSession, hasCapability } from "@tesserix/platform-auth";
import { ConsolePageHeader } from "@/components/kit/page-header";
import { listActiveSwitches, listBillingApps } from "@/lib/app-costs/registry";
import { offlineDriver, offlineDrift } from "@/lib/app-switches/offline";
import { stopSpendDriver } from "@/lib/app-switches/stop-spend";
import { getCostSnapshot } from "@/lib/costs/snapshot";
import { requiresCapability } from "@/lib/internal-access";
import { fetchAiUsageBreakdown } from "@/lib/platform-api";
import { BillingView } from "./billing-view";
import { nameActors } from "./name-actors";

export const dynamic = "force-dynamic";

const unavailable = (what: string) => (error: unknown) => {
  console.error(`billing: ${what} unavailable`, error instanceof Error ? error.name : "unknown");
  return "unavailable" as const;
};

/**
 * What each client and Tesserix app costs to run (`billing`, enforced by the
 * console layout gate), and its switches for `kill-switch` holders. Reads Cloud costs'
 * snapshot (which refreshes from Cost Explorer when 6 hours old, shared with
 * that page) and the AI gateway's usage this month by caller.
 */
export default async function BillingPage() {
  const [result, apps, ai, switches, session] = await Promise.all([
    getCostSnapshot(),
    listBillingApps().catch(unavailable("app registry")),
    // AI down must not take the costs with it.
    fetchAiUsageBreakdown("service", { window: "mtd" }).then((b) => b.rows, unavailable("AI usage")),
    listActiveSwitches().catch(unavailable("switches")),
    getCurrentSession(),
  ]);
  const named = switches === "unavailable" ? switches : await nameActors(switches);
  // Controls only; the actions re-check both capabilities live.
  const canSwitch = !requiresCapability() || (hasCapability(session?.roles, "billing") && hasCapability(session?.roles, "kill-switch"));
  // What Offline would do, per wired app; the driver is server-only (AWS SDK), so it's described here.
  const offlineDescriptions = Object.fromEntries(
    (apps === "unavailable" ? [] : apps)
      .filter((a) => a.offlineTarget)
      .map((a) => [a.id, offlineDriver(a.offlineTarget!, a.accountId).describe()]),
  );
  // Stop spend also shows the offline page, so it needs both targets (the action refuses otherwise).
  const stopDescriptions = Object.fromEntries(
    (apps === "unavailable" ? [] : apps)
      .filter((a) => a.stopTarget && a.offlineTarget)
      .map((a) => [a.id, stopSpendDriver(a.stopTarget!, a.accountId).describe()]),
  );
  const drift =
    apps === "unavailable" || switches === "unavailable"
      ? []
      : await offlineDrift(switches, Object.fromEntries(apps.map((a) => [a.id, a.offlineTarget])));
  return (
    <div className="flex flex-col gap-6">
      <ConsolePageHeader title="Billing" description="What each app costs to run, client apps and Tesserix apps, and its switches." />
      <BillingView
        result={result}
        apps={apps}
        ai={ai}
        switches={named}
        canSwitch={canSwitch}
        offlineDescriptions={offlineDescriptions}
        offlineDrift={drift}
        stopDescriptions={stopDescriptions}
      />
    </div>
  );
}
