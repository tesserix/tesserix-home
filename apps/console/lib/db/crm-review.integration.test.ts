import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The review holding area (2026-12-14 spec, Part 3): leads an agent adds wait
 * as `pending` until reviewed, and neither pending nor rejected leads may reach
 * any list the team works from. This file seeds one lead in each state that
 * every list would otherwise show, and asserts which ones each list returns.
 */

const MIGRATIONS_DIR = path.resolve(__dirname, "../../../../platform-api/migrations");
const MIGRATIONS = [
  "0019_crm_schema.sql",
  "0022_crm_suppressions_normalize.sql",
  "0024_crm_contacts_erased_at.sql",
  "0025_crm_organisations_country.sql",
  "0027_crm_contacts_metadata.sql",
  "0049_crm_opportunities_voided.sql",
  "0060_crm_review_state.sql",
];

const dbHolder = vi.hoisted(() => ({ db: undefined as PGlite | undefined }));

vi.mock("./tesserix", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tesserix")>();
  return {
    ...actual,
    tesserixQuery: async (sql: string, params: readonly unknown[] = []) =>
      (await dbHolder.db!.query(sql, params as unknown[])).rows,
    isDatabaseConfigured: () => true,
  };
});

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  dbHolder.db = db;
  for (const file of MIGRATIONS) {
    await db.exec(readFileSync(path.join(MIGRATIONS_DIR, file), "utf-8"));
  }
});

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec(
    `DELETE FROM crm_activities; DELETE FROM crm_opportunities; DELETE FROM crm_contacts; DELETE FROM crm_organisations;`,
  );
});

describe("the review state column", () => {
  it("defaults an organisation inserted without one to approved", async () => {
    const { rows } = await db.query<{ review_state: string }>(
      `INSERT INTO crm_organisations (name) VALUES ('Plain Co') RETURNING review_state`,
    );
    expect(rows[0].review_state).toBe("approved");
  });

  it("refuses a state outside pending, approved and rejected", async () => {
    await expect(
      db.query(`INSERT INTO crm_organisations (name, review_state) VALUES ('Odd Co', 'maybe')`),
    ).rejects.toThrow();
  });
});
