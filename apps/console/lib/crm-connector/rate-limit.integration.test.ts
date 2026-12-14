import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const dbHolder = vi.hoisted(() => ({ db: undefined as PGlite | undefined }));
vi.mock("../db/tesserix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/tesserix")>()),
  tesserixQuery: async (sql: string, params: readonly unknown[] = []) =>
    (await dbHolder.db!.query(sql, params as unknown[])).rows,
  isDatabaseConfigured: () => true,
}));

const { consumeWrite, WRITES_PER_MINUTE } = await import("./rate-limit");

let db: PGlite;
const KEY = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

beforeAll(async () => {
  db = new PGlite();
  dbHolder.db = db;
  await db.exec(`CREATE TABLE crm_organisations (id uuid PRIMARY KEY)`);
  await db.exec(
    readFileSync(path.resolve(__dirname, "../../../../platform-api/migrations/0062_crm_connector.sql"), "utf-8"),
  );
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.exec(`DELETE FROM crm_key_usage`);
});

describe("the connector's write limit", () => {
  it("allows 60 writes a minute per key and refuses the 61st with a retry time", async () => {
    const at = new Date("2026-12-14T10:00:30Z");
    expect(WRITES_PER_MINUTE).toBe(60);
    for (let i = 0; i < 60; i++) expect(await consumeWrite(KEY, at)).toEqual({ ok: true });
    const refused = await consumeWrite(KEY, at);
    expect(refused).toEqual({ ok: false, retryAfterSeconds: 30 });
  });

  it("counts each key on its own, and starts again next minute", async () => {
    const at = new Date("2026-12-14T10:00:59Z");
    for (let i = 0; i < 60; i++) await consumeWrite(KEY, at);
    expect(await consumeWrite(OTHER, at)).toEqual({ ok: true });
    expect(await consumeWrite(KEY, new Date("2026-12-14T10:01:00Z"))).toEqual({ ok: true });
  });

  it("drops counters older than a day as it writes", async () => {
    await consumeWrite(KEY, new Date("2026-12-12T10:00:00Z"));
    await consumeWrite(KEY, new Date("2026-12-14T10:00:00Z"));
    const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM crm_key_usage`);
    expect(rows[0].n).toBe(1);
  });
});
