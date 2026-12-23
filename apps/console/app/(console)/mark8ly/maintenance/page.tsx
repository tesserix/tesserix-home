import { getCurrentSession, hasCapability } from "@tesserix/platform-auth";

import { resolveActors } from "@/lib/audit-actors";
import { requiresCapability } from "@/lib/internal-access";
import { fetchMaintenance } from "@/lib/platform-api";
import { MaintenanceView } from "./maintenance-view";

export const dynamic = "force-dynamic";

export const metadata = { title: "Maintenance" };

/**
 * mark8ly's maintenance switch (mark8ly#1576).
 *
 * Reaching the page needs `platform` (routes.ts); changing anything also needs
 * `manage-maintenance`, which actions.ts and platform-api both check. Without
 * it the page is read-only.
 */
export default async function MaintenancePage() {
  const [data, session] = await Promise.all([
    fetchMaintenance("mark8ly").catch(() => null),
    getCurrentSession(),
  ]);

  if (data === null) {
    // Not "off": an unknown state must not read as a safe one.
    return (
      <main className="p-6">
        <h1 className="text-xl font-semibold">Maintenance</h1>
        <p className="mt-4 text-sm text-muted-foreground">
          The maintenance state could not be loaded. This is a connection problem, not
          &ldquo;maintenance is off&rdquo; — reload before changing anything.
        </p>
      </main>
    );
  }

  const canManage =
    !requiresCapability() ||
    (hasCapability(session?.roles, "platform") && hasCapability(session?.roles, "manage-maintenance"));
  const actors = await resolveActors(data.history.map((c) => c.changed_by)).catch(() => new Map());

  return (
    <MaintenanceView
      product="mark8ly"
      state={data.maintenance}
      history={data.history.map((c) => ({ ...c, changed_by: actors.get(c.changed_by)?.label ?? c.changed_by }))}
      canManage={canManage}
    />
  );
}
