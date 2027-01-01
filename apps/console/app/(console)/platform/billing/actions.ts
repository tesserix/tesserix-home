"use server";

import { revalidatePath } from "next/cache";
import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";
import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import { putDenylist, writeDenylist } from "@/lib/app-switches/denylist";
import { OfflineRefused, offlineDriver } from "@/lib/app-switches/offline";
import { StopSpendRefused, stopSpendDriver } from "@/lib/app-switches/stop-spend";
import type { SwitchKind, SwitchStep } from "@/lib/app-costs/registry";
import { AuditWriteError, auditedOperation } from "@/lib/db/audit-repo";
import { tesserixTx, type TxQuery } from "@/lib/db/tesserix";
import { fetchAiUsageBreakdown } from "@/lib/platform-api";

/**
 * The Billing page's switches (Cut AI, Offline, Stop spend, Full freeze) and their Restores. Gated on
 * `billing` AND `kill-switch` (the one operator verb super-admin does not hold).
 * The switch row and the external change (the gateway's denylist, the site's
 * offline key, a product's maintenance) happen in one transaction, the external
 * change last: if it fails, nothing is recorded, so the page never says a switch
 * is on while the app runs as before. Stop spend is the exception: it changes one
 * resource at a time, so it records the row as `applying` first and each step's
 * outcome after, and the page never loses track of something it changed.
 */

export type SwitchResult = { ok: true; notice?: string } | { ok: false; message: string };

interface SwitchInput {
  readonly appId: string;
  readonly reason: string;
  readonly confirm: string;
}

/** What a switch's work hands back to `run`: a notice, a failure to report after auditing, extra audit counts. */
interface Outcome {
  readonly notice?: string;
  readonly error?: string;
  readonly summary?: Record<string, number>;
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
  stop_target: string | null;
}

type Kind = SwitchKind | "freeze" | "restore-all";
const WORDS: Record<
  Kind,
  {
    summary: string;
    apply: string;
    restore: string;
    failed: string;
    restoreFailed: string;
  }
> = {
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
  "stop-spend": {
    summary: "stop_spend",
    apply: "Spend was stopped",
    restore: "Spend was restored",
    failed: "Spend wasn't stopped. Try again.",
    restoreFailed: "Spend is still stopped; nothing was changed. Try again.",
  },
  freeze: {
    summary: "freeze",
    apply: "The app was frozen",
    restore: "The app was restored",
    failed: "The app wasn't frozen. Try again.",
    restoreFailed: "The app wasn't restored. Try again.",
  },
  "restore-all": {
    summary: "restore_all",
    apply: "Everything was restored",
    restore: "Everything was restored",
    failed: "Nothing was restored. Try again.",
    restoreFailed: "Nothing was restored. Try again.",
  },
};

const AI_ALREADY_CUT = "AI is already cut for this app.";

const LABEL: Record<SwitchKind, string> = {
  "cut-ai": "Cut AI",
  offline: "Offline",
  "stop-spend": "Stop spend",
};

/** Serialises every switch writer (these actions and the collector's cap check) so none writes a list missing another's change. */
const DENYLIST_LOCK = "SELECT pg_advisory_xact_lock(hashtext('billing_switches_denylist'))";

async function loadApp(query: TxQuery, input: SwitchInput): Promise<AppRow> {
  await query(DENYLIST_LOCK);
  const reason = input.reason.trim();
  if (reason.length < 10) throw new Refused("Give a reason of at least 10 characters.");
  const [app] = await query<AppRow>(
    `SELECT id, production, gateway_actor, ai_cap_usd, account_id, offline_target, stop_target FROM billing_apps WHERE id = $1`,
    [input.appId],
  );
  if (!app) throw new Refused("No such app.");
  if (app.production && input.confirm.trim() !== app.id) throw new Refused(`Type ${app.id} to confirm.`);
  return app;
}

type Action = "billing.switch.apply" | "billing.switch.restore";

/** What the operator sees for a failed switch: a refusal as is, anything else as the kind's failure line. */
function messageFor(kind: Kind, action: Action, cause: unknown): string {
  if (cause instanceof Refused || cause instanceof OfflineRefused || cause instanceof StopSpendRefused) return cause.message;
  // The cause's name only: enough to tell AccessDenied from a timeout, nothing sensitive.
  console.error(`billing: ${kind} ${action} failed`, cause instanceof Error ? cause.name : "unknown");
  return action === "billing.switch.apply" ? WORDS[kind].failed : WORDS[kind].restoreFailed;
}

