import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const dbHolder = vi.hoisted(() => ({
  db: undefined as PGlite | undefined,
  txSql: [] as string[],
  auditFails: false,
  // A statement that fails, to stand for a database write that doesn't land.
  failOn: null as RegExp | null,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tesserix/platform-auth")>()),
  getCurrentSession: vi.fn(),
}));
vi.mock("@/lib/auth/operator", () => ({ checkOperatorCapabilityLive: vi.fn() }));
vi.mock("@/lib/platform-api", () => ({ fetchAiUsageBreakdown: vi.fn() }));
vi.mock("@/lib/app-switches/denylist", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-switches/denylist")>()),
  putDenylist: vi.fn(),
}));
const driver = vi.hoisted(() => ({
  takeOffline: vi.fn(async () => {}),
  restore: vi.fn(async (): Promise<"cleared" | "changed-since"> => "cleared"),
  describe: () => "test driver",
}));
vi.mock("@/lib/app-switches/offline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-switches/offline")>()),
  offlineDriver: vi.fn(() => driver),
}));
const spend = vi.hoisted(() => ({
  snapshot: vi.fn(async (): Promise<unknown> => ({ functions: [{ name: "server", reserved: null }] })),
  stop: vi.fn(async (): Promise<{ name: string; ok: boolean; detail?: string }[]> => []),
  restore: vi.fn(async (): Promise<{ name: string; ok: boolean; detail?: string }[]> => []),
  describe: () => "test spend driver",
}));
vi.mock("@/lib/app-switches/stop-spend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-switches/stop-spend")>()),
  stopSpendDriver: vi.fn(() => spend),
}));
vi.mock("@/lib/db/tesserix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/tesserix")>()),
  isDatabaseConfigured: () => true,
  tesserixQuery: async (sql: string, params: readonly unknown[] = []) => (await dbHolder.db!.query(sql, params as unknown[])).rows,
  tesserixTx: async (fn: (q: unknown) => Promise<unknown>) =>
    dbHolder.db!.transaction(async (tx) =>
      fn(async (sql: string, params: readonly unknown[] = []) => {
        dbHolder.txSql.push(sql);
        if (dbHolder.failOn?.test(sql)) throw new Error("connection reset");
        return (await tx.query(sql, params as unknown[])).rows;
      }),
    ),
}));
// Runs the operation and keeps what it would audit, like the real one minus the database.
const audited: { actor: string; target?: string; action: string; summary?: unknown }[] = [];
vi.mock("@/lib/db/audit-repo", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/audit-repo")>()),
  auditedOperation: vi.fn(async (spec: { actor: string; target?: string; operation: () => Promise<unknown>; describe: (r: unknown) => { action: string; summary: unknown } }) => {
    const result = await spec.operation();
    const d = spec.describe(result);
    // Like the real one: the audit row is written after the operation, and can fail.
    if (dbHolder.auditFails) throw new (await import("@/lib/db/audit-repo")).AuditWriteError(new Error("db down"));
    audited.push({ actor: spec.actor, target: spec.target, action: d.action, summary: d.summary });
    return result;
  }),
}));

import { CapabilityError, getCurrentSession } from "@tesserix/platform-auth";
import { checkOperatorCapabilityLive } from "@/lib/auth/operator";
import { putDenylist } from "@/lib/app-switches/denylist";
import { fetchAiUsageBreakdown } from "@/lib/platform-api";
import { OfflineRefused, offlineDriver } from "@/lib/app-switches/offline";
import { StopSpendRefused, stopSpendDriver } from "@/lib/app-switches/stop-spend";
import {
  cutAiAction,
  freezeAction,
  offlineAction,
  restoreAiAction,
  restoreAllAction,
  restoreOfflineAction,
  resumeSpendAction,
  stopSpendAction,
} from "./actions";

const MIGRATIONS = ["0072_billing_apps.sql", "0073_billing_switches.sql", "0074_billing_offline.sql", "0075_billing_stop_spend.sql", "0076_yes_hospital_offline.sql"].map((f) =>
  path.resolve(__dirname, "../../../../../../platform-api/migrations", f),
);

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  dbHolder.db = db;
  for (const file of MIGRATIONS) await db.exec(readFileSync(file, "utf-8"));
  await db.exec(`
    UPDATE billing_apps SET gateway_actor = 'yes-hospital-api-production', ai_cap_usd = 10 WHERE id = 'yes-hospital';
    UPDATE billing_apps SET gateway_actor = 'mark8ly-api-development' WHERE id = 'mark8ly-development';`);
});
afterAll(async () => db.close());

