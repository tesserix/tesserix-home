"use server";

import { revalidatePath } from "next/cache";
import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";
import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import { putDenylist, writeDenylist } from "@/lib/app-switches/denylist";
import { AuditWriteError, auditedOperation } from "@/lib/db/audit-repo";
import { tesserixTx, type TxQuery } from "@/lib/db/tesserix";
import { fetchAiUsageBreakdown } from "@/lib/platform-api";

/**
 * Cut AI and its Restore on the Billing page. Gated on `billing` AND `kill-switch`
 * (the one operator verb super-admin does not hold). The switch row and the
 * gateway's denylist change in one transaction: if the list can't be written,
 * nothing is recorded, so the page never says "AI cut" while the gateway serves.
 */

export type SwitchResult = { ok: true } | { ok: false; message: string };

interface SwitchInput {
  readonly appId: string;
  readonly reason: string;
  readonly confirm: string;
}

/** A refusal the operator can act on; its message is shown as is. */
class Refused extends Error {}

interface AppRow {
  id: string;
  production: boolean;
  gateway_actor: string | null;
  ai_cap_usd: string | number | null;
}

/** Serialises every denylist writer (these actions and the collector's cap check) so none writes a list missing another's change. */
export const DENYLIST_LOCK = "SELECT pg_advisory_xact_lock(hashtext('billing_switches_denylist'))";

async function loadApp(query: TxQuery, input: SwitchInput): Promise<AppRow> {
  await query(DENYLIST_LOCK);
  const reason = input.reason.trim();
  if (reason.length < 10) throw new Refused("Give a reason of at least 10 characters.");
  const [app] = await query<AppRow>(`SELECT id, production, gateway_actor, ai_cap_usd FROM billing_apps WHERE id = $1`, [input.appId]);
  if (!app) throw new Refused("No such app.");
  if (app.production && input.confirm.trim() !== app.id) throw new Refused(`Type ${app.id} to confirm.`);
  return app;
}

async function run(input: SwitchInput, action: "billing.switch.apply" | "billing.switch.restore", work: (sub: string) => Promise<void>): Promise<SwitchResult> {
  const done = action === "billing.switch.apply" ? "cut" : "restored";
  const session = await getCurrentSession();
  const sub = session?.sub ?? "unknown";
  try {
    await auditedOperation({
      actor: sub,
      target: `billing/${input.appId}`,
      operation: async () => {
        await checkOperatorCapabilityLive(session, "billing");
        await checkOperatorCapabilityLive(session, "kill-switch");
        await work(sub);
      },
      describe: () => ({ action, summary: { cut_ai: 1 } }),
    });
  } catch (cause) {
    if (cause instanceof CapabilityError) return { ok: false, message: "You don't have permission to switch apps off." };
    if (cause instanceof Refused) return { ok: false, message: cause.message };
    // The audit row is written after the switch committed, so the switch stands.
    if (cause instanceof AuditWriteError) {
      revalidatePath("/platform/billing");
      return { ok: false, message: `AI was ${done}, but its audit record didn't save. Tell an admin.` };
    }
    return { ok: false, message: "The gateway's list wasn't updated, so nothing was switched. Try again." };
  }
  revalidatePath("/platform/billing");
  return { ok: true };
}

export async function cutAiAction(input: SwitchInput): Promise<SwitchResult> {
  return run(input, "billing.switch.apply", (sub) =>
    tesserixTx(async (query) => {
      const app = await loadApp(query, input);
      if (!app.gateway_actor) throw new Refused("This app has no AI caller to cut.");
      const inserted = await query(
        `INSERT INTO billing_switches (app_id, switch, actor, reason) VALUES ($1, 'cut-ai', $2, $3)
         ON CONFLICT (app_id, switch) WHERE restored_at IS NULL DO NOTHING RETURNING id`,
        [app.id, sub, input.reason.trim()],
      );
      if (inserted.length === 0) throw new Refused("AI is already cut for this app.");
      await writeDenylist(query, putDenylist);
    }),
  );
}

export async function restoreAiAction(input: SwitchInput & { readonly allowOverCap: boolean }): Promise<SwitchResult> {
  return run(input, "billing.switch.restore", (sub) =>
    tesserixTx(async (query) => {
      const app = await loadApp(query, input);
      const month = new Date().toISOString().slice(0, 7);
      if (app.ai_cap_usd !== null && app.gateway_actor && !input.allowOverCap) {
        const spent = await monthToDateAi(app.gateway_actor);
        if (spent >= Number(app.ai_cap_usd))
          throw new Refused("This app is over its AI cap this month. Tick allow over cap to restore it.");
      }
      const restored = await query(
        `UPDATE billing_switches SET restored_at = now(), restored_by = $2, restore_reason = $3, over_cap_month = $4
          WHERE app_id = $1 AND switch = 'cut-ai' AND restored_at IS NULL RETURNING id`,
        [app.id, sub, input.reason.trim(), input.allowOverCap ? month : null],
      );
      if (restored.length === 0) throw new Refused("AI isn't cut for this app.");
      await writeDenylist(query, putDenylist);
    }),
  );
}

/** This UTC month's AI cost for one gateway caller. */
async function monthToDateAi(actor: string): Promise<number> {
  try {
    const usage = await fetchAiUsageBreakdown("service", { window: "mtd" });
    return usage.rows.find((r) => r.key === actor)?.costUsd ?? 0;
  } catch {
    throw new Refused("Couldn't read this month's AI usage to check the cap. Try again, or tick allow over cap.");
  }
}