async function run(kind: Kind, input: SwitchInput, action: Action, work: (sub: string) => Promise<Outcome | void>): Promise<SwitchResult> {
  const words = WORDS[kind];
  let outcome: Outcome = {};
  const session = await getCurrentSession();
  const sub = session?.sub ?? "unknown";
  try {
    await auditedOperation({
      actor: sub,
      target: `billing/${input.appId}`,
      operation: async () => {
        await checkOperatorCapabilityLive(session, "billing");
        await checkOperatorCapabilityLive(session, "kill-switch");
        outcome = (await work(sub)) ?? {};
      },
      describe: () => ({
        action,
        summary: { [words.summary]: 1, ...outcome.summary },
      }),
    });
  } catch (cause) {
    if (cause instanceof CapabilityError)
      return {
        ok: false,
        message: "You don't have permission to switch apps off.",
      };
    // The audit row is written after the switch committed, so the switch stands.
    if (cause instanceof AuditWriteError) {
      revalidatePath("/platform/billing");
      const done = action === "billing.switch.apply" ? words.apply : words.restore;
      return {
        ok: false,
        message: `${done}, but its audit record didn't save. Tell an admin.`,
      };
    }
    return { ok: false, message: messageFor(kind, action, cause) };
  }
  revalidatePath("/platform/billing");
  if (outcome.error) return { ok: false, message: outcome.error };
  return outcome.notice ? { ok: true, notice: outcome.notice } : { ok: true };
}

export async function cutAiAction(input: SwitchInput): Promise<SwitchResult> {
  return run("cut-ai", input, "billing.switch.apply", (sub) => cutAi(input, sub));
}

function cutAi(input: SwitchInput, sub: string): Promise<void> {
  return tesserixTx(async (query) => {
    const app = await loadApp(query, input);
    if (!app.gateway_actor) throw new Refused("This app has no AI caller to cut.");
    const inserted = await query(
      `INSERT INTO billing_switches (app_id, switch, actor, reason) VALUES ($1, 'cut-ai', $2, $3)
         ON CONFLICT (app_id, switch) WHERE restored_at IS NULL DO NOTHING RETURNING id`,
      [app.id, sub, input.reason.trim()],
    );
    if (inserted.length === 0) throw new Refused(AI_ALREADY_CUT);
    await writeDenylist(query, putDenylist);
  });
}

export async function restoreAiAction(input: SwitchInput & { readonly allowOverCap: boolean }): Promise<SwitchResult> {
  return run("cut-ai", input, "billing.switch.restore", (sub) => restoreAi(input, sub));
}

function restoreAi(input: SwitchInput & { readonly allowOverCap: boolean }, sub: string): Promise<void> {
  return tesserixTx(async (query) => {
    const app = await loadApp(query, input);
    const month = new Date().toISOString().slice(0, 7);
    if (app.ai_cap_usd !== null && app.gateway_actor && !input.allowOverCap) {
      const spent = await monthToDateAi(app.gateway_actor);
      if (spent >= Number(app.ai_cap_usd)) throw new Refused("This app is over its AI cap this month. Tick allow over cap to restore it.");
    }
    const restored = await query(
      `UPDATE billing_switches SET restored_at = now(), restored_by = $2, restore_reason = $3, over_cap_month = $4
          WHERE app_id = $1 AND switch = 'cut-ai' AND restored_at IS NULL RETURNING id`,
      [app.id, sub, input.reason.trim(), input.allowOverCap ? month : null],
    );
    if (restored.length === 0) throw new Refused("AI isn't cut for this app.");
    await writeDenylist(query, putDenylist);
  });
}

export async function offlineAction(input: SwitchInput): Promise<SwitchResult> {
  return run("offline", input, "billing.switch.apply", (sub) => takeOffline(input, sub));
}

function takeOffline(input: SwitchInput, sub: string): Promise<void> {
  return tesserixTx(async (query) => {
    const app = await loadApp(query, input);
    if (!app.offline_target) throw new Refused("Offline isn't wired for this app.");
    const inserted = await query(
      `INSERT INTO billing_switches (app_id, switch, actor, reason) VALUES ($1, 'offline', $2, $3)
         ON CONFLICT (app_id, switch) WHERE restored_at IS NULL DO NOTHING RETURNING id`,
      [app.id, sub, input.reason.trim()],
    );
    if (inserted.length === 0) throw new Refused("The app is already offline.");
    await offlineDriver(app.offline_target, app.account_id).takeOffline();
  });
}

export async function restoreOfflineAction(input: SwitchInput): Promise<SwitchResult> {
  return run("offline", input, "billing.switch.restore", (sub) => bringOnline(input, sub));
}