const REASON = "testing the kill switch";
const usage = (costUsd: number) => ({
  window: { key: "mtd", from: "", to: "", bucketSeconds: 86400 },
  by: "service",
  rows: [{ key: "yes-hospital-api-production", requests: 1, tokens: { input: 0, output: 0, cachedInput: 0 }, costUsd, errors: 0, blocked: 0 }],
});
const active = async () =>
  (await db.query<{ app_id: string }>(`SELECT app_id FROM billing_switches WHERE restored_at IS NULL AND switch = 'cut-ai' ORDER BY app_id`)).rows.map((r) => r.app_id);
const activeOffline = async () =>
  (await db.query<{ app_id: string }>(`SELECT app_id FROM billing_switches WHERE restored_at IS NULL AND switch = 'offline' ORDER BY app_id`)).rows.map((r) => r.app_id);

beforeEach(async () => {
  vi.clearAllMocks();
  audited.length = 0;
  dbHolder.txSql.length = 0;
  dbHolder.auditFails = false;
  dbHolder.failOn = null;
  await db.exec(`DELETE FROM billing_switches`);
  vi.mocked(getCurrentSession).mockResolvedValue({ sub: "sub-1" } as never);
  vi.mocked(checkOperatorCapabilityLive).mockResolvedValue(undefined);
  vi.mocked(putDenylist).mockResolvedValue(undefined);
  vi.mocked(fetchAiUsageBreakdown).mockResolvedValue(usage(2) as never);
  driver.takeOffline.mockReset().mockResolvedValue(undefined);
  driver.restore.mockReset().mockResolvedValue("cleared");
  spend.snapshot.mockReset().mockResolvedValue({ functions: [{ name: "server", reserved: null }] });
  spend.stop.mockReset().mockResolvedValue([{ name: "server", ok: true }, { name: "images", ok: true }, { name: "revalidation", ok: true }]);
  spend.restore.mockReset().mockResolvedValue([{ name: "server", ok: true }]);
});

const switches = async (appId: string) =>
  (
    await db.query<{ switch: string; state: string; saved_state: unknown; steps: unknown }>(
      `SELECT switch, state, saved_state, steps FROM billing_switches WHERE app_id = $1 AND restored_at IS NULL ORDER BY switch`,
      [appId],
    )
  ).rows;

