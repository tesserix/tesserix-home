import { getCurrentSession, hasCapability } from "@tesserix/platform-auth";

import { SurfaceTabs } from "@/components/kit/surface-tabs";
import { resolveActors } from "@/lib/audit-actors";
import { recentDevRuntimeRuns } from "@/lib/dev-runtime";
import { requiresCapability } from "@/lib/internal-access";
import type { MaintenanceEnvironment } from "@/lib/maintenance";
import { fetchMaintenance } from "@/lib/platform-api";
import { DevRuntimeCard } from "./dev-runtime-card";
import { MaintenanceView } from "./maintenance-view";

export const dynamic = "force-dynamic";

export const metadata = { title: "Maintenance" };

/**
 * mark8ly's maintenance switch (mark8ly#1576), one per environment, and
 * mark8ly development's start / stop.
 *
 * Reaching the page needs `platform` (routes.ts). Changing maintenance also
 * needs `manage-maintenance`, and starting or stopping development needs
 * `manage-development`; actions.ts checks both live. Without them the page is
 * read-only.
 */
export default async function MaintenancePage() {
  const [production, development, runs, session] = await Promise.all([
    fetchMaintenance("mark8ly", "production").catch(() => null),
    fetchMaintenance("mark8ly", "development").catch(() => null),
    recentDevRuntimeRuns().catch(() => null),
    getCurrentSession(),
  ]);

  const may = (verb: "manage-maintenance" | "manage-development") =>
    !requiresCapability() || (hasCapability(session?.roles, "platform") && hasCapability(session?.roles, verb));
  const actors = await resolveActors(
    [...(production?.history ?? []), ...(development?.history ?? [])].map((c) => c.changed_by),
  ).catch(() => new Map());

  const panel = (environment: MaintenanceEnvironment, data: typeof production) =>
    data === null ? (
      // Not "off": an unknown state must not read as a safe one.
      <p className="text-sm text-muted-foreground">
        The {environment} maintenance state could not be loaded. This is a connection problem, not
        &ldquo;maintenance is off&rdquo; — reload before changing anything.
      </p>
    ) : (
      <MaintenanceView
        product="mark8ly"
        environment={environment}
        state={data.maintenance}
        history={data.history.map((c) => ({ ...c, changed_by: actors.get(c.changed_by)?.label ?? c.changed_by }))}
        canManage={may("manage-maintenance")}
      />
    );

  return (
    <main className="space-y-6 p-6">
      <header>
        <h1 className="text-xl font-semibold">Maintenance</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          For rare planned work. While on, mark8ly&apos;s storefronts show a back-soon page and block
          checkout, admin refuses writes, and onboarding pauses sign-ups. It stays on until someone
          turns it off; mark8ly picks up a change within about a minute. Production and development
          each have their own switch.
        </p>
      </header>
      <SurfaceTabs
        label="Maintenance environments"
        tabs={[
          // A switch that is on shows on its tab, so it is seen from the other one too.
          { id: "production", label: "Production", badge: production?.maintenance.active ? " (on)" : undefined, content: panel("production", production) },
          {
            id: "development",
            label: "Development",
            badge: development?.maintenance.active ? " (on)" : undefined,
            content: (
              <div className="space-y-8">
                {/* First: whether development is running matters before its switch does. */}
                <DevRuntimeCard runs={runs} canManage={may("manage-development")} />
                {panel("development", development)}
              </div>
            ),
          },
        ]}
      />
    </main>
  );
}
