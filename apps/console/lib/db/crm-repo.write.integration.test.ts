import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Integration coverage for the write path against a real Postgres (pglite):
 * the grandfathered-row constraint from migration 0021, and that
 * `advanceStage` really writes the opportunity and its `stage_change`
 * activity atomically.
 *
 * Mocked unit tests (crm-repo.test.ts) assert SQL *shape*; they cannot
 * prove that `crm_opp_product_required_when_qualified NOT VALID` actually
 * behaves the way migration 0021's header says it does — that a bare
 * UPDATE on a grandfathered row is rejected by Postgres itself. Only a
 * real database proves that, which is the whole point of this file.
 *
 * `tesserixTx` (in `./tesserix.ts`) is untestable directly: it calls
 * `pool.connect()` against a real network Postgres this suite doesn't have.
 * `runTesserixTx` is its transactional core, pulled out specifically so it
 * can run here — unmodified — against pglite, which satisfies the same
 * `TxClient` shape a `pg.PoolClient` does. Mocking `tesserixTx` is on
 * purpose (there is no pool to connect to); what makes this a real test of
 * the "one transaction" guarantee is that `tesserixTx` below delegates to
 * `runTesserixTx`, the actual shared BEGIN/COMMIT/ROLLBACK logic — not a
 * hand-rolled reimplementation of it that could silently diverge from what
 * ships.
 */

const dbHolder = vi.hoisted(() => ({ db: undefined as unknown }));

vi.mock("./tesserix", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tesserix")>();
  return {
    ...actual,
    tesserixQuery: async (sql: string, params: readonly unknown[] = []) => {
      const db = dbHolder.db as {
        query: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;
      };
      const result = await db.query(sql, params as unknown[]);
      return result.rows;
    },
    // pglite is a single embedded session with no separate pool to acquire
    // a client from — so it IS a client, structurally: `runTesserixTx`
    // only ever calls `.query(sql, params)` on whatever it's given.
    tesserixTx: async (fn: Parameters<typeof actual.runTesserixTx>[1]) =>
      actual.runTesserixTx(dbHolder.db as Parameters<typeof actual.runTesserixTx>[0], fn),
    isDatabaseConfigured: () => true,
  };
});

const {
  advanceStage,
  setNextAction,
  logActivity,
  MissingProductError,
  commitImport,
  linkConversion,
  AlreadyLinkedError,
  wonWithoutConversion,
  VoidedOpportunityError,
} = await import("./crm-repo");

let db: PGlite;
let orgId: string;
let grandfatheredOppId: string;
let normalOppId: string;
let failureInjectedOppId: string;
let freshConversionOrgId: string;
let alreadyLinkedOrgId: string;
let migratedWonOrgId: string;
let migratedWonOppId: string;
let voidedWonOrgId: string;
let voidedWonOppId: string;
let voidedMigratedOrgId: string;
let voidedMigratedOppId: string;
let liveWonOrgId: string;
let liveWonOppId: string;