describe("cutAiAction", () => {
  it("checks billing and kill-switch before anything else", async () => {
    await cutAiAction({ appId: "mark8ly-development", reason: REASON, confirm: "" });
    expect(vi.mocked(checkOperatorCapabilityLive).mock.calls.map((c) => c[1])).toEqual(["billing", "kill-switch"]);
  });

  it("refuses without kill-switch and switches nothing", async () => {
    vi.mocked(checkOperatorCapabilityLive).mockImplementation(async (_s, cap) => {
      if (cap === "kill-switch") throw new CapabilityError("kill-switch");
    });
    expect(await cutAiAction({ appId: "mark8ly-development", reason: REASON, confirm: "" })).toEqual({
      ok: false,
      message: "You don't have permission to switch apps off.",
    });
    expect(await active()).toEqual([]);
    expect(putDenylist).not.toHaveBeenCalled();
  });

  it("refuses a reason under 10 characters", async () => {
    expect(await cutAiAction({ appId: "mark8ly-development", reason: "  too short ", confirm: "" })).toEqual({
      ok: false,
      message: "Give a reason of at least 10 characters.",
    });
  });

  it("makes a production app's id be typed", async () => {
    const result = await cutAiAction({ appId: "yes-hospital", reason: REASON, confirm: "yes-hospita" });
    expect(result).toEqual({ ok: false, message: "Type yes-hospital to confirm." });
    expect(await active()).toEqual([]);
  });

  it("refuses an app with no AI caller", async () => {
    expect(await cutAiAction({ appId: "tesserix-cms", reason: REASON, confirm: "tesserix-cms" })).toEqual({
      ok: false,
      message: "This app has no AI caller to cut.",
    });
  });

  it("refuses an unknown app", async () => {
    expect((await cutAiAction({ appId: "nope", reason: REASON, confirm: "nope" })).ok).toBe(false);
  });

  it("records the cut, rewrites the denylist and audits it", async () => {
    expect(await cutAiAction({ appId: "yes-hospital", reason: REASON, confirm: "yes-hospital" })).toEqual({ ok: true });
    expect(await active()).toEqual(["yes-hospital"]);
    expect(putDenylist).toHaveBeenCalledWith('["yes-hospital-api-production"]');
    expect(audited).toEqual([
      { actor: "sub-1", target: "billing/yes-hospital", action: "billing.switch.apply", summary: expect.objectContaining({ cut_ai: 1 }) },
    ]);
    const [row] = (await db.query<{ actor: string; reason: string }>(`SELECT actor, reason FROM billing_switches`)).rows;
    expect(row).toEqual({ actor: "sub-1", reason: REASON });
  });

  it("takes the denylist lock first, so it can't race the cap check", async () => {
    await cutAiAction({ appId: "mark8ly-development", reason: REASON, confirm: "" });
    expect(dbHolder.txSql[0]).toBe("SELECT pg_advisory_xact_lock(hashtext('billing_switches_denylist'))");
  });

  it("says the switch happened when only its audit record failed", async () => {
    dbHolder.auditFails = true;
    expect(await cutAiAction({ appId: "mark8ly-development", reason: REASON, confirm: "" })).toEqual({
      ok: false,
      message: "AI was cut, but its audit record didn't save. Tell an admin.",
    });
    expect(await active()).toEqual(["mark8ly-development"]);
  });

  it("refuses to cut an app that is already cut", async () => {
    await cutAiAction({ appId: "mark8ly-development", reason: REASON, confirm: "" });
    expect(await cutAiAction({ appId: "mark8ly-development", reason: REASON, confirm: "" })).toEqual({
      ok: false,
      message: "AI is already cut for this app.",
    });
  });

  it("rolls the cut back when the gateway's list can't be written", async () => {
    vi.mocked(putDenylist).mockRejectedValue(new Error("ThrottlingException"));
    expect(await cutAiAction({ appId: "mark8ly-development", reason: REASON, confirm: "" })).toEqual({
      ok: false,
      message: "The gateway's list wasn't updated, so nothing was switched. Try again.",
    });
    expect(await active()).toEqual([]);
  });
});

describe("restoreAiAction", () => {
  beforeEach(async () => {
    await cutAiAction({ appId: "mark8ly-development", reason: REASON, confirm: "" });
    await cutAiAction({ appId: "yes-hospital", reason: REASON, confirm: "yes-hospital" });
    vi.mocked(putDenylist).mockClear();
    audited.length = 0;
  });

  it("restores, rewrites the list without the app and audits it", async () => {
    expect(await restoreAiAction({ appId: "mark8ly-development", reason: REASON, confirm: "", allowOverCap: false })).toEqual({ ok: true });
    expect(await active()).toEqual(["yes-hospital"]);
    expect(putDenylist).toHaveBeenCalledWith('["yes-hospital-api-production"]');
    expect(audited.map((a) => [a.action, a.target])).toEqual([["billing.switch.restore", "billing/mark8ly-development"]]);
    const [row] = (
      await db.query<{ restored_by: string; restore_reason: string }>(
        `SELECT restored_by, restore_reason FROM billing_switches WHERE app_id = 'mark8ly-development'`,
      )
    ).rows;
    expect(row).toEqual({ restored_by: "sub-1", restore_reason: REASON });
  });

  it("takes the denylist lock first", async () => {
    dbHolder.txSql.length = 0;
    await restoreAiAction({ appId: "mark8ly-development", reason: REASON, confirm: "", allowOverCap: false });
    expect(dbHolder.txSql[0]).toBe("SELECT pg_advisory_xact_lock(hashtext('billing_switches_denylist'))");
  });

  it("refuses to restore an app that isn't cut", async () => {
    expect(await restoreAiAction({ appId: "tesserix-cms", reason: REASON, confirm: "tesserix-cms", allowOverCap: false })).toEqual({
      ok: false,
      message: "AI isn't cut for this app.",
    });
  });

  it("refuses to restore an app over its cap this month unless told to allow it", async () => {
    vi.mocked(fetchAiUsageBreakdown).mockResolvedValue(usage(10) as never);
    expect(await restoreAiAction({ appId: "yes-hospital", reason: REASON, confirm: "yes-hospital", allowOverCap: false })).toEqual({
      ok: false,
      message: "This app is over its AI cap this month. Tick allow over cap to restore it.",
    });
    expect(await active()).toEqual(["mark8ly-development", "yes-hospital"]);
    expect(vi.mocked(fetchAiUsageBreakdown).mock.calls[0]).toEqual(["service", { window: "mtd" }]);
  });

  it("with allow over cap, restores and marks the month", async () => {
    vi.mocked(fetchAiUsageBreakdown).mockResolvedValue(usage(10) as never);
    expect(await restoreAiAction({ appId: "yes-hospital", reason: REASON, confirm: "yes-hospital", allowOverCap: true })).toEqual({ ok: true });
    const [row] = (await db.query<{ over_cap_month: string }>(`SELECT over_cap_month FROM billing_switches WHERE app_id = 'yes-hospital'`)).rows;
    expect(row.over_cap_month).toBe(new Date().toISOString().slice(0, 7));
  });

  it("refuses to restore a capped app when this month's usage can't be read", async () => {
    vi.mocked(fetchAiUsageBreakdown).mockRejectedValue(new Error("platform-api down"));
    const result = await restoreAiAction({ appId: "yes-hospital", reason: REASON, confirm: "yes-hospital", allowOverCap: false });
    expect(result).toEqual({ ok: false, message: "Couldn't read this month's AI usage to check the cap. Try again, or tick allow over cap." });
  });

  it("rolls the restore back when the gateway's list can't be written", async () => {
    vi.mocked(putDenylist).mockRejectedValue(new Error("ThrottlingException"));
    expect((await restoreAiAction({ appId: "mark8ly-development", reason: REASON, confirm: "", allowOverCap: false })).ok).toBe(false);
    expect(await active()).toEqual(["mark8ly-development", "yes-hospital"]);
  });
});

