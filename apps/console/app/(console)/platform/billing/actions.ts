"use server";

import { revalidatePath } from "next/cache";
import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";
import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import { putDenylist, writeDenylist } from "@/lib/app-switches/denylist";
import { OfflineRefused, offlineDriver } from "@/lib/app-switches/offline";
import { AuditWriteError, auditedOperation } from "@/lib/db/audit-repo";
import { tesserixTx, type TxQuery } from "@/lib/db/tesserix";
import { fetchAiUsageBreakdown } from "@/lib/platform-api";

/**
 * The Billing page's switches, Cut AI and Offline, and their Restores. Gated on
 * `billing` AND `kill-switch` (the one operator verb super-admin does not hold).
 * The switch row and the external change (the gateway's denylist, the site's
 * offline key, a product's maintenance) happen in one transaction, the external
 * change last: if it fails, nothing is recorded, so the page never says a switch
 * is on while the app runs as before.
 */

export type SwitchResult = { ok: true; notice?: string } | { ok: false; message: string };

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
  account_id: string;
  offline_target: string | null;
}

type Kind = "cut-ai" | "offline";
const WORDS: Record<Kind, { summary: string; apply: string; restore: string; failed: string; restoreFailed: string }> = {
  "cut-ai": {
    summary: "cut_ai",
    apply: "AI was cut",
    restore: "AI was restored",
    failed: "The gateway's list wasn't updated, so nothing was switched. Try again.",
    restoreFailed: "The gateway's list wasn't updated, so AI is still cut. Try again.",
  },
  offline: {
    summary: "offline",
    apply: "The app was taken offline",
    restore: "The app was brought back",
    failed: "The app wasn't taken offline, so nothing was switched. Try again.",
    restoreFailed: "The app is still offline; nothing was changed. Try again.",
  },
};

/** Serialises every switch writer (these actions and the collector's cap check) so none writes a list missing another's change. */
const DENYLIST_LOCK = "SELECT pg_advisory_xact_lock(hashtext('billing_switches_denylist'))";

async function loadApp(query: TxQuery, input: SwitchInput): Promise<AppRow> {
  await query(DENYLIST_LOCK);
  const reason = input.reason.trim();
  if (reason.length < 10) throw new Refused("Give a reason of at least 10 characters.");
  const [app] = await query<AppRow>(`SELECT id, production, gateway_actor, ai_cap_usd, account_id, offline_target FROM billing_apps WHERE id = $1`, [input.appId]);
  if (!app) throw new Refused("No such app.");
  if (app.production && input.confirm.trim() !== app.id) throw new Refused(`Type ${app.id} to confirm.`);
  return app;
}

async function run(
  kind: Kind,
  input: SwitchInput,
  action: "billing.switch.apply" | "billing.switch.restore",
  work: (sub: string) => Promise<string | void>,
): Promise<SwitchResult> {
  const words = WORDS[kind];
  let notice: string | undefined;
  const session = await getCurrentSession();
  const sub = session?.sub ?? "unknown";
  try {
    await auditedOperation({
      actor: sub,
      target: `billing/${input.appId}`,
      operation: async () => {
        await checkOperatorCapabilityLive(session, "billing");
        await checkOperatorCapabilityLive(session, "kill-switch");
        const result = await work(sub);
        if (typeof result === "string") notice = result;
      },
      describe: () => ({ action, summary: { [words.summary]: 1 } }),
    });
  } catch (cause) {
    if (cause instanceof CapabilityError) return { ok: false, message: "You don't have permission to switch apps off." };
    if (cause instanceof Refused || cause instanceof OfflineRefused) return { ok: false, message: cause.message };
    // The audit row is written after the switch committed, so the switch stands.
    if (cause instanceof AuditWriteError) {
      revalidatePath("/platform/billing");
      const done = action === "billing.switch.apply" ? words.apply : words.restore;
      return { ok: false, message: `${done}, but its audit record didn't save. Tell an admin.` };
    }
    // The cause's name only: enough to tell AccessDenied from a timeout, nothing sensitive.
    console.error(`billing: ${kind} ${action} failed`, cause instanceof Error ? cause.name : "unknown");
    return { ok: false, message: action === "billing.switch.apply" ? words.failed : words.restoreFailed };
  }
  revalidatePath("/platform/billing");
  return notice ? { ok: true, notice } : { ok: true };
}

export async function cutAiAction(input: SwitchInput): Promise<SwitchResult> {
  return run("cut-ai", input, "billing.switch.apply", (sub) =>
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
  return run("cut-ai", input, "billing.switch.restore", (sub) =>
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

export async function offlineAction(input: SwitchInput): Promise<SwitchResult> {
  return run("offline", input, "billing.switch.apply", (sub) =>
    tesserixTx(async (query) => {
      const app = await loadApp(query, input);
      if (!app.offline_target) throw new Refused("Offline isn't wired for this app.");
      const inserted = await query(
        `INSERT INTO billing_switches (app_id, switch, actor, reason) VALUES ($1, 'offline', $2, $3)
         ON CONFLICT (app_id, switch) WHERE restored_at IS NULL DO NOTHING RETURNING id`,
        [app.id, sub, input.reason.trim()],
      );
      if (inserted.length === 0) throw new Refused("The app is already offline.");
      await offlineDriver(app.offline_target, app.account_id).takeOffline();
    }),
  );
}

export async function restoreOfflineAction(input: SwitchInput): Promise<SwitchResult> {
  return run("offline", input, "billing.switch.restore", (sub) =>
    tesserixTx(async (query) => {
      const app = await loadApp(query, input);
      const restored = await query(
        `UPDATE billing_switches SET restored_at = now(), restored_by = $2, restore_reason = $3
          WHERE app_id = $1 AND switch = 'offline' AND restored_at IS NULL RETURNING id`,
        [app.id, sub, input.reason.trim()],
      );
      if (restored.length === 0 || !app.offline_target) throw new Refused("The app isn't offline.");
      const outcome = await offlineDriver(app.offline_target, app.account_id).restore();
      if (outcome === "changed-since") {
        const product = app.offline_target.split(":")[1];
        return `Restored. ${product}'s maintenance was changed since, so it is still on. Turn it off on the Maintenance page.`;
      }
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