beforeAll(async () => {
  db = new PGlite();
  dbHolder.db = db;

  const migrationPath = path.resolve(
    __dirname,
    "../../../../platform-api/migrations/0019_crm_schema.sql",
  );
  await db.exec(readFileSync(migrationPath, "utf-8"));

  // 0025 adds `crm_organisations.country`, which `commitImport` now writes
  // on every row — without it here, this fixture's inserts would fail on an
  // unknown column.
  const countryMigrationPath = path.resolve(
    __dirname,
    "../../../../platform-api/migrations/0025_crm_organisations_country.sql",
  );
  await db.exec(readFileSync(countryMigrationPath, "utf-8"));

  // 0027 adds `crm_contacts.metadata`, the raw-scrape bag `commitImport`
  // now writes on every created row.
  const metadataMigrationPath = path.resolve(
    __dirname,
    "../../../../platform-api/migrations/0027_crm_contacts_metadata.sql",
  );
  await db.exec(readFileSync(metadataMigrationPath, "utf-8"));

  // 0041 adds `crm_erased_identifiers`, the register `commitImport` now
  // checks every row against (#226). Without it here, the very first row of
  // every import in this file fails on a missing relation.
  const erasedIdentifiersMigrationPath = path.resolve(
    __dirname,
    "../../../../platform-api/migrations/0041_crm_erased_identifiers.sql",
  );
  await db.exec(readFileSync(erasedIdentifiersMigrationPath, "utf-8"));

  // 0049 adds `crm_opportunities.voided_at`, which `linkConversion`,
  // `setNextAction` and `advanceStageOnQuery` all now read (#251).
  const voidedMigrationPath = path.resolve(
    __dirname,
    "../../../../platform-api/migrations/0049_crm_opportunities_voided.sql",
  );
  await db.exec(readFileSync(voidedMigrationPath, "utf-8"));
  // `review_state`, which every team list reads (0060).
  await db.exec(
    readFileSync(
      path.resolve(__dirname, "../../../../platform-api/migrations/0060_crm_review_state.sql"),
      "utf-8",
    ),
  );
  await db.exec(
    readFileSync(
      path.resolve(__dirname, "../../../../platform-api/migrations/0062_crm_connector.sql"),
      "utf-8",
    ),
  );

  // Migration 0020 (not replayed here — its only job is backfilling
  // `leads`) drops the CHECK so grandfathered rows can be inserted; 0021
  // re-adds the identical CHECK as NOT VALID. Reproduced directly rather
  // than replaying 0021's file, which guards on a `leads` table this
  // fixture doesn't seed.
  await db.exec(
    `ALTER TABLE crm_opportunities DROP CONSTRAINT crm_opp_product_required_when_qualified`,
  );

  const orgResult = await db.query<{ id: string }>(
    `INSERT INTO crm_organisations (name) VALUES ($1) RETURNING id`,
    ["Bondi Baker"],
  );
  orgId = orgResult.rows[0].id;

  // A grandfathered row: qualified, product NULL — only insertable while
  // the CHECK is absent, exactly like the real backfill.
  const grandfathered = await db.query<{ id: string }>(
    `INSERT INTO crm_opportunities (organisation_id, stage, product)
     VALUES ($1, 'qualified', NULL) RETURNING id`,
    [orgId],
  );
  grandfatheredOppId = grandfathered.rows[0].id;

  const normal = await db.query<{ id: string }>(
    `INSERT INTO crm_opportunities (organisation_id, stage)
     VALUES ($1, 'new') RETURNING id`,
    [orgId],
  );
  normalOppId = normal.rows[0].id;

  const failureInjected = await db.query<{ id: string }>(
    `INSERT INTO crm_opportunities (organisation_id, stage)
     VALUES ($1, 'new') RETURNING id`,
    [orgId],
  );
  failureInjectedOppId = failureInjected.rows[0].id;

  // Ruling 33: a second, dedicated organisation with NO conversion recorded
  // yet, for `linkConversion`'s happy path.
  const freshConversionOrg = await db.query<{ id: string }>(
    `INSERT INTO crm_organisations (name) VALUES ($1) RETURNING id`,
    ["Fresh Conversion Co"],
  );
  freshConversionOrgId = freshConversionOrg.rows[0].id;

  // A third organisation, seeded with `converted_*` already set — the
  // Ruling 30 scenario: a second won opportunity for the same organisation,
  // on a different product, whose handoff-queue row is confirmed after the
  // first already linked this organisation to something else.
  const alreadyLinkedOrg = await db.query<{ id: string }>(
    `INSERT INTO crm_organisations
       (name, converted_product, converted_ref, converted_label, converted_at, converted_link_method)
     VALUES ($1, 'mark8ly', 'tenant_first', 'First Product Conversion', now(), 'matched')
     RETURNING id`,
    ["Already Linked Co"],
  );
  alreadyLinkedOrgId = alreadyLinkedOrg.rows[0].id;

  // #214: the migrated backlog's shape, exactly as
  // `migrate-leads-to-crm.mjs` leaves it — a WON opportunity with NO
  // product, on an organisation with no conversion recorded. Only
  // insertable here, while the CHECK is still dropped, which is precisely
  // why the real rows are grandfathered.
  const migratedWonOrg = await db.query<{ id: string }>(
    `INSERT INTO crm_organisations (name) VALUES ($1) RETURNING id`,
    ["Migrated Won Co"],
  );
  migratedWonOrgId = migratedWonOrg.rows[0].id;

  const migratedWon = await db.query<{ id: string }>(
    `INSERT INTO crm_opportunities (organisation_id, stage, product, closed_at)
     VALUES ($1, 'won', NULL, now() - interval '400 days') RETURNING id`,
    [migratedWonOrgId],
  );
  migratedWonOppId = migratedWon.rows[0].id;

  // #251, the two fixtures `linkConversion` and the handoff queue are tested
  // against below. Seeded HERE, while the CHECK is still dropped, because
  // both are `won`: a `won` row with a null product cannot be inserted under
  // the CHECK at all, and voiding one afterwards would be an UPDATE the CHECK
  // re-evaluates and rejects. That is the same history the real grandfathered
  // rows have, and the reason `voidOpportunity` refuses them.
  const voidedWonOrg = await db.query<{ id: string }>(
    `INSERT INTO crm_organisations (name) VALUES ($1) RETURNING id`,
    ["Voided Won Co"],
  );
  voidedWonOrgId = voidedWonOrg.rows[0].id;
  const voidedWon = await db.query<{ id: string }>(
    `INSERT INTO crm_opportunities
       (organisation_id, stage, product, closed_at, voided_at, voided_reason)
     VALUES ($1, 'won', 'mark8ly', now() - interval '30 days', now(), 'Duplicate win')
     RETURNING id`,
    [voidedWonOrgId],
  );
  voidedWonOppId = voidedWon.rows[0].id;

  // The control for the handoff queue: the same shape, not voided.
  const liveWonOrg = await db.query<{ id: string }>(
    `INSERT INTO crm_organisations (name) VALUES ($1) RETURNING id`,
    ["Live Won Co"],
  );
  liveWonOrgId = liveWonOrg.rows[0].id;
  const liveWon = await db.query<{ id: string }>(
    `INSERT INTO crm_opportunities
       (organisation_id, stage, product, closed_at)
     VALUES ($1, 'won', 'mark8ly', now() - interval '30 days')
     RETURNING id`,
    [liveWonOrgId],
  );
  liveWonOppId = liveWon.rows[0].id;

  // A voided row in the MIGRATED shape — won, no product — which is what the
  // product-backfill UPDATE inside `linkConversion` goes looking for.
  const voidedMigratedOrg = await db.query<{ id: string }>(
    `INSERT INTO crm_organisations (name) VALUES ($1) RETURNING id`,
    ["Voided Migrated Co"],
  );
  voidedMigratedOrgId = voidedMigratedOrg.rows[0].id;
  const voidedMigrated = await db.query<{ id: string }>(
    `INSERT INTO crm_opportunities
       (organisation_id, stage, product, closed_at, voided_at, voided_reason)
     VALUES ($1, 'won', NULL, now() - interval '500 days', now(), 'Never happened')
     RETURNING id`,
    [voidedMigratedOrgId],
  );
  voidedMigratedOppId = voidedMigrated.rows[0].id;

  // Re-add the CHECK as NOT VALID — 0021's actual shape. This does not
  // scan/reject the grandfathered row already inserted above, but DOES
  // enforce the CHECK on every statement from here on.
  await db.exec(
    `ALTER TABLE crm_opportunities
       ADD CONSTRAINT crm_opp_product_required_when_qualified CHECK (
         stage IN ('new', 'contacted') OR product IS NOT NULL
       ) NOT VALID`,
  );

  // A failure-injection trigger: any INSERT into crm_activities naming
  // `failureInjectedOppId` as its opportunity fails, deliberately, so the
  // atomicity test below can prove the UPDATE that precedes it does not
  // survive. This is the discriminating case Critical 1 asked for — the
  // "commits both together" test on its own only proves the SUCCESS path,
  // which passes identically whether `advanceStage` runs its two
  // statements in one transaction or as two independent `tesserixQuery`
  // calls. Only a forced mid-write failure tells the two apart.
  await db.exec(`
    CREATE OR REPLACE FUNCTION crm_test_inject_activity_failure() RETURNS trigger AS $$
    BEGIN
      IF NEW.opportunity_id = '${failureInjectedOppId}' THEN
        RAISE EXCEPTION 'injected failure for atomicity test';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;

    CREATE TRIGGER crm_test_inject_activity_failure_trg
    BEFORE INSERT ON crm_activities
    FOR EACH ROW EXECUTE FUNCTION crm_test_inject_activity_failure();
  `);
});

