import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { KeyPrincipal } from "../crm-keys/keys";
import type { ToolResult } from "./tools";

/**
 * The connector's tools (docs/superpowers/plans/2026-12-14-crm-connector.md,
 * Task 2) against a real schema: who may call what, what each writes, and
 * what each refuses.
 */

const MIGRATIONS_DIR = path.resolve(__dirname, "../../../../platform-api/migrations");
const MIGRATIONS = [
  "0018_console_audit_log.sql",
  "0019_crm_schema.sql",
  "0022_crm_suppressions_normalize.sql",
  "0023_crm_contacts_instagram_unique.sql",
  "0024_crm_contacts_erased_at.sql",
  "0025_crm_organisations_country.sql",
  "0027_crm_contacts_metadata.sql",
  "0041_crm_erased_identifiers.sql",
  "0048_crm_activities_opportunity_set_null.sql",
  "0049_crm_opportunities_voided.sql",
  "0060_crm_review_state.sql",
  "0062_crm_connector.sql",
];

const dbHolder = vi.hoisted(() => ({ db: undefined as PGlite | undefined }));
vi.mock("../db/tesserix", async (importOriginal) => {
  const run = async (sql: string, params: readonly unknown[] = []) =>
    (await dbHolder.db!.query(sql, params as unknown[])).rows;
  return {
    ...(await importOriginal<typeof import("../db/tesserix")>()),
    tesserixQuery: run,
    tesserixTx: async <T>(fn: (query: typeof run) => Promise<T>) => fn(run),
    isDatabaseConfigured: () => true,
  };
});

const tools = await import("./tools");

let db: PGlite;

const MUSE: KeyPrincipal = { kind: "agent", keyId: "k-muse", agent: "muse", actor: "agent:muse" };
const AUDIT: KeyPrincipal = { kind: "agent", keyId: "k-audit", agent: "claude-audit", actor: "agent:claude-audit" };
const PERSON: KeyPrincipal = {
  kind: "personal",
  keyId: "k-ops",
  ownerSub: "sub-ops",
  ownerEmail: "ops@tesserix.app",
  capabilities: ["read", "crm"],
  actor: "ops@tesserix.app via Claude",
};

beforeAll(async () => {
  db = new PGlite();
  dbHolder.db = db;
  for (const file of MIGRATIONS) await db.exec(readFileSync(path.join(MIGRATIONS_DIR, file), "utf-8"));
});
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.exec(`DELETE FROM crm_activities; DELETE FROM crm_opportunities; DELETE FROM crm_contacts;
                 DELETE FROM crm_organisations; DELETE FROM crm_suppressions; DELETE FROM console_audit_log;`);
});

const LEAD = {
  name: "Krafty Knots",
  instagramHandle: "krafty.knots",
  followers: 2400,
  posts: 180,
  bio: "Handmade macrame. DM to order.",
  location: "Pune, India",
  country: "IN",
  category: ["crafts"],
  latestPostAt: "2026-12-10",
  foundVia: "search: macrame",
  countryEvidence: "Prices in ₹, Pune in bio",
};

async function org(id: string) {
  return (
    await db.query<{ review_state: string; added_by: string | null; category: string[]; website_url: string | null }>(
      `SELECT review_state, added_by, category, website_url FROM crm_organisations WHERE id = $1`,
      [id],
    )
  ).rows[0];
}
const added = (r: ToolResult) => {
  if (!r.ok) throw new Error(r.error);
  return (r.data as { organisationId: string }).organisationId;
};

describe("which tools each key gets", () => {
  it("matches the plan's table", () => {
    expect(tools.toolsFor(MUSE)).toEqual(["search_leads", "get_lead", "check_duplicate", "add_lead", "update_lead"]);
    expect(tools.toolsFor(AUDIT)).toEqual(["search_leads", "get_lead", "check_duplicate", "update_lead", "review_lead"]);
    expect(tools.toolsFor(PERSON)).toEqual([
      "search_leads",
      "get_lead",
      "check_duplicate",
      "add_lead",
      "update_lead",
      "log_activity",
      "review_lead",
    ]);
  });
});

