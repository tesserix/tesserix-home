"use server";

import { revalidatePath } from "next/cache";
import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";

import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import { putMaintenance } from "@/lib/platform-api";
import {
  MAINTENANCE_SURFACES,
  MAX_MAINTENANCE_MESSAGE,
  type MaintenanceChangeRequest,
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
  active: boolean;
  surfaces: string[];
  message: string;
  ends_at: string | null;
}): Promise<MaintenanceActionResult> {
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
    await putMaintenance(PRODUCT, change);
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