afterAll(async () => {
  await db.close();
});

describe("the grandfathered-row constraint, against a real CHECK", () => {
  // Proves migration 0021's header claim directly, with no application code
  // involved: a bare `updated_at = now()` on the grandfathered row really is
  // rejected by Postgres itself, not just by this task's own guard.
  it("Postgres itself rejects a bare updated_at touch on the grandfathered row", async () => {
    await expect(
      db.query(`UPDATE crm_opportunities SET updated_at = now() WHERE id = $1`, [
        grandfatheredOppId,
      ]),
    ).rejects.toThrow(/crm_opp_product_required_when_qualified/);
  });

  it("rejects a bare UPDATE on a grandfathered row via setNextAction, before Postgres has to", async () => {
    await expect(
      setNextAction({
        opportunityId: grandfatheredOppId,
        at: null,
        note: "trying to touch it",
        actor: "ava",
      }),
    ).rejects.toBeInstanceOf(MissingProductError);

    // Nothing committed: the row's next_action_note is still unset.
    const rows = await db.query<{ next_action_note: string | null }>(
      `SELECT next_action_note FROM crm_opportunities WHERE id = $1`,
      [grandfatheredOppId],
    );
    expect(rows.rows[0].next_action_note).toBeNull();
  });

  it("unblocks a grandfathered row by supplying the missing product via advanceStage", async () => {
    await advanceStage({
      opportunityId: grandfatheredOppId,
      to: "qualified",
      product: "mark8ly",
      actor: "ava",
    });

    const rows = await db.query<{ product: string | null }>(
      `SELECT product FROM crm_opportunities WHERE id = $1`,
      [grandfatheredOppId],
    );
    expect(rows.rows[0].product).toBe("mark8ly");

    // No stage_change: the stage itself never changed, only the product.
    const activities = await db.query<{ kind: string }>(
      `SELECT kind FROM crm_activities WHERE opportunity_id = $1`,
      [grandfatheredOppId],
    );
    expect(activities.rows.map((r) => r.kind)).not.toContain("stage_change");
  });

  it("once unblocked, ordinary writes succeed", async () => {
    await setNextAction({
      opportunityId: grandfatheredOppId,
      at: "2026-09-01T09:00:00.000Z",
      note: "follow up",
      actor: "ava",
    });
    const rows = await db.query<{ next_action_note: string | null }>(
      `SELECT next_action_note FROM crm_opportunities WHERE id = $1`,
      [grandfatheredOppId],
    );
    expect(rows.rows[0].next_action_note).toBe("follow up");
  });
});

