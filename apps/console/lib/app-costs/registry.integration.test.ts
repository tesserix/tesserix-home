import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const MIGRATION = path.resolve(__dirname, "../../../../platform-api/migrations/0072_billing_apps.sql");
const dbHolder = vi.hoisted(() => ({ db: undefined as PGlite | undefined }));
vi.mock("../db/tesserix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/tesserix")>()),
  tesserixQuery: async (sql: string, params: readonly unknown[] = []) =>
    (await dbHolder.db!.query(sql, params as unknown[])).rows,
  isDatabaseConfigured: () => true,
}));

const { listBillingApps } = await import("./registry");

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  dbHolder.db = db;
  // Twice: the migrator halts on the first file that fails, so a re-run must be a no-op.
  await db.exec(readFileSync(MIGRATION, "utf-8"));
  await db.exec(readFileSync(MIGRATION, "utf-8"));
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