describe("offlineAction", () => {
  const dev = { appId: "mark8ly-development", reason: REASON, confirm: "" };

  it("checks billing and kill-switch", async () => {
    await offlineAction(dev);
    expect(vi.mocked(checkOperatorCapabilityLive).mock.calls.map((c) => c[1])).toEqual(["billing", "kill-switch"]);
  });

  it("refuses an app that isn't wired", async () => {
    expect(await offlineAction({ appId: "tesserix-cms", reason: REASON, confirm: "tesserix-cms" })).toEqual({
      ok: false,
      message: "Offline isn't wired for this app.",
    });
    expect(driver.takeOffline).not.toHaveBeenCalled();
  });

  it("keeps the reason and production confirm rules", async () => {
    expect((await offlineAction({ ...dev, reason: "short" })).ok).toBe(false);
    expect(await offlineAction({ appId: "mark8ly-production", reason: REASON, confirm: "mark8ly" })).toEqual({
      ok: false,
      message: "Type mark8ly-production to confirm.",
    });
  });

  it("records the switch, drives the target and audits it", async () => {
    expect(await offlineAction(dev)).toEqual({ ok: true });
    expect(vi.mocked(offlineDriver)).toHaveBeenCalledWith("maintenance:mark8ly:development", "737498657979");
    expect(driver.takeOffline).toHaveBeenCalledTimes(1);
    expect(await activeOffline()).toEqual(["mark8ly-development"]);
    expect(audited).toEqual([
      { actor: "sub-1", target: "billing/mark8ly-development", action: "billing.switch.apply", summary: { offline: 1 } },
    ]);
  });

  it("refuses an app that is already offline", async () => {
    await offlineAction(dev);
    expect(await offlineAction(dev)).toEqual({ ok: false, message: "The app is already offline." });
    expect(driver.takeOffline).toHaveBeenCalledTimes(1);
  });

  it("shows a driver's refusal and records nothing", async () => {
    driver.takeOffline.mockRejectedValue(new OfflineRefused("mark8ly is already in maintenance. Use the Maintenance page."));
    expect(await offlineAction(dev)).toEqual({ ok: false, message: "mark8ly is already in maintenance. Use the Maintenance page." });
    expect(await activeOffline()).toEqual([]);
  });

  it("rolls back when the target can't be switched", async () => {
    driver.takeOffline.mockRejectedValue(new Error("AccessDenied"));
    expect(await offlineAction(dev)).toEqual({
      ok: false,
      message: "The app wasn't taken offline, so nothing was switched. Try again.",
    });
    expect(await activeOffline()).toEqual([]);
  });

  it("is independent of Cut AI on the same app", async () => {
    await db.exec(`UPDATE billing_apps SET gateway_actor = 'mark8ly-api-development' WHERE id = 'mark8ly-development'`);
    await cutAiAction(dev);
    await offlineAction(dev);
    await restoreOfflineAction(dev);
    expect(await active()).toEqual(["mark8ly-development"]);
    expect(await activeOffline()).toEqual([]);
  });
});

