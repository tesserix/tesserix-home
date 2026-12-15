import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { CostSnapshot } from "./assemble";

const MIGRATION = path.resolve(__dirname, "../../../../platform-api/migrations/0063_cloud_cost_snapshots.sql");
const dbHolder = vi.hoisted(() => ({ db: undefined as PGlite | undefined }));
vi.mock("../db/tesserix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/tesserix")>()),
  tesserixQuery: async (sql: string, params: readonly unknown[] = []) =>
    (await dbHolder.db!.query(sql, params as unknown[])).rows,
  isDatabaseConfigured: () => true,
}));

const { latestSnapshot, saveSnapshot } = await import("./snapshot");

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  dbHolder.db = db;
  await db.exec(readFileSync(MIGRATION, "utf-8"));
});
afterAll(async () => db.close());
beforeEach(async () => db.exec("DELETE FROM cloud_cost_snapshots"));

const body = (tag: string) => ({ generatedAt: tag, rows: [] }) as unknown as CostSnapshot;

describe("cloud cost snapshots in Postgres", () => {
  it("reads back the latest one", async () => {
    await saveSnapshot(body("first"), new Date("2026-12-15T00:00:00Z"));
    await saveSnapshot(body("second"), new Date("2026-12-15T07:00:00Z"));
    const latest = await latestSnapshot();
    expect(latest?.body).toEqual(body("second"));
    expect(latest?.fetchedAt.toISOString()).toBe("2026-12-15T07:00:00.000Z");
  });

  it("round-trips mark8ly's costs by service", async () => {
    const withServices = {
      ...body("services"),
      mark8lyByService: { accountId: "838547582458", months: { "2026-12": { "AWS Lambda": 0.25 } } },
    } as CostSnapshot;
    await saveSnapshot(withServices, new Date("2026-12-15T08:00:00Z"));
    expect((await latestSnapshot())?.body.mark8lyByService).toEqual(withServices.mark8lyByService);
  });

  it("has nothing before the first read", async () => {
    await expect(latestSnapshot()).resolves.toBeNull();
  });

  it("deletes rows older than 30 days as it writes", async () => {
    await saveSnapshot(body("ancient"), new Date("2026-11-01T00:00:00Z"));
    await saveSnapshot(body("recent"), new Date("2026-12-10T00:00:00Z"));
    await saveSnapshot(body("now"), new Date("2026-12-15T00:00:00Z"));
    const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM cloud_cost_snapshots");
    expect(rows[0].n).toBe(2);
  });
});