describe("add_lead", () => {
  it("holds Muse's lead for review, with its evidence, and records who added it", async () => {
    const id = added(await tools.addLead(MUSE, LEAD));
    expect(await org(id)).toMatchObject({ review_state: "pending", added_by: "agent:muse", category: ["crafts"] });
    const contact = (
      await db.query<{ instagram_handle: string; followers_count: number; lawful_basis: string; source: string }>(
        `SELECT instagram_handle, followers_count, lawful_basis, source FROM crm_contacts WHERE organisation_id = $1`,
        [id],
      )
    ).rows[0];
    expect(contact).toEqual({
      instagram_handle: "krafty.knots",
      followers_count: 2400,
      lawful_basis: "dpdp_public_data_exempt",
      source: "muse",
    });
    const note = (
      await db.query<{ actor: string; metadata: { evidence: Record<string, unknown> } }>(
        `SELECT actor, metadata FROM crm_activities WHERE organisation_id = $1 AND kind = 'note'`,
        [id],
      )
    ).rows[0];
    expect(note.actor).toBe("agent:muse");
    expect(note.metadata.evidence).toMatchObject({ latestPostAt: "2026-12-10", countryEvidence: "Prices in ₹, Pune in bio" });
    const product = (await db.query<{ product: string }>(`SELECT product FROM crm_opportunities WHERE organisation_id = $1`, [id]))
      .rows[0].product;
    expect(product).toBe("mark8ly");
  });

  it("adds a person's lead straight to the team's lists", async () => {
    const id = added(await tools.addLead(PERSON, { ...LEAD, country: "AU" }));
    expect(await org(id)).toMatchObject({ review_state: "approved", added_by: "ops@tesserix.app via Claude" });
  });

  it("refuses a handle already in the CRM, even on a rejected lead, and names it", async () => {
    const first = added(await tools.addLead(MUSE, LEAD));
    await db.query(`UPDATE crm_organisations SET review_state = 'rejected' WHERE id = $1`, [first]);
    const again = await tools.addLead(MUSE, { ...LEAD, name: "Krafty Knots 2", instagramHandle: "@Krafty.Knots" });
    expect(again).toEqual({ ok: false, error: expect.stringContaining(first) });
    expect((await db.query(`SELECT 1 FROM crm_organisations`)).rows).toHaveLength(1);
  });

  it("refuses a handle on the do-not-contact list", async () => {
    await db.query(`INSERT INTO crm_suppressions (instagram_handle, reason, created_by) VALUES ('krafty.knots', 'asked', 'ops')`);
    expect((await tools.addLead(MUSE, LEAD)).ok).toBe(false);
  });

  it("refuses a lead with no Instagram handle", async () => {
    expect((await tools.addLead(MUSE, { ...LEAD, instagramHandle: "  " })).ok).toBe(false);
  });

  it("is not offered to the audit key", async () => {
    expect((await tools.addLead(AUDIT, LEAD)).ok).toBe(false);
  });
});