function bringOnline(input: SwitchInput, sub: string): Promise<Outcome | void> {
  return tesserixTx(async (query) => {
    const app = await loadApp(query, input);
    // Its functions would answer errors, and the status would still read Stopped.
    if ((await activeKinds(query, app.id)).includes("stop-spend")) {
      throw new Refused("Spend is still stopped, so the app can't serve. Resume spend first, or use Restore everything.");
    }
    const restored = await query(
      `UPDATE billing_switches SET restored_at = now(), restored_by = $2, restore_reason = $3
          WHERE app_id = $1 AND switch = 'offline' AND restored_at IS NULL RETURNING id`,
      [app.id, sub, input.reason.trim()],
    );
    if (restored.length === 0 || !app.offline_target) throw new Refused("The app isn't offline.");
    const outcome = await offlineDriver(app.offline_target, app.account_id).restore();
    if (outcome === "changed-since") {
      const product = app.offline_target.split(":")[1];
      return {
        notice: `Restored. ${product}'s maintenance was changed since, so it is still on. Turn it off on the Maintenance page.`,
      };
    }
  });
}

const activeKinds = (query: TxQuery, appId: string) =>
  query<{ switch: SwitchKind }>(`SELECT switch FROM billing_switches WHERE app_id = $1 AND restored_at IS NULL`, [appId]).then((rows) =>
    rows.map((r) => r.switch),
  );

const describeSteps = (steps: readonly SwitchStep[]) => steps.map((s) => (s.detail ? `${s.name} (${s.detail})` : s.name)).join(", ");

export async function stopSpendAction(input: SwitchInput): Promise<SwitchResult> {
  return run("stop-spend", input, "billing.switch.apply", (sub) => stopSpend(input, sub));
}

/** Offline first (reused if on), then the row as `applying`, then each step, then the outcome. */
async function stopSpend(input: SwitchInput, sub: string): Promise<Outcome> {
  const { app, offline } = await tesserixTx(async (query) => {
    const app = await loadApp(query, input);
    if (!app.stop_target) throw new Refused("Stop spend isn't wired for this app.");
    if (!app.offline_target) throw new Refused("Stop spend also shows the offline page, and Offline isn't wired for this app yet.");
    const kinds = await activeKinds(query, app.id);
    if (kinds.includes("stop-spend")) throw new Refused("Spend is already stopped for this app.");
    return { app, offline: kinds.includes("offline") };
  });
  const driver = stopSpendDriver(app.stop_target!, app.account_id);
  // Read-only, and before anything changes: a refusal here leaves the app as it was.
  const saved = await driver.snapshot();
  if (!offline) await takeOffline(input, sub);
  let id: string;
  try {
    id = await tesserixTx(async (query) => {
      await loadApp(query, input);
      const inserted = await query<{ id: string }>(
        `INSERT INTO billing_switches (app_id, switch, actor, reason, state, saved_state) VALUES ($1, 'stop-spend', $2, $3, 'applying', $4)
       ON CONFLICT (app_id, switch) WHERE restored_at IS NULL DO NOTHING RETURNING id`,
        [app.id, sub, input.reason.trim(), JSON.stringify(saved)],
      );
      if (inserted.length === 0) throw new Refused("Spend is already stopped for this app.");
      return inserted[0].id;
    });
  } catch (cause) {
    if (cause instanceof Refused) throw cause;
    console.error("billing: stop-spend record failed", cause instanceof Error ? cause.name : "unknown");
    return {
      error: "The app is offline, but spend wasn't stopped: the switch couldn't be recorded. Restore everything brings it back online.",
    };
  }
  let steps: SwitchStep[];
  try {
    steps = await driver.stop(saved);
  } catch (cause) {
    // Before any resource, e.g. the role couldn't be assumed.
    steps = [
      {
        name: "Stop spend",
        ok: false,
        detail: cause instanceof Error ? cause.name : "unknown",
      },
    ];
  }
  const bad = steps.filter((s) => !s.ok);
  try {
    await tesserixTx(async (query) => {
      await loadApp(query, input);
      // Not a row someone restored while the steps ran.
      await query(`UPDATE billing_switches SET state = $2, steps = $3 WHERE id = $1 AND restored_at IS NULL`, [
        id,
        bad.length ? "partial" : "on",
        JSON.stringify(steps),
      ]);
    });
  } catch (cause) {
    console.error("billing: stop-spend outcome failed", cause instanceof Error ? cause.name : "unknown");
    return {
      summary: bad.length ? { steps_failed: bad.length } : undefined,
      error: "Spend was stopped, but its result wasn't recorded. The page shows Partially switched; Restore everything undoes it.",
    };
  }
  const summary = bad.length ? { steps_failed: bad.length } : undefined;
  if (bad.length === steps.length) {
    return {
      summary,
      error: `Spend wasn't stopped: ${describeSteps(bad)}. The app is offline; Restore everything brings it back.`,
    };
  }
  if (bad.length) {
    return {
      summary,
      notice: `Stopped, but ${bad.length} of ${steps.length} steps failed: ${describeSteps(bad)}. Restore undoes the rest.`,
    };
  }
  return {};
}