describe("advanceStage writes the opportunity and its stage_change activity atomically", () => {
  it("commits both the UPDATE and the INSERT together", async () => {
    await advanceStage({
      opportunityId: normalOppId,
      to: "contacted",
      actor: "ava",
    });

    const opp = await db.query<{ stage: string }>(
      `SELECT stage FROM crm_opportunities WHERE id = $1`,
      [normalOppId],
    );
    expect(opp.rows[0].stage).toBe("contacted");

    const activities = await db.query<{ kind: string; body: string }>(
      `SELECT kind, body FROM crm_activities WHERE opportunity_id = $1`,
      [normalOppId],
    );
    expect(activities.rows).toHaveLength(1);
    expect(activities.rows[0].kind).toBe("stage_change");
  });

  it("refuses to move to won without a product, leaving the row untouched", async () => {
    // advanceStage's own validation refuses before any statement runs — the
    // row is untouched not because of a rollback but because nothing was
    // ever sent. Included alongside the atomicity test above so both halves
    // of "the row never ends up half-changed" are covered: the ordinary
    // stage_change case (both writes land) and this refusal case (neither
    // does).
    await expect(
      advanceStage({ opportunityId: normalOppId, to: "won", actor: "ava" }),
    ).rejects.toThrow(/product/i);

    const opp = await db.query<{ stage: string }>(
      `SELECT stage FROM crm_opportunities WHERE id = $1`,
      [normalOppId],
    );
    // Still "contacted" from the previous test, not "won" and not broken.
    expect(opp.rows[0].stage).toBe("contacted");
  });

  it("logActivity inserts independently of any opportunity constraint", async () => {
    await logActivity({
      organisationId: orgId,
      opportunityId: grandfatheredOppId,
      kind: "note",
      actor: "ava",
      body: "a plain note, no stage involved",
    });
    const activities = await db.query<{ body: string }>(
      `SELECT body FROM crm_activities WHERE opportunity_id = $1 AND kind = 'note'`,
      [grandfatheredOppId],
    );
    expect(activities.rows.map((r) => r.body)).toContain("a plain note, no stage involved");
  });

  // Critical 1's discriminating case: force the SECOND statement (the
  // activity INSERT) to fail after the FIRST (the opportunity UPDATE) has
  // already run, and assert the UPDATE did not survive. This is the test
  // that tells a real transaction apart from two independent `tesserixQuery`
  // calls — against non-transactional code, the UPDATE commits on its own
  // the moment it runs, so the row would read "contacted" here regardless
  // of what happens to the INSERT after it. It only reads "new" — its
  // starting stage — because `runTesserixTx` rolled the UPDATE back along
  // with the failed INSERT, on the one client both statements shared.
  it("rolls back the UPDATE when the activity INSERT fails — the real discriminator for atomicity", async () => {
    await expect(
      advanceStage({ opportunityId: failureInjectedOppId, to: "contacted", actor: "ava" }),
    ).rejects.toThrow(/injected failure/);

    const opp = await db.query<{ stage: string }>(
      `SELECT stage FROM crm_opportunities WHERE id = $1`,
      [failureInjectedOppId],
    );
    expect(opp.rows[0].stage).toBe("new");

    const activities = await db.query<{ id: string }>(
      `SELECT id FROM crm_activities WHERE opportunity_id = $1`,
      [failureInjectedOppId],
    );
    expect(activities.rows).toHaveLength(0);
  });
});

// Ruling 25 (review round 2): the mocked unit tests in crm-repo.test.ts
// prove `commitImport` threads its transaction's own `query` into
// `isSuppressed`/`findMatchingOrganisationId` (Ruling 23) — but a mock
// never executes SQL, so it can only pin the WIRING, never prove the dedup
// SELECT actually matches what the INSERT two lines below it wrote. If the
// two normalisations (this SELECT's `lower(email)` vs. the INSERT's
// `.trim().toLowerCase()`) ever drifted, the same-connection read would
// find nothing, the second row's insert would trip
// `crm_contacts_email_lower_uq`, and the whole batch would roll back — the
// original symptom, with the mock test still green. Only a real database,
// with the real unique index and the real normalisation round trip, can
// catch that. This is the ONE case this file adds for Ruling 23 — no
// Postgres container, no pool: the two-connection property itself is
// already structural and greppable (`crm-repo.ts` has exactly one call
// site per lookup, both passed `query`), so a container test here would be
// a load test, not a regression test.
describe("commitImport dedups within one batch, against the real crm_contacts_email_lower_uq", () => {
  // Round 3 review probe: the first version of this fixture put the messy
  // form ("  Dup@Example.com  ") ONLY on row 1 and the already-canonical
  // form ("dup@example.com") on row 2 — which only exercises the INSERT
  // side's `.trim().toLowerCase()`. Row 2's dedup SELECT never had to
  // normalise anything to match, so a broken SELECT-side normalisation
  // (e.g. `lower(email) = lower($1)` without the `.trim()` `isSuppressed`/
  // `findMatchingOrganisationId` apply to the bound parameter) would have
  // passed this test anyway. Row 2 is now ALSO messy
  // ("  DUP@Example.com  "), so the SELECT side has to normalise
  // (trim + lowercase) the value it's given to find row 1's insert — the
  // same round trip a real CSV export, with inconsistent casing/whitespace
  // on every row, would produce.
  it("commits the first occurrence of a shared email and matches the second, even when both are messy", async () => {
    const before = await db.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM crm_organisations`,
    );
    const orgCountBefore = Number(before.rows[0].count);

    const result = await commitImport(
      [
        { name: "Dup Co", email: "  Dup@Example.com  " },
        { name: "Dup Co Again", email: "  DUP@Example.com  " },
      ],
      "ava@tesserix.app",
      "legitimate_interests",
    );

    expect(result.created).toBe(1);
    expect(result.matchedExisting).toBe(1);

    const after = await db.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM crm_organisations`,
    );
    expect(Number(after.rows[0].count)).toBe(orgCountBefore + 1);

    const contacts = await db.query<{ email: string }>(
      `SELECT email FROM crm_contacts WHERE lower(email) = 'dup@example.com'`,
    );
    expect(contacts.rows).toHaveLength(1);
    // The stored form is the INSERT side's own normalisation
    // (`.trim().toLowerCase()`), from row 1 — proves the row that survived
    // is genuinely canonical, not just whatever string happened to be typed.
    expect(contacts.rows[0].email).toBe("dup@example.com");
  });
});