describe("update_lead", () => {
  it("lets Muse fix its own pending lead without clearing what it did not send", async () => {
    const id = added(await tools.addLead(MUSE, LEAD));
    expect((await tools.updateLead(MUSE, { organisationId: id, websiteUrl: "https://krafty.example" })).ok).toBe(true);
    expect(await org(id)).toMatchObject({ website_url: "https://krafty.example", category: ["crafts"] });
    const loc = (await db.query<{ location: string }>(`SELECT location FROM crm_organisations WHERE id = $1`, [id])).rows[0];
    expect(loc.location).toBe("Pune, India");
  });

  it("refuses Muse on an approved lead and on another key's lead", async () => {
    const mine = added(await tools.addLead(MUSE, LEAD));
    await db.query(`UPDATE crm_organisations SET review_state = 'approved' WHERE id = $1`, [mine]);
    expect((await tools.updateLead(MUSE, { organisationId: mine, followers: 9 })).ok).toBe(false);

    const theirs = added(await tools.addLead(PERSON, { ...LEAD, instagramHandle: "someone.else", name: "Else" }));
    await db.query(`UPDATE crm_organisations SET review_state = 'pending' WHERE id = $1`, [theirs]);
    expect((await tools.updateLead(MUSE, { organisationId: theirs, followers: 9 })).ok).toBe(false);
  });

  it("lets the audit fix pending leads only, including followers and lawful basis", async () => {
    const id = added(await tools.addLead(MUSE, { ...LEAD, country: "AU" }));
    expect((await tools.updateLead(AUDIT, { organisationId: id, followers: 2500, lawfulBasis: "dpdp_public_data_exempt" })).ok).toBe(true);
    const c = (await db.query<{ followers_count: number; lawful_basis: string }>(
      `SELECT followers_count, lawful_basis FROM crm_contacts WHERE organisation_id = $1`, [id])).rows[0];
    expect(c).toEqual({ followers_count: 2500, lawful_basis: "dpdp_public_data_exempt" });

    await db.query(`UPDATE crm_organisations SET review_state = 'approved' WHERE id = $1`, [id]);
    expect((await tools.updateLead(AUDIT, { organisationId: id, followers: 1 })).ok).toBe(false);
  });
});

describe("log_activity", () => {
  it("records a DM as the person, via Claude", async () => {
    const id = added(await tools.addLead(PERSON, { ...LEAD, country: "AU" }));
    expect((await tools.logLeadActivity(PERSON, { organisationId: id, kind: "dm_sent", body: "Sent intro" })).ok).toBe(true);
    const a = (await db.query<{ actor: string }>(`SELECT actor FROM crm_activities WHERE kind = 'dm_sent'`)).rows[0];
    expect(a.actor).toBe("ops@tesserix.app via Claude");
  });

  it("refuses a DM to a lead on the do-not-contact list", async () => {
    const id = added(await tools.addLead(PERSON, { ...LEAD, country: "AU" }));
    await db.query(`INSERT INTO crm_suppressions (instagram_handle, reason, created_by) VALUES ('krafty.knots', 'asked', 'ops')`);
    expect((await tools.logLeadActivity(PERSON, { organisationId: id, kind: "dm_sent", body: "x" })).ok).toBe(false);
  });

  it("is not offered to agents", async () => {
    const id = added(await tools.addLead(PERSON, { ...LEAD, country: "AU" }));
    expect((await tools.logLeadActivity(MUSE, { organisationId: id, kind: "note", body: "x" })).ok).toBe(false);
  });
});

describe("review_lead", () => {
  it("lets the audit approve, recorded as the audit", async () => {
    const id = added(await tools.addLead(MUSE, LEAD));
    expect((await tools.reviewLead(AUDIT, { organisationId: id, decision: "approved" })).ok).toBe(true);
    const r = (await db.query<{ review_state: string; reviewed_by: string }>(
      `SELECT review_state, reviewed_by FROM crm_organisations WHERE id = $1`, [id])).rows[0];
    expect(r).toEqual({ review_state: "approved", reviewed_by: "agent:claude-audit" });
  });

  it("refuses a rejection without a reason, and refuses Muse outright", async () => {
    const id = added(await tools.addLead(MUSE, LEAD));
    expect((await tools.reviewLead(AUDIT, { organisationId: id, decision: "rejected" })).ok).toBe(false);
    expect((await tools.reviewLead(MUSE, { organisationId: id, decision: "approved" })).ok).toBe(false);
  });
});