describe("restoreOfflineAction", () => {
  const dev = { appId: "mark8ly-development", reason: REASON, confirm: "" };
  beforeEach(async () => {
    await offlineAction(dev);
    audited.length = 0;
  });

  it("restores the target, clears the switch and audits it", async () => {
    expect(await restoreOfflineAction(dev)).toEqual({ ok: true });
    expect(driver.restore).toHaveBeenCalledTimes(1);
    expect(await activeOffline()).toEqual([]);
    expect(audited.map((a) => [a.action, a.summary])).toEqual([["billing.switch.restore", { offline: 1 }]]);
  });

  it("clears the switch but says when maintenance was changed since", async () => {
    driver.restore.mockResolvedValue("changed-since");
    expect(await restoreOfflineAction(dev)).toEqual({
      ok: true,
      notice: "Restored. mark8ly's maintenance was changed since, so it is still on. Turn it off on the Maintenance page.",
    });
    expect(await activeOffline()).toEqual([]);
  });

  it("keeps the switch, and says the app is still offline, when the target can't be restored", async () => {
    driver.restore.mockRejectedValue(new Error("AccessDenied"));
    expect(await restoreOfflineAction(dev)).toEqual({ ok: false, message: "The app is still offline; nothing was changed. Try again." });
    expect(await activeOffline()).toEqual(["mark8ly-development"]);
  });

  it("refuses an app that isn't offline", async () => {
    await restoreOfflineAction(dev);
    expect(await restoreOfflineAction(dev)).toEqual({ ok: false, message: "The app isn't offline." });
  });
});