// Fix round 1 on #213's manual-create review: import is the higher-volume
// writer of `crm_organisations.website_url` and the likelier one to carry a
// hostile row (a scraped leads sheet, not a hand-typed form). A `javascript:`
// URL there would become a stored, clickable payload on the organisation
// detail page's `<a href target="_blank">` the same way a manual create's
// would — `isSafeWebsiteUrl` (`crm-url.ts`) is the one check both writers
// share.
describe("commitImport rejects an unsafe website_url without aborting the batch", () => {
  it("stores NULL for a javascript: URL, still creates the row, and does not roll back other rows in the batch", async () => {
    const result = await commitImport(
      [
        { name: "Clean Co", email: "clean@example.com", websiteUrl: "https://clean.example" },
        { name: "Hostile Co", email: "hostile@example.com", websiteUrl: "javascript:alert(1)" },
      ],
      "ava@tesserix.app",
      "legitimate_interests",
    );

    // Not aborted: both rows created, not just the one with a safe URL.
    expect(result.created).toBe(2);

    const rows = await db.query<{ name: string; website_url: string | null }>(
      `SELECT name, website_url FROM crm_organisations WHERE name IN ('Clean Co', 'Hostile Co')`,
    );
    const clean = rows.rows.find((row) => row.name === "Clean Co");
    const hostile = rows.rows.find((row) => row.name === "Hostile Co");
    expect(clean?.website_url).toBe("https://clean.example");
    // Stored as NULL, not rejected — one bad field on an otherwise usable
    // row is not a reason to drop the row (Ruling 23's same-transaction
    // guarantee cuts both ways: one bad row must not cost the others).
    expect(hostile?.website_url).toBeNull();

    // Finding 5: the drop has to be REPORTED. There is no organisation edit
    // surface in the console, so the comment's old claim that "an operator
    // can re-add it by hand once the row exists" was false — a re-import is
    // the only remedy, and an operator who is never told the drop happened
    // cannot choose it.
    expect(result.droppedWebsiteUrls).toBe(1);
  });

  it("counts no dropped urls when every website cell is safe or blank", async () => {
    const result = await commitImport(
      [
        { name: "Fine Co", email: "fine@example.com", websiteUrl: "https://fine.example" },
        { name: "Blank Co", email: "blank@example.com" },
      ],
      "ava@tesserix.app",
      "legitimate_interests",
    );

    expect(result.created).toBe(2);
    // A blank cell is not a drop: nothing was supplied, so nothing was lost.
    expect(result.droppedWebsiteUrls).toBe(0);
  });
});

// Task 4: `commitImport` must derive `country` at insert time, using the
// same `countryFromLocation` mapper the one-shot backfill (migration 0025)
// used — otherwise a row created after the backfill silently stops
// participating in a country filter, and the operator has no reason to
// suspect the filter rather than the data.
describe("commitImport derives country from location", () => {
  it("derives country when an import row carries a mappable location", async () => {
    const result = await commitImport(
      [{ name: "Chennai Chai Co", email: "chennai@example.com", location: "Chennai" }],
      "ava@tesserix.app",
      "legitimate_interests",
    );
    expect(result.created).toBe(1);

    const rows = await db.query<{ location: string | null; country: string | null }>(
      `SELECT location, country FROM crm_organisations WHERE name = $1`,
      ["Chennai Chai Co"],
    );
    // location is kept exactly as scraped; country is the derived view of it.
    expect(rows.rows[0].location).toBe("Chennai");
    expect(rows.rows[0].country).toBe("IN");
  });

  it("leaves country null for an unmappable import location, never guessing", async () => {
    const result = await commitImport(
      [{ name: "Nowhere Co", email: "nowhere@example.com", location: "Somewhere Else" }],
      "ava@tesserix.app",
      "legitimate_interests",
    );
    expect(result.created).toBe(1);

    const rows = await db.query<{ country: string | null }>(
      `SELECT country FROM crm_organisations WHERE name = $1`,
      ["Nowhere Co"],
    );
    expect(rows.rows[0].country).toBeNull();
  });
});

// Ruling 33: `crm-repo.test.ts`'s `linkConversion` tests are mocked-query
// string checks — `expect(sql).toContain("converted_at IS NULL")` pins that
// the guard clause is IN the SQL, not that Postgres actually enforces it.
// The whole value of Ruling 30 is "a second confirmation cannot overwrite
// the first" — only a real UPDATE against a real row, seeded with a
// conversion already recorded, proves that.
describe("linkConversion, against a real crm_organisations row", () => {
  it("links a fresh organisation and writes the UPDATE and the activity note atomically", async () => {
    const result = await linkConversion({
      organisationId: freshConversionOrgId,
      product: "mark8ly",
      ref: "tenant_9f2",
      label: "Bondi Store",
      method: "matched",
      actor: "ava@tesserix.app",
    });

    expect(result).toEqual({
      organisationId: freshConversionOrgId,
      organisationName: "Fresh Conversion Co",
      product: "mark8ly",
      method: "matched",
    });

    const org = await db.query<{
      converted_product: string | null;
      converted_ref: string | null;
      converted_link_method: string | null;
    }>(
      `SELECT converted_product, converted_ref, converted_link_method
         FROM crm_organisations WHERE id = $1`,
      [freshConversionOrgId],
    );
    expect(org.rows[0]).toEqual({
      converted_product: "mark8ly",
      converted_ref: "tenant_9f2",
      converted_link_method: "matched",
    });

    // Ruling 31: the timeline note, in the same write.
    const activities = await db.query<{ kind: string; body: string }>(
      `SELECT kind, body FROM crm_activities WHERE organisation_id = $1`,
      [freshConversionOrgId],
    );
    expect(activities.rows).toHaveLength(1);
    expect(activities.rows[0].kind).toBe("note");
    expect(activities.rows[0].body).toContain("tenant_9f2");
  });

  // THE case Ruling 30 exists for: `alreadyLinkedOrgId` was seeded above
  // with a conversion already recorded for a DIFFERENT product
  // (`mark8ly`/`tenant_first`) — the two-won-opportunities-on-one-org
  // scenario. Confirming a second product's suggestion must not overwrite
  // the first.
  it("refuses to overwrite an organisation that already has a conversion recorded", async () => {
    await expect(
      linkConversion({
        organisationId: alreadyLinkedOrgId,
        product: "kora",
        ref: "user_2",
        label: "Second Product Conversion",
        method: "matched",
        actor: "ava@tesserix.app",
      }),
    ).rejects.toBeInstanceOf(AlreadyLinkedError);

    // The ONE assertion that matters: the original conversion — written for
    // an entirely different product — survived the attempted overwrite
    // unchanged. A mocked test can prove the guard clause is in the SQL; only
    // this proves Postgres actually refused the second write.
    const org = await db.query<{
      converted_product: string | null;
      converted_ref: string | null;
      converted_label: string | null;
    }>(
      `SELECT converted_product, converted_ref, converted_label
         FROM crm_organisations WHERE id = $1`,
      [alreadyLinkedOrgId],
    );
    expect(org.rows[0]).toEqual({
      converted_product: "mark8ly",
      converted_ref: "tenant_first",
      converted_label: "First Product Conversion",
    });

    // No activity note was left behind by the refused attempt either — the
    // UPDATE and the INSERT are one transaction, and this write never
    // reached the INSERT at all (linkConversion throws before attempting
    // it once the guarded UPDATE returns zero rows).
    const activities = await db.query<{ id: string }>(
      `SELECT id FROM crm_activities WHERE organisation_id = $1`,
      [alreadyLinkedOrgId],
    );
    expect(activities.rows).toHaveLength(0);
  });
});