describe("reads", () => {
  it("search shows the team's list by default and the holding area on request", async () => {
    const held = added(await tools.addLead(MUSE, LEAD));
    const ok = added(await tools.addLead(PERSON, { ...LEAD, instagramHandle: "other.shop", name: "Other Shop", country: "AU" }));
    const ids = (r: ToolResult) => (r.ok ? (r.data as { id: string }[]).map((x) => x.id) : []);
    expect(ids(await tools.searchLeads(MUSE, {}))).toEqual([ok]);
    expect(ids(await tools.searchLeads(MUSE, { review: "pending" }))).toEqual([held]);
  });

  it("check_duplicate finds a handle in any state, and get_lead returns the lead", async () => {
    const id = added(await tools.addLead(MUSE, LEAD));
    const dup = await tools.checkDuplicate(MUSE, { instagramHandle: "@KRAFTY.knots" });
    expect(dup).toEqual({ ok: true, data: expect.objectContaining({ duplicate: true, organisationId: id, reviewState: "pending" }) });
    const lead = await tools.getLead(MUSE, { organisationId: id });
    expect(lead.ok && (lead.data as { name: string }).name).toBe("Krafty Knots");
  });
});

describe("the audit trail", () => {
  it("records each connector write under the principal", async () => {
    await tools.addLead(MUSE, LEAD);
    const rows = (await db.query<{ actor: string; action: string }>(`SELECT actor, action FROM console_audit_log`)).rows;
    expect(rows).toContainEqual({ actor: "agent:muse", action: "crm.connector.add_lead" });
  });
});

describe("review fixes", () => {
  it("lets the audit review only leads still awaiting review", async () => {
    const id = added(await tools.addLead(PERSON, { ...LEAD, country: "AU" }));
    expect((await tools.reviewLead(AUDIT, { organisationId: id, decision: "rejected", reason: "x" })).ok).toBe(false);
    const r = (await db.query<{ review_state: string }>(`SELECT review_state FROM crm_organisations WHERE id = $1`, [id])).rows[0];
    expect(r.review_state).toBe("approved");

    const held = added(await tools.addLead(MUSE, { ...LEAD, instagramHandle: "held.shop", name: "Held" }));
    await tools.reviewLead(PERSON, { organisationId: held, decision: "rejected", reason: "not a seller" });
    expect((await tools.reviewLead(AUDIT, { organisationId: held, decision: "approved" })).ok).toBe(false);
  });

  it("still lets a person overrule an earlier decision", async () => {
    const id = added(await tools.addLead(MUSE, LEAD));
    await tools.reviewLead(AUDIT, { organisationId: id, decision: "approved" });
    expect((await tools.reviewLead(PERSON, { organisationId: id, decision: "rejected", reason: "dup" })).ok).toBe(true);
  });

  it("shows the audit the evidence it judges on", async () => {
    const id = added(await tools.addLead(MUSE, LEAD));
    const lead = await tools.getLead(AUDIT, { organisationId: id });
    expect(lead.ok && lead.data).toMatchObject({
      contacts: [expect.objectContaining({ bio: LEAD.bio, posts: 180, source: "muse" })],
      evidence: expect.objectContaining({ latestPostAt: "2026-12-10", countryEvidence: LEAD.countryEvidence }),
    });
  });

  it("records no lawful basis when the country is unknown", async () => {
    const id = added(await tools.addLead(PERSON, { ...LEAD, country: undefined }));
    const c = (await db.query<{ lawful_basis: string }>(`SELECT lawful_basis FROM crm_contacts WHERE organisation_id = $1`, [id])).rows[0];
    expect(c.lawful_basis).toBe("not_assessed");
  });

  it("does not let an agent claim consent or contract", async () => {
    const id = added(await tools.addLead(MUSE, LEAD));
    expect((await tools.updateLead(AUDIT, { organisationId: id, lawfulBasis: "consent" })).ok).toBe(false);
  });

  it("refuses to log against a deal that belongs to another lead", async () => {
    const a = added(await tools.addLead(PERSON, { ...LEAD, country: "AU" }));
    const b = added(await tools.addLead(PERSON, { ...LEAD, instagramHandle: "b.shop", name: "B", country: "AU" }));
    const dealOfB = (await db.query<{ id: string }>(`SELECT id FROM crm_opportunities WHERE organisation_id = $1`, [b])).rows[0].id;
    expect((await tools.logLeadActivity(PERSON, { organisationId: a, kind: "note", body: "x", opportunityId: dealOfB })).ok).toBe(false);
  });
});
