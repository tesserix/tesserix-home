import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const MIGRATION = path.resolve(__dirname, "../../../../platform-api/migrations/0061_crm_api_keys.sql");

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(readFileSync(MIGRATION, "utf-8"));
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec(`DELETE FROM crm_api_keys`);
});

const insert = (cols: Record<string, string | null>) => {
  const names = Object.keys(cols);
  return db.query(
    `INSERT INTO crm_api_keys (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")})`,
    Object.values(cols),
  );
};
const base = { label: "k", key_prefix: "txk_abcdefgh", created_by: "ops@tesserix.app" };

describe("the keys table", () => {
  it("refuses a personal key with no owner, and an agent key with one", async () => {
    await expect(insert({ ...base, kind: "personal", key_hash: "h1" })).rejects.toThrow();
    await expect(insert({ ...base, kind: "agent", agent: "muse", owner_sub: "s", key_hash: "h2" })).rejects.toThrow();
  });

  it("refuses an agent it does not know", async () => {
    await expect(insert({ ...base, kind: "agent", agent: "someone", key_hash: "h3" })).rejects.toThrow();
  });

  it("refuses two keys with the same hash", async () => {
    await insert({ ...base, kind: "agent", agent: "muse", key_hash: "same" });
    await expect(insert({ ...base, kind: "agent", agent: "claude-audit", key_hash: "same" })).rejects.toThrow();
  });
});