// #214. The defect this covers is not visible in `linkConversion` alone —
// that call always "succeeded". It is only visible in what the handoff queue
// says AFTERWARDS, so this test asserts against `wonWithoutConversion`, the
// query an operator actually looks at. A mocked test cannot reach it: the
// residue came from `NULL IS DISTINCT FROM 'kora'` evaluating in Postgres,
// and from the reinstated CHECK's willingness to accept this particular
// UPDATE on a grandfathered `won` row — both facts about a real database.
describe("linkConversion clears a migrated won deal out of the handoff queue", () => {
  const queueIds = async () =>
    (await wonWithoutConversion(100)).rows.map((row) => row.opportunityId);

  it("shows the migrated, product-less won deal in the queue to begin with", async () => {
    expect(await queueIds()).toContain(migratedWonOppId);
  });

  it("fills the opportunity's product and removes it from the queue for good", async () => {
    await linkConversion({
      organisationId: migratedWonOrgId,
      product: "kora",
      ref: "user_7c1",
      label: "Migrated Won Co",
      method: "manual",
      actor: "ava@tesserix.app",
    });

    // The write migration 0021's reinstated CHECK exists to permit: a
    // grandfathered `won` row is un-updatable UNLESS the same statement
    // supplies a product. This one does, so Postgres accepts it — proving
    // the fix is not blocked by the constraint it has to live under.
    const opp = await db.query<{ product: string | null; updated_at: Date }>(
      `SELECT product, updated_at FROM crm_opportunities WHERE id = $1`,
      [migratedWonOppId],
    );
    expect(opp.rows[0].product).toBe("kora");
    expect(opp.rows[0].updated_at).toBeInstanceOf(Date);

    // THE assertion that proves the defect is gone. Before the fix the row
    // stayed here forever — `converted_product = 'kora'` on the
    // organisation, `product = NULL` on the deal, still DISTINCT — and every
    // retry threw `AlreadyLinkedError`.
    expect(await queueIds()).not.toContain(migratedWonOppId);
  });

  it("does not resurrect the row on a retry, and refuses the retry visibly", async () => {
    await expect(
      linkConversion({
        organisationId: migratedWonOrgId,
        product: "kora",
        ref: "user_7c1",
        method: "manual",
        actor: "ava@tesserix.app",
      }),
    ).rejects.toBeInstanceOf(AlreadyLinkedError);

    expect(await queueIds()).not.toContain(migratedWonOppId);
  });
});

/**
 * The scrape columns (#235). Until now a spreadsheet's followers column was
 * SILENTLY IGNORED: `IMPORT_COLUMN_MAP` didn't list it, and an unmapped
 * header is dropped without comment. `followers_count` is a live filter axis
 * on the follow-up queue, so a column nothing maintains is a filter that
 * quietly stops matching new rows.
 */