export async function resumeSpendAction(input: SwitchInput): Promise<SwitchResult> {
  return run("stop-spend", input, "billing.switch.restore", (sub) => resumeSpend(input, sub, true));
}

/** Puts the saved state back. Offline stays on; `sayOffline` adds the notice that it did. */
async function resumeSpend(input: SwitchInput, sub: string, sayOffline: boolean): Promise<Outcome> {
  const { app, row, offline } = await tesserixTx(async (query) => {
    const app = await loadApp(query, input);
    const [row] = await query<{ id: string; saved_state: unknown; in_flight: boolean }>(
      `SELECT id, saved_state, state = 'applying' AND applied_at > now() - interval '2 minutes' AS in_flight
         FROM billing_switches WHERE app_id = $1 AND switch = 'stop-spend' AND restored_at IS NULL`,
      [app.id],
    );
    if (!row || !app.stop_target) throw new Refused("Spend isn't stopped for this app.");
    // A stop still running would set functions back to 0 after this restored them.
    if (row.in_flight) throw new Refused("Stop spend is still being applied. Try again in a couple of minutes.");
    return {
      app,
      row,
      offline: (await activeKinds(query, app.id)).includes("offline"),
    };
  });
  const steps = await stopSpendDriver(app.stop_target!, app.account_id).restore(row.saved_state);
  const bad = steps.filter((s) => !s.ok);
  await tesserixTx(async (query) => {
    await loadApp(query, input);
    if (bad.length) {
      await query(`UPDATE billing_switches SET state = 'partial', steps = $2 WHERE id = $1 AND restored_at IS NULL`, [
        row.id,
        JSON.stringify(steps),
      ]);
    } else {
      await query(
        `UPDATE billing_switches SET restored_at = now(), restored_by = $2, restore_reason = $3 WHERE id = $1 AND restored_at IS NULL`,
        [row.id, sub, input.reason.trim()],
      );
    }
  });
  if (bad.length) {
    return {
      summary: { steps_failed: bad.length },
      error: `Spend is still stopped: ${describeSteps(bad)} didn't restore. Try again.`,
    };
  }
  if (!sayOffline || !offline) return {};
  // The dev runtime's start runs in a workflow; a 204 only means it was asked.
  const restored = app.stop_target!.startsWith("dev-runtime:")
    ? "Start requested; its progress is on mark8ly › Maintenance."
    : "Spend restored.";
  return { notice: `${restored} The app is still offline. Bring it back online when ready.` };
}

export async function freezeAction(input: SwitchInput): Promise<SwitchResult> {
  return run("freeze", input, "billing.switch.apply", async (sub) => {
    const stopped = await stopSpend(input, sub);
    if (stopped.error) return stopped;
    try {
      await cutAi(input, sub);
    } catch (cause) {
      // Already cut: the app is frozen all the same.
      if (cause instanceof Refused && cause.message === AI_ALREADY_CUT) return stopped;
      // Spend stays stopped: that is most of what a freeze is for.
      const lead = stopped.notice ?? "Spend stopped and the app is offline.";
      return {
        summary: { ...stopped.summary, ai_not_cut: 1 },
        notice: `${lead} AI wasn't cut: ${messageFor("cut-ai", "billing.switch.apply", cause)}`,
      };
    }
    return stopped;
  });
}

export async function restoreAllAction(input: SwitchInput & { readonly allowOverCap?: boolean }): Promise<SwitchResult> {
  return run("restore-all", input, "billing.switch.restore", async (sub) => {
    const kinds = await tesserixTx(async (query) => activeKinds(query, (await loadApp(query, input)).id));
    if (kinds.length === 0) throw new Refused("Nothing is switched on for this app.");
    // Reverse of how a freeze applies them: Offline last, so the app comes back only once it can serve.
    const steps: [SwitchKind, () => Promise<Outcome | void>][] = [
      ["cut-ai", () => restoreAi({ ...input, allowOverCap: input.allowOverCap ?? false }, sub)],
      ["stop-spend", () => resumeSpend(input, sub, false)],
      ["offline", () => bringOnline(input, sub)],
    ];
    const done: string[] = [];
    const notices: string[] = [];
    for (const [kind, step] of steps) {
      if (!kinds.includes(kind)) continue;
      let message: string | undefined;
      try {
        const outcome = (await step()) ?? {};
        message = outcome.error;
        if (outcome.notice) notices.push(outcome.notice);
      } catch (cause) {
        message = messageFor(kind, "billing.switch.restore", cause);
      }
      if (message) {
        return {
          error: `${LABEL[kind]} wasn't restored: ${message}${done.length ? ` Already restored: ${done.join(", ")}.` : ""}`,
        };
      }
      done.push(LABEL[kind]);
    }
    return notices.length ? { notice: notices.join(" ") } : {};
  });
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