describe("stopSpendAction", () => {
  const dev = { appId: "mark8ly-development", reason: REASON, confirm: "" };

  it("keeps the gates: billing and kill-switch, the reason, and the production confirm", async () => {
    await stopSpendAction(dev);
    expect(vi.mocked(checkOperatorCapabilityLive).mock.calls.map((c) => c[1])).toEqual(["billing", "kill-switch"]);
    expect(await stopSpendAction({ ...dev, reason: "short" })).toEqual({ ok: false, message: "Give a reason of at least 10 characters." });
    expect(await stopSpendAction({ appId: "yes-hospital", reason: REASON, confirm: "" })).toEqual({
      ok: false,
      message: "Type yes-hospital to confirm.",
    });
  });

  it("refuses an app without a stop target, or without Offline to go with it", async () => {
    expect(await stopSpendAction({ appId: "tesserix-cms", reason: REASON, confirm: "tesserix-cms" })).toEqual({
      ok: false,
      message: "Stop spend isn't wired for this app.",
    });
    const arn = (await db.query<{ offline_target: string }>(`SELECT offline_target FROM billing_apps WHERE id = 'yes-hospital'`)).rows[0]
      .offline_target;
    await db.query(`UPDATE billing_apps SET offline_target = NULL WHERE id = 'yes-hospital'`);
    try {
      expect(await stopSpendAction({ appId: "yes-hospital", reason: REASON, confirm: "yes-hospital" })).toEqual({
        ok: false,
        message: "Stop spend also shows the offline page, and Offline isn't wired for this app yet.",
      });
    } finally {
      await db.query(`UPDATE billing_apps SET offline_target = $1 WHERE id = 'yes-hospital'`, [arn]);
    }
    expect(spend.stop).not.toHaveBeenCalled();
  });

  it("takes the app offline, saves what it will change, stops it and records every step", async () => {
    expect(await stopSpendAction(dev)).toEqual({ ok: true });
    expect(driver.takeOffline).toHaveBeenCalledTimes(1);
    expect(vi.mocked(stopSpendDriver)).toHaveBeenCalledWith("dev-runtime:mark8ly", "737498657979");
    expect(spend.stop).toHaveBeenCalledWith({ functions: [{ name: "server", reserved: null }] });
    expect(await switches("mark8ly-development")).toEqual([
      { switch: "offline", state: "on", saved_state: null, steps: [] },
      {
        switch: "stop-spend",
        state: "on",
        saved_state: { functions: [{ name: "server", reserved: null }] },
        steps: [{ name: "server", ok: true }, { name: "images", ok: true }, { name: "revalidation", ok: true }],
      },
    ]);
    expect(audited.map((a) => [a.action, a.summary])).toEqual([["billing.switch.apply", { stop_spend: 1 }]]);
  });

  it("reuses an Offline that is already on", async () => {
    await offlineAction(dev);
    driver.takeOffline.mockClear();
    expect(await stopSpendAction(dev)).toEqual({ ok: true });
    expect(driver.takeOffline).not.toHaveBeenCalled();
  });

  it("records a partial stop, names the failed step and says Restore undoes the rest", async () => {
    spend.stop.mockResolvedValue([{ name: "server", ok: true }, { name: "images", ok: false, detail: "TooManyRequestsException" }, { name: "revalidation", ok: true }]);
    expect(await stopSpendAction(dev)).toEqual({
      ok: true,
      notice: "Stopped, but 1 of 3 steps failed: images (TooManyRequestsException). Restore undoes the rest.",
    });
    expect((await switches("mark8ly-development")).find((r) => r.switch === "stop-spend")?.state).toBe("partial");
    expect(audited[0].summary).toEqual({ stop_spend: 1, steps_failed: 1 });
  });

  it("says nothing was stopped when every step failed, and keeps the row so Restore can clear it", async () => {
    spend.stop.mockResolvedValue([{ name: "mark8ly development runtime", ok: false, detail: "DevRuntimeUnavailableError" }]);
    expect(await stopSpendAction(dev)).toEqual({
      ok: false,
      message: "Spend wasn't stopped: mark8ly development runtime (DevRuntimeUnavailableError). The app is offline; Restore everything brings it back.",
    });
    expect((await switches("mark8ly-development")).map((r) => [r.switch, r.state])).toEqual([["offline", "on"], ["stop-spend", "partial"]]);
  });

  it("changes nothing when the snapshot is refused", async () => {
    spend.snapshot.mockRejectedValue(new StopSpendRefused("No functions tagged sst:app=mark8ly were found."));
    expect(await stopSpendAction(dev)).toEqual({ ok: false, message: "No functions tagged sst:app=mark8ly were found." });
    expect(driver.takeOffline).not.toHaveBeenCalled();
    expect(await switches("mark8ly-development")).toEqual([]);
  });

  it("stops nothing when Offline can't be turned on", async () => {
    driver.takeOffline.mockRejectedValue(new Error("TimeoutError"));
    expect((await stopSpendAction(dev)).ok).toBe(false);
    expect(spend.stop).not.toHaveBeenCalled();
    expect(await switches("mark8ly-development")).toEqual([]);
  });

  it("refuses an app whose spend is already stopped", async () => {
    await stopSpendAction(dev);
    expect(await stopSpendAction(dev)).toEqual({ ok: false, message: "Spend is already stopped for this app." });
    expect(spend.stop).toHaveBeenCalledTimes(1);
  });

  it("takes the switches lock for each of its transactions", async () => {
    await stopSpendAction(dev);
    expect(dbHolder.txSql.filter((q) => q.includes("pg_advisory_xact_lock")).length).toBeGreaterThanOrEqual(3);
  });
});

describe("resumeSpendAction", () => {
  const dev = { appId: "mark8ly-development", reason: REASON, confirm: "" };

  it("puts back the saved state, clears the row and leaves the app offline", async () => {
    await stopSpendAction(dev);
    audited.length = 0;
    expect(await resumeSpendAction(dev)).toEqual({
      ok: true,
      notice: "Start requested; its progress is on mark8ly › Maintenance. The app is still offline. Bring it back online when ready.",
    });
    expect(spend.restore).toHaveBeenCalledWith({ functions: [{ name: "server", reserved: null }] });
    expect((await switches("mark8ly-development")).map((r) => r.switch)).toEqual(["offline"]);
    expect(audited.map((a) => [a.action, a.summary])).toEqual([["billing.switch.restore", { stop_spend: 1 }]]);
  });

  it("works from a row the stop never finished (applying, and old enough that the stop has died)", async () => {
    await db.query(
      `INSERT INTO billing_switches (app_id, switch, actor, reason, state, saved_state, applied_at)
       VALUES ('mark8ly-development', 'stop-spend', 'op', $1, 'applying', $2, now() - interval '5 minutes')`,
      [REASON, JSON.stringify({ functions: [{ name: "server", reserved: 3 }] })],
    );
    expect((await resumeSpendAction(dev)).ok).toBe(true);
    expect(spend.restore).toHaveBeenCalledWith({ functions: [{ name: "server", reserved: 3 }] });
  });

  it("keeps the row, marked partial with the failed step, when a restore step fails", async () => {
    await stopSpendAction(dev);
    spend.restore.mockResolvedValue([{ name: "server", ok: false, detail: "AccessDeniedException" }]);
    expect(await resumeSpendAction(dev)).toEqual({
      ok: false,
      message: "Spend is still stopped: server (AccessDeniedException) didn't restore. Try again.",
    });
    const row = (await switches("mark8ly-development")).find((r) => r.switch === "stop-spend");
    expect(row).toMatchObject({ state: "partial", steps: [{ name: "server", ok: false, detail: "AccessDeniedException" }] });
  });

  it("refuses an app whose spend isn't stopped", async () => {
    expect(await resumeSpendAction(dev)).toEqual({ ok: false, message: "Spend isn't stopped for this app." });
  });
});