describe("commitImport writes the scrape columns", () => {
  it("populates followers, posts, biography and the raw bag from the CSV row", async () => {
    const result = await commitImport(
      [
        {
          name: "Scraped Co",
          email: "scraped@example.com",
          followersCount: "1200",
          postsCount: "340",
          biography: "Roaster and owner",
          metadata: '{"profile_pic_url":"https://cdn.example/x.jpg","is_verified":true}',
        },
      ],
      "ava@tesserix.app",
      "legitimate_interests",
    );
    expect(result.created).toBe(1);

    const rows = await db.query<{
      followers_count: number | null;
      posts_count: number | null;
      biography: string | null;
      metadata: Record<string, unknown>;
    }>(
      `SELECT c.followers_count, c.posts_count, c.biography, c.metadata
         FROM crm_contacts c
         JOIN crm_organisations o ON o.id = c.organisation_id
        WHERE o.name = 'Scraped Co'`,
    );
    expect(rows.rows[0]).toEqual({
      followers_count: 1200,
      posts_count: 340,
      biography: "Roaster and owner",
      metadata: { profile_pic_url: "https://cdn.example/x.jpg", is_verified: true },
    });
    expect(result.droppedCountCells).toBe(0);
    expect(result.droppedMetadataCells).toBe(0);
  });

  it("leaves the bag empty and the counts null when the CSV has no such columns", async () => {
    await commitImport([{ name: "Plain Co", email: "plain@example.com" }], "ava@tesserix.app", "legitimate_interests");
    const rows = await db.query<{ metadata: Record<string, unknown>; followers_count: number | null }>(
      `SELECT c.metadata, c.followers_count
         FROM crm_contacts c
         JOIN crm_organisations o ON o.id = c.organisation_id
        WHERE o.name = 'Plain Co'`,
    );
    expect(rows.rows[0].metadata).toEqual({});
    expect(rows.rows[0].followers_count).toBeNull();
  });

  it("stores NULL for a non-numeric count, counts it, and does not abort the batch or write a zero", async () => {
    const result = await commitImport(
      [
        { name: "Junk Count Co", email: "junk@example.com", followersCount: "1.2k", postsCount: "n/a" },
        { name: "Good Count Co", email: "good@example.com", followersCount: "50" },
      ],
      "ava@tesserix.app",
      "legitimate_interests",
    );

    // Not aborted: one bad cell must not cost the other rows in the batch.
    expect(result.created).toBe(2);

    const rows = await db.query<{ name: string; followers_count: number | null; posts_count: number | null }>(
      `SELECT o.name, c.followers_count, c.posts_count
         FROM crm_contacts c
         JOIN crm_organisations o ON o.id = c.organisation_id
        WHERE o.name IN ('Junk Count Co', 'Good Count Co')`,
    );
    const junk = rows.rows.find((row) => row.name === "Junk Count Co");
    const good = rows.rows.find((row) => row.name === "Good Count Co");
    // NULL, never 0. A stored 0 is indistinguishable from a real account
    // with no followers and would file the organisation in the lowest band.
    expect(junk?.followers_count).toBeNull();
    expect(junk?.posts_count).toBeNull();
    expect(good?.followers_count).toBe(50);

    // Per CELL, not per row: both of this row's count cells were refused.
    // Reported for the same reason `droppedWebsiteUrls` is — an operator who
    // is never told cannot choose the only remedy, a corrected re-import.
    expect(result.droppedCountCells).toBe(2);
  });

  it("stores an empty bag for a metadata cell that is not a JSON object, and counts it", async () => {
    const result = await commitImport(
      [
        { name: "Bad Bag Co", email: "badbag@example.com", metadata: "{not json" },
        { name: "Array Bag Co", email: "arraybag@example.com", metadata: "[1,2]" },
      ],
      "ava@tesserix.app",
      "legitimate_interests",
    );

    expect(result.created).toBe(2);
    const rows = await db.query<{ metadata: Record<string, unknown> }>(
      `SELECT c.metadata
         FROM crm_contacts c
         JOIN crm_organisations o ON o.id = c.organisation_id
        WHERE o.name IN ('Bad Bag Co', 'Array Bag Co')`,
    );
    expect(rows.rows.map((row) => row.metadata)).toEqual([{}, {}]);
    expect(result.droppedMetadataCells).toBe(2);
  });
});

/**
 * A voided deal, against the four writes that could otherwise reach one
 * (#251).
 *
 * `linkConversion` is the reason this describe is here rather than in a
 * mocked suite, and it is the silent one. Hiding a voided won deal from
 * `wonWithoutConversion` does NOT protect it: `linkConversion` does not use
 * the row the queue handed out — it re-finds a won deal from
 * `organisation_id + product + stage`, and its backfill UPDATE re-finds one
 * from `organisation_id + stage + product IS NULL`. Both would still select a
 * voided deal.
 *
 * What selecting one costs is narrower than "the conversion goes wrong". The
 * organisation UPDATE runs first and takes only the input, so the
 * organisation links either way and `AlreadyLinkedError` is untouched by
 * these two predicates. What they decide is where the Ruling 31 note lands
 * and whether a product is invented on a deal already declared a mistake.
 * Nothing throws and nothing looks wrong; only these assertions say so.
 */
