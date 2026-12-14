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

const { dueOpportunities, driftingOpportunities, closedOpportunities } = await import("./crm-queue-repo");
const { funnelSummary } = await import("./crm-funnel-repo");
const { wonWithoutConversion } = await import("./crm-handoff-repo");
const { listOrganisations } = await import("./crm-browse-repo");
const { DRIFT_DAYS } = await import("../crm");

/**
 * One organisation in the given review state, shaped so that every team list
 * would show it: an overdue next action (due), a stale contacted deal with no
 * next action (drifting), a won deal with no conversion (closed, handoff,
 * funnel), a primary contact with followers and a country every filter matches.
 */
async function seedLead(name: string, reviewState: string): Promise<string> {
  const org = await db.query<{ id: string }>(
    `INSERT INTO crm_organisations (name, location, review_state) VALUES ($1, 'Sydney, Australia', $2) RETURNING id`,
    [name, reviewState],
  );
  const id = org.rows[0].id;
  await db.query(`UPDATE crm_organisations SET country = 'AU' WHERE id = $1`, [id]);
  await db.query(
    `INSERT INTO crm_contacts (organisation_id, name, email, instagram_handle, followers_count, is_primary)
     VALUES ($1, $2, $3, $4, 5000, true)`,
    [id, `${name} owner`, `${name.toLowerCase().replace(/\W/g, "")}@example.com`, name.toLowerCase().replace(/\W/g, "_")],
  );
  await db.query(
    `INSERT INTO crm_opportunities (organisation_id, stage, product, next_action_at, created_at)
     VALUES ($1, 'contacted', 'mark8ly', now() - interval '1 day', now() - interval '60 days')`,
    [id],
  );
  await db.query(
    `INSERT INTO crm_opportunities (organisation_id, stage, product, last_contacted_at, created_at)
     VALUES ($1, 'contacted', 'mark8ly', now() - ($2 || ' days')::interval, now() - interval '60 days')`,
    [id, String(DRIFT_DAYS + 5)],
  );
  await db.query(
    `INSERT INTO crm_opportunities (organisation_id, stage, product, closed_at, created_at)
     VALUES ($1, 'won', 'mark8ly', now() - interval '2 days', now() - interval '60 days')`,
    [id],
  );
  return id;
}

describe("only approved leads reach the team's lists", () => {
  let ok: string;
  let held: string;
  let binned: string;
  const names = (rows: readonly { organisationId: string }[]) => new Set(rows.map((r) => r.organisationId));
  const expectOnlyApproved = (ids: Set<string>) => {
    expect(ids.has(ok)).toBe(true);
    expect(ids.has(held)).toBe(false);
    expect(ids.has(binned)).toBe(false);
  };

  beforeEach(async () => {
    ok = await seedLead("Approved Co", "approved");
    held = await seedLead("Pending Co", "pending");
    binned = await seedLead("Rejected Co", "rejected");
  });

  it("the due, drifting and closed queues", async () => {
    expectOnlyApproved(names((await dueOpportunities({}, 50)).rows));
    expectOnlyApproved(names((await driftingOpportunities({}, DRIFT_DAYS, 50)).rows));
    expectOnlyApproved(names((await closedOpportunities({}, 50)).rows));
  });

  it("the queues with every filter set to a value all three leads match", async () => {
    const filter = { product: "mark8ly", country: "AU", followers: "k1to10k" as const };
    expectOnlyApproved(names((await dueOpportunities(filter, 50)).rows));
    expectOnlyApproved(names((await driftingOpportunities(filter, DRIFT_DAYS, 50)).rows));
  });

  it("the funnel counts and the stalled list", async () => {
    const summary = await funnelSummary();
    expect(summary.counts.find((c) => c.stage === "won")?.count).toBe(1);
    expect(summary.counts.find((c) => c.stage === "contacted")?.count).toBe(2);
    expectOnlyApproved(names(summary.stalled));
  });

  it("the handoff queue", async () => {
    expectOnlyApproved(names((await wonWithoutConversion(50)).rows));
  });

  it("the organisations list, its count, and its filters", async () => {
    const page = await listOrganisations({}, 50);
    expectOnlyApproved(new Set(page.rows.map((r) => r.id)));
    expect(page.total).toBe(1);
    const filtered = await listOrganisations(
      { search: "co", product: "mark8ly", country: "AU", followers: "k1to10k", hasEmail: true },
      50,
    );
    expectOnlyApproved(new Set(filtered.rows.map((r) => r.id)));
  });
});