describe("freezeAction", () => {
  const dev = { appId: "mark8ly-development", reason: REASON, confirm: "" };

  it("stops spend, takes the app offline and cuts AI", async () => {
    expect(await freezeAction(dev)).toEqual({ ok: true });
    expect((await switches("mark8ly-development")).map((r) => r.switch)).toEqual(["cut-ai", "offline", "stop-spend"]);
    expect(putDenylist).toHaveBeenCalledWith('["mark8ly-api-development"]');
    expect(audited.map((a) => [a.action, a.summary])).toEqual([["billing.switch.apply", { freeze: 1 }]]);
  });

  it("keeps the stop when Cut AI is refused, and says why AI wasn't cut", async () => {
    await db.query(`UPDATE billing_apps SET gateway_actor = NULL WHERE id = 'mark8ly-development'`);
    try {
      expect(await freezeAction(dev)).toEqual({
        ok: true,
        notice: "Spend stopped and the app is offline. AI wasn't cut: This app has no AI caller to cut.",
      });
      expect((await switches("mark8ly-development")).map((r) => r.switch)).toEqual(["offline", "stop-spend"]);
    } finally {
      await db.query(`UPDATE billing_apps SET gateway_actor = 'mark8ly-api-development' WHERE id = 'mark8ly-development'`);
    }
  });

  it("doesn't cut AI when spend wasn't stopped", async () => {
    spend.snapshot.mockRejectedValue(new StopSpendRefused("No functions tagged sst:app=mark8ly were found."));
    expect(await freezeAction(dev)).toEqual({ ok: false, message: "No functions tagged sst:app=mark8ly were found." });
    expect(putDenylist).not.toHaveBeenCalled();
  });
});

describe("restoreAllAction", () => {
  const dev = { appId: "mark8ly-development", reason: REASON, confirm: "" };

  it("restores Cut AI, then Stop spend, then Offline", async () => {
    await freezeAction(dev);
    audited.length = 0;
    const order: string[] = [];
    vi.mocked(putDenylist).mockImplementation(async () => void order.push("cut-ai"));
    spend.restore.mockImplementation(async () => (order.push("stop-spend"), [{ name: "server", ok: true }]));
    driver.restore.mockImplementation(async () => (order.push("offline"), "cleared"));
    expect(await restoreAllAction(dev)).toEqual({ ok: true });
    expect(order).toEqual(["cut-ai", "stop-spend", "offline"]);
    expect(await switches("mark8ly-development")).toEqual([]);
    expect(audited.map((a) => [a.action, a.summary])).toEqual([["billing.switch.restore", { restore_all: 1 }]]);
  });

  it("skips what isn't on", async () => {
    await offlineAction(dev);
    expect(await restoreAllAction(dev)).toEqual({ ok: true });
    expect(spend.restore).not.toHaveBeenCalled();
    expect(putDenylist).not.toHaveBeenCalled();
  });

  it("stops at the first failure, says which, and leaves the rest on", async () => {
    await freezeAction(dev);
    spend.restore.mockResolvedValue([{ name: "server", ok: false, detail: "AccessDeniedException" }]);
    expect(await restoreAllAction(dev)).toEqual({
      ok: false,
      message: "Stop spend wasn't restored: Spend is still stopped: server (AccessDeniedException) didn't restore. Try again. Already restored: Cut AI.",
    });
    expect((await switches("mark8ly-development")).map((r) => r.switch)).toEqual(["offline", "stop-spend"]);
    expect(driver.restore).not.toHaveBeenCalled();
  });

  it("refuses an app with nothing on", async () => {
    expect(await restoreAllAction(dev)).toEqual({ ok: false, message: "Nothing is switched on for this app." });
  });
});