describe("the writes that must not reach a voided deal", () => {
  const queueIds = async () =>
    (await wonWithoutConversion(100)).rows.map((row) => row.opportunityId);

  it("keeps a voided won deal out of the handoff queue, and its live twin in it", async () => {
    const ids = await queueIds();
    expect(ids).toContain(liveWonOppId);
    expect(ids).not.toContain(voidedWonOppId);
  });

  it("does not hang a conversion off a voided won deal", async () => {
    // The organisation still links — a conversion is a fact about the
    // business, and refusing it because its only won deal was voided would
    // block a real handoff. What must not happen is the NOTE being attached
    // to the voided deal, which is the visible half of having selected it.
    await linkConversion({
      organisationId: voidedWonOrgId,
      product: "mark8ly",
      ref: "tenant_voided_probe",
      method: "manual",
      actor: "ava@tesserix.app",
    });

    // The ruling the comment above names, made executable rather than
    // narrated: the organisation's conversion IS recorded.
    const org = await db.query<{ converted_ref: string | null }>(
      `SELECT converted_ref FROM crm_organisations WHERE id = $1`,
      [voidedWonOrgId],
    );
    expect(org.rows[0].converted_ref).toBe("tenant_voided_probe");

    const note = await db.query<{ opportunity_id: string | null }>(
      `SELECT opportunity_id FROM crm_activities WHERE organisation_id = $1`,
      [voidedWonOrgId],
    );
    expect(note.rows).toHaveLength(1);
    expect(note.rows[0].opportunity_id).toBeNull();
  });

  it("still hangs one off a LIVE won deal of the same product", async () => {
    // The positive control for the lookup's predicate, and the reason it
    // exists: with only the negative test above, mutating that SELECT's void
    // conjunct to a constant-false leaves the whole suite green, because no
    // other fixture reaches this lookup with a live won deal whose product
    // matches. A blanket-null lookup would silently stop EVERY conversion
    // note attaching to its deal — Ruling 31's timeline entry landing on the
    // organisation only, on every handoff.
    //
    // Its own organisation, seeded here rather than reusing `liveWonOrgId`:
    // linking a conversion takes that row out of `wonWithoutConversion`, and
    // the queue assertion above must not depend on which test ran first.
    const linkOrg = await db.query<{ id: string }>(
      `INSERT INTO crm_organisations (name) VALUES ($1) RETURNING id`,
      ["Live Won Link Co"],
    );
    const linkOrgId = linkOrg.rows[0].id;
    const linkOpp = await db.query<{ id: string }>(
      `INSERT INTO crm_opportunities
         (organisation_id, stage, product, closed_at)
       VALUES ($1, 'won', 'mark8ly', now() - interval '10 days')
       RETURNING id`,
      [linkOrgId],
    );

    await linkConversion({
      organisationId: linkOrgId,
      product: "mark8ly",
      ref: "tenant_live_probe",
      method: "manual",
      actor: "ava@tesserix.app",
    });

    const note = await db.query<{ opportunity_id: string | null }>(
      `SELECT opportunity_id FROM crm_activities WHERE organisation_id = $1`,
      [linkOrgId],
    );
    expect(note.rows).toHaveLength(1);
    expect(note.rows[0].opportunity_id).toBe(linkOpp.rows[0].id);
  });

  it("does not backfill a product onto a voided, product-less won deal", async () => {
    // The backfill UPDATE is the one write migration 0021's CHECK was shaped
    // to permit, and the only thing that can put a product on a migrated won
    // row. Aiming it at a voided deal would invent exactly the attribution
    // the lead migration declined to invent, on a deal already declared a
    // mistake.
    await linkConversion({
      organisationId: voidedMigratedOrgId,
      product: "kora",
      ref: "user_voided_probe",
      method: "manual",
      actor: "ava@tesserix.app",
    });

    const opp = await db.query<{ product: string | null }>(
      `SELECT product FROM crm_opportunities WHERE id = $1`,
      [voidedMigratedOppId],
    );
    expect(opp.rows[0].product).toBeNull();

    const note = await db.query<{ opportunity_id: string | null }>(
      `SELECT opportunity_id FROM crm_activities WHERE organisation_id = $1`,
      [voidedMigratedOrgId],
    );
    expect(note.rows).toHaveLength(1);
    expect(note.rows[0].opportunity_id).toBeNull();
  });

  describe("the two organisation-detail writes refuse a voided deal outright", () => {
    let voidedOppId: string;
    let liveOppId: string;

    beforeAll(async () => {
      const org = await db.query<{ id: string }>(
        `INSERT INTO crm_organisations (name) VALUES ($1) RETURNING id`,
        ["Voided Edit Co"],
      );
      // `contacted` with a product: voidable under 0021's CHECK by a plain
      // UPDATE, and a legal source stage for a move to `qualified`.
      const seed = async () =>
        (
          await db.query<{ id: string }>(
            `INSERT INTO crm_opportunities (organisation_id, stage, product)
             VALUES ($1, 'contacted', 'mark8ly') RETURNING id`,
            [org.rows[0].id],
          )
        ).rows[0].id;
      voidedOppId = await seed();
      liveOppId = await seed();
      await db.query(
        `UPDATE crm_opportunities SET voided_at = now(), voided_reason = 'Duplicate' WHERE id = $1`,
        [voidedOppId],
      );
    });

    it("refuses to schedule a next action on it, and writes nothing", async () => {
      await expect(
        setNextAction({
          opportunityId: voidedOppId,
          at: new Date().toISOString(),
          note: "chase",
          actor: "ava",
        }),
      ).rejects.toBeInstanceOf(VoidedOpportunityError);

      // The column the Due queue reads is still null. The queue filter hides
      // a voided deal; it does not stop `next_action_at` being written.
      const opp = await db.query<{ next_action_at: Date | null }>(
        `SELECT next_action_at FROM crm_opportunities WHERE id = $1`,
        [voidedOppId],
      );
      expect(opp.rows[0].next_action_at).toBeNull();
    });

    it("still schedules one on its live twin — the guard is not a blanket refusal", async () => {
      await setNextAction({
        opportunityId: liveOppId,
        at: new Date().toISOString(),
        note: "chase",
        actor: "ava",
      });
      const opp = await db.query<{ next_action_at: Date | null }>(
        `SELECT next_action_at FROM crm_opportunities WHERE id = $1`,
        [liveOppId],
      );
      expect(opp.rows[0].next_action_at).not.toBeNull();
    });

    it("refuses to move its stage, leaving no stage_change behind", async () => {
      // "Void it, then someone moves it to won" would produce a
      // won-and-voided row, and `advanceStage` would write `closed_at` and a
      // `stage_change` activity — the funnel's own source of truth — for a
      // deal declared never to have happened.
      await expect(
        advanceStage({
          opportunityId: voidedOppId,
          to: "won",
          product: "mark8ly",
          actor: "ava",
        }),
      ).rejects.toBeInstanceOf(VoidedOpportunityError);

      const opp = await db.query<{ stage: string; closed_at: Date | null }>(
        `SELECT stage, closed_at FROM crm_opportunities WHERE id = $1`,
        [voidedOppId],
      );
      expect(opp.rows[0].stage).toBe("contacted");
      expect(opp.rows[0].closed_at).toBeNull();

      const activities = await db.query<{ id: string }>(
        `SELECT id FROM crm_activities WHERE opportunity_id = $1`,
        [voidedOppId],
      );
      expect(activities.rows).toHaveLength(0);
    });
  });
});
