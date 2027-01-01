import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const MIGRATIONS = ["0072_billing_apps.sql", "0073_billing_switches.sql", "0074_billing_offline.sql", "0075_billing_stop_spend.sql", "0076_yes_hospital_offline.sql"].map((f) =>
  path.resolve(__dirname, "../../../../platform-api/migrations", f),
);
const dbHolder = vi.hoisted(() => ({ db: undefined as PGlite | undefined }));
vi.mock("../db/tesserix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/tesserix")>()),
  tesserixQuery: async (sql: string, params: readonly unknown[] = []) =>
    (await dbHolder.db!.query(sql, params as unknown[])).rows,
  isDatabaseConfigured: () => true,
}));

const { listActiveSwitches, listBillingApps } = await import("./registry");

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  dbHolder.db = db;
  // Twice: the migrator halts on the first file that fails, so a re-run must be a no-op.
  for (const file of [...MIGRATIONS, ...MIGRATIONS]) await db.exec(readFileSync(file, "utf-8"));
});
afterAll(async () => db.close());

describe("billing_apps registry", () => {
  it("lists client apps first, YES Hospital with its account and cost tag", async () => {
    const apps = await listBillingApps();
    expect(apps[0]).toEqual({
      id: "yes-hospital",
      name: "YES Hospital",
      kind: "client",
      clientName: "YES Hospital & Research Centre",
      accountId: "326820228159",
      costKey: "yes-hospital",
      aiProduct: null,
      production: true,
      aiCapUsd: null,
      hostingFeeUsd: null,
      gatewayActor: null,
      offlineTarget: "arn:aws:cloudfront::326820228159:key-value-store/23f9aeef-dabf-4539-91f9-eb3d9344cfc4",
      stopTarget: "lambda:yes-hospital:production",
    });
  });

  it("follows with the Tesserix apps, ordered by id", async () => {
    const apps = await listBillingApps();
    expect(apps.slice(1).map((a) => [a.id, a.kind])).toEqual([
      ["mark8ly-development", "tesserix"],
      ["mark8ly-production", "tesserix"],
      ["tesserix-cms", "tesserix"],
      ["tesserix-platform", "tesserix"],
    ]);
    expect(apps.find((a) => a.id === "mark8ly-development")?.production).toBe(false);
    expect(apps.find((a) => a.id === "mark8ly-production")?.aiProduct).toBe("mark8ly");
  });
});

describe("offline targets", () => {
  it("point YES Hospital at its site's KeyValueStore and mark8ly at its maintenance per environment", async () => {
    const apps = await listBillingApps();
    expect(Object.fromEntries(apps.map((a) => [a.id, a.offlineTarget]))).toEqual({
      "yes-hospital": "arn:aws:cloudfront::326820228159:key-value-store/23f9aeef-dabf-4539-91f9-eb3d9344cfc4",
      "mark8ly-development": "maintenance:mark8ly:development",
      "mark8ly-production": "maintenance:mark8ly:production",
      "tesserix-cms": null,
      "tesserix-platform": null,
    });
  });

  it("accept a KeyValueStore ARN and refuse anything else", async () => {
    const set = (target: string) => db.query(`UPDATE billing_apps SET offline_target = $1 WHERE id = 'tesserix-cms'`, [target]);
    await expect(set("arn:aws:cloudfront::326820228159:key-value-store/23f9aeef-dabf-4539-91f9-eb3d9344cfc4")).resolves.toBeDefined();
    await expect(set("maintenance:mark8ly:staging")).rejects.toThrow(/check/i);
    await expect(set("https://example.test")).rejects.toThrow(/check/i);
    await db.query(`UPDATE billing_apps SET offline_target = NULL WHERE id = 'tesserix-cms'`);
  });
});

describe("stop targets", () => {
  it("point YES Hospital at its tagged Lambdas and mark8ly development at its dev runtime, nothing else", async () => {
    const apps = await listBillingApps();
    expect(Object.fromEntries(apps.map((a) => [a.id, a.stopTarget]))).toEqual({
      "yes-hospital": "lambda:yes-hospital:production",
      "mark8ly-development": "dev-runtime:mark8ly",
      "mark8ly-production": null,
      "tesserix-cms": null,
      "tesserix-platform": null,
    });
  });

  it("refuse anything but lambda:<app>:<stage> or dev-runtime:<product>", async () => {
    const set = (target: string) => db.query(`UPDATE billing_apps SET stop_target = $1 WHERE id = 'tesserix-cms'`, [target]);
    await expect(set("ecs:tesserix")).rejects.toThrow(/check/i);
    await expect(set("lambda:Yes Hospital:prod")).rejects.toThrow(/check/i);
    await expect(set("dev-runtime:mark8ly")).resolves.toBeDefined();
    await db.query(`UPDATE billing_apps SET stop_target = NULL WHERE id = 'tesserix-cms'`);
  });
});

describe("billing_switches", () => {
  const cut = (appId: string) =>
    db.query(
      `INSERT INTO billing_switches (app_id, switch, actor, reason) VALUES ($1, 'cut-ai', 'op-1', 'over budget this month')`,
      [appId],
    );

  it("allows one active switch of a kind per app", async () => {
    await cut("mark8ly-production");
    await expect(cut("mark8ly-production")).rejects.toThrow(/billing_switches_one_active/);
    await db.query(`UPDATE billing_switches SET restored_at = now() WHERE app_id = 'mark8ly-production'`);
    await expect(cut("mark8ly-production")).resolves.toBeDefined();
  });

  it("refuses a short reason", async () => {
    await expect(
      db.query(`INSERT INTO billing_switches (app_id, switch, actor, reason) VALUES ('tesserix-cms', 'cut-ai', 'op', 'short')`),
    ).rejects.toThrow(/check/i);
  });

  it("lists only active switches, offline included", async () => {
    await db.query(
      `INSERT INTO billing_switches (app_id, switch, actor, reason) VALUES ('mark8ly-production', 'offline', 'op-2', 'incident on the storefront')`,
    );
    const active = await listActiveSwitches();
    expect(active.map((a) => [a.appId, a.switch, a.actor, a.reason])).toEqual([
      ["mark8ly-production", "cut-ai", "op-1", "over budget this month"],
      ["mark8ly-production", "offline", "op-2", "incident on the storefront"],
    ]);
    expect(typeof active[0].appliedAt).toBe("string");
    expect(active.map((a) => [a.state, a.steps])).toEqual([["on", []], ["on", []]]);
  });

  it("keep a stop-spend row's state and steps", async () => {
    await db.query(
      `INSERT INTO billing_switches (app_id, switch, actor, reason, state, saved_state, steps)
       VALUES ('yes-hospital', 'stop-spend', 'op-3', 'over budget this month', 'partial', $1, $2)`,
      [JSON.stringify([{ name: "server", reserved: null }]), JSON.stringify([{ name: "server", ok: false, detail: "TooManyRequestsException" }])],
    );
    const row = (await listActiveSwitches()).find((a) => a.switch === "stop-spend");
    expect(row).toMatchObject({ appId: "yes-hospital", state: "partial", steps: [{ name: "server", ok: false, detail: "TooManyRequestsException" }] });
    await expect(
      db.query(`UPDATE billing_switches SET state = 'gone' WHERE app_id = 'yes-hospital'`),
    ).rejects.toThrow(/check/i);
  });
});