describe("review fixes", () => {
  const dev = { appId: "mark8ly-development", reason: REASON, confirm: "" };

  it("says the app is offline when the stop-spend row can't be recorded, and audits it", async () => {
    dbHolder.failOn = /INSERT INTO billing_switches \(app_id, switch, actor, reason, state, saved_state\)/;
    expect(await stopSpendAction(dev)).toEqual({
      ok: false,
      message: "The app is offline, but spend wasn't stopped: the switch couldn't be recorded. Restore everything brings it back online.",
    });
    expect(spend.stop).not.toHaveBeenCalled();
    expect((await switches("mark8ly-development")).map((r) => r.switch)).toEqual(["offline"]);
    expect(audited.map((a) => a.summary)).toEqual([{ stop_spend: 1 }]);
  });

  it("says spend was stopped when only the outcome couldn't be recorded", async () => {
    dbHolder.failOn = /UPDATE billing_switches SET state = \$2/;
    expect(await stopSpendAction(dev)).toEqual({
      ok: false,
      message: "Spend was stopped, but its result wasn't recorded. The page shows Partially switched; Restore everything undoes it.",
    });
    expect((await switches("mark8ly-development")).find((r) => r.switch === "stop-spend")?.state).toBe("applying");
    expect(audited).toHaveLength(1);
  });

  it("won't resume a stop that is still being applied", async () => {
    await db.query(
      `INSERT INTO billing_switches (app_id, switch, actor, reason, state, saved_state) VALUES ('mark8ly-development', 'stop-spend', 'op', $1, 'applying', 'null')`,
      [REASON],
    );
    expect(await resumeSpendAction(dev)).toEqual({
      ok: false,
      message: "Stop spend is still being applied. Try again in a couple of minutes.",
    });
    expect(spend.restore).not.toHaveBeenCalled();
  });

  it("doesn't bring back a row someone restored while the stop ran", async () => {
    spend.stop.mockImplementation(async () => {
      await db.query(`UPDATE billing_switches SET restored_at = now() WHERE app_id = 'mark8ly-development' AND switch = 'stop-spend'`);
      return [{ name: "server", ok: true }];
    });
    await stopSpendAction(dev);
    const row = (
      await db.query<{ state: string }>(`SELECT state FROM billing_switches WHERE app_id = 'mark8ly-development' AND switch = 'stop-spend'`)
    ).rows[0];
    expect(row.state).toBe("applying");
  });

  it("says plainly when a Lambda app's spend is restored", async () => {
    const yes = { appId: "yes-hospital", reason: REASON, confirm: "yes-hospital" };
    await stopSpendAction(yes);
    expect(await resumeSpendAction(yes)).toEqual({
      ok: true,
      notice: "Spend restored. The app is still offline. Bring it back online when ready.",
    });
  });

  it("counts an app whose AI is already cut as frozen", async () => {
    await cutAiAction(dev);
    audited.length = 0;
    expect(await freezeAction(dev)).toEqual({ ok: true });
    expect(audited[0].summary).toEqual({ freeze: 1 });
  });

  it("keeps a partial stop's notice when AI also wasn't cut, and audits that", async () => {
    await db.query(`UPDATE billing_apps SET gateway_actor = NULL WHERE id = 'mark8ly-development'`);
    spend.stop.mockResolvedValue([{ name: "server", ok: true }, { name: "images", ok: false, detail: "TooManyRequestsException" }]);
    try {
      expect(await freezeAction(dev)).toEqual({
        ok: true,
        notice:
          "Stopped, but 1 of 2 steps failed: images (TooManyRequestsException). Restore undoes the rest. AI wasn't cut: This app has no AI caller to cut.",
      });
      expect(audited[0].summary).toEqual({ freeze: 1, steps_failed: 1, ai_not_cut: 1 });
    } finally {
      await db.query(`UPDATE billing_apps SET gateway_actor = 'mark8ly-api-development' WHERE id = 'mark8ly-development'`);
    }
  });

  it("won't bring an app back online while its spend is stopped", async () => {
    await stopSpendAction(dev);
    expect(await restoreOfflineAction(dev)).toEqual({
      ok: false,
      message: "Spend is still stopped, so the app can't serve. Resume spend first, or use Restore everything.",
    });
    expect(driver.restore).not.toHaveBeenCalled();
  });
});
