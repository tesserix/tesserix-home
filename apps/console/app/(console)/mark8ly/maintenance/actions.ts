"use server";

import { revalidatePath } from "next/cache";
import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";

import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import { auditedOperation } from "@/lib/db/audit-repo";
import { tesserixQuery } from "@/lib/db/tesserix";
import { dispatchDevRuntime, isDevRuntimeAction } from "@/lib/dev-runtime";
import { putMaintenance } from "@/lib/platform-api";
import {
  MAINTENANCE_ENVIRONMENTS,
  MAINTENANCE_SURFACES,
  MAX_MAINTENANCE_MESSAGE,
  type MaintenanceChangeRequest,
  type MaintenanceEnvironment,
  type MaintenanceSurface,
} from "@/lib/maintenance";

// Pinned server-side: an action is a public endpoint, so the product never
// comes from the client.
const PRODUCT = "mark8ly";

export type MaintenanceActionResult = { ok: true } | { ok: false; message: string };

/**
 * Turn mark8ly's maintenance on, change it, or turn it off.
 *
 * Gated on `platform` AND `manage-maintenance`, the same pair platform-api
 * checks. No console-side audit row: platform-api records the change and its
 * `maintenance.on`/`.off`/`.edit` audit entry in one transaction.
 */
export async function setMaintenanceAction(input: {
  environment: MaintenanceEnvironment;
  active: boolean;
  surfaces: string[];
  message: string;
  ends_at: string | null;
}): Promise<MaintenanceActionResult> {
  if (!MAINTENANCE_ENVIRONMENTS.includes(input.environment)) {
    return { ok: false, message: "Unknown environment." };
  }
  const surfaces = MAINTENANCE_SURFACES.filter((s) => input.surfaces.includes(s));
  const message = input.message.trim();
  if (input.active && surfaces.length === 0) {
    return { ok: false, message: "Choose at least one surface." };
  }
  if (message.length > MAX_MAINTENANCE_MESSAGE) {
    return { ok: false, message: `The message is limited to ${MAX_MAINTENANCE_MESSAGE} characters.` };
  }
  let endsAt: string | null = null;
  if (input.active && input.ends_at) {
    const parsed = new Date(input.ends_at);
    if (Number.isNaN(parsed.getTime())) return { ok: false, message: "The expected end is not a valid time." };
    if (parsed.getTime() <= Date.now()) return { ok: false, message: "The expected end must be in the future." };
    endsAt = parsed.toISOString();
  }
  const change: MaintenanceChangeRequest = input.active
    ? { active: true, surfaces: surfaces as MaintenanceSurface[], message: message || null, ends_at: endsAt }
    : { active: false, surfaces: [], message: null, ends_at: null };

  try {
    const session = await getCurrentSession();
    await checkOperatorCapabilityLive(session, "platform");
    await checkOperatorCapabilityLive(session, "manage-maintenance");
    await putMaintenance(PRODUCT, input.environment, change);
  } catch (cause) {
    return {
      ok: false,
      message:
        cause instanceof CapabilityError
          ? "You don't have permission to change maintenance mode."
          : "Maintenance mode could not be changed. Reload the page to see the current state before trying again.",
    };
  }
  revalidatePath("/mark8ly/maintenance");
  return { ok: true };
}

/**
 * Start, stop or check mark8ly development by dispatching mark8ly's own
 * "Development start / stop" workflow. Gated on `platform` AND
 * `manage-development`, and audited here: the workflow runs as the token's
 * GitHub user, so this row is the only record of which operator asked.
 */
export async function devRuntimeAction(action: string): Promise<MaintenanceActionResult> {
  if (!isDevRuntimeAction(action)) return { ok: false, message: "Unknown action." };
  const session = await getCurrentSession();
  try {
    await auditedOperation({
      actor: session?.sub ?? "unknown",
      target: "mark8ly/development",
      operation: async () => {
        await checkOperatorCapabilityLive(session, "platform");
        await checkOperatorCapabilityLive(session, "manage-development");
        if (action === "start") await refuseWhileSpendStopped();
        await dispatchDevRuntime(action);
      },
      describe: () => ({ action: `development.${action}`, summary: { requests: 1 } }),
    });
  } catch (cause) {
    if (cause instanceof SpendStopped) return { ok: false, message: cause.message };
    return {
      ok: false,
      message:
        cause instanceof CapabilityError
          ? "You don't have permission to start or stop development."
          : "The request did not reach mark8ly's workflow. Check the recent runs before trying again.",
    };
  }
  revalidatePath("/mark8ly/maintenance");
  return { ok: true };
}

class SpendStopped extends Error {}

/** The Billing page's Stop spend owns development while it is on; its Restore starts it again. */
async function refuseWhileSpendStopped(): Promise<void> {
  let rows: unknown[];
  try {
    rows = await tesserixQuery(
      `SELECT id FROM billing_switches WHERE app_id = $1 AND switch = 'stop-spend' AND restored_at IS NULL`,
      ["mark8ly-development"],
    );
  } catch {
    throw new SpendStopped("Couldn't check the Billing page's switches, so development wasn't started. Try again.");
  }
  if (rows.length > 0) throw new SpendStopped("Billing has stopped spend for mark8ly development. Bring it back from the Billing page.");
}
