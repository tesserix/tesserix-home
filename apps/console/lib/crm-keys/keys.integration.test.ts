import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { Capability } from "@tesserix/platform-auth";

const MIGRATION = path.resolve(__dirname, "../../../../platform-api/migrations/0061_crm_api_keys.sql");

const dbHolder = vi.hoisted(() => ({ db: undefined as PGlite | undefined }));

vi.mock("../db/tesserix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/tesserix")>()),
  tesserixQuery: async (sql: string, params: readonly unknown[] = []) =>
    (await dbHolder.db!.query(sql, params as unknown[])).rows,
  isDatabaseConfigured: () => true,
}));

const { issueAgentKey, issuePersonalKey, revokeKey, listKeys, verifyApiKey } = await import("./keys");

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  dbHolder.db = db;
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

const OPS = { sub: "sub-ops", email: "ops@tesserix.app" };
const crmOwner = async (): Promise<Capability[]> => ["read", "crm"];

describe("issuing a key", () => {
  it("returns a txk_ key once and stores only its hash and prefix", async () => {
    const issued = await issueAgentKey("muse", "ops@tesserix.app");

    expect(issued.key).toMatch(/^txk_[A-Za-z0-9_-]{43}$/);
    expect(issued.prefix).toBe(issued.key.slice(0, 12));
    const { rows } = await db.query<Record<string, unknown>>(`SELECT * FROM crm_api_keys`);
    expect(rows).toHaveLength(1);
    expect(rows[0].key_hash).toBe(createHash("sha256").update(issued.key).digest("hex"));
    expect(JSON.stringify(rows[0])).not.toContain(issued.key);
  });

  it("lists keys without their hashes", async () => {
    await issueAgentKey("muse", "ops@tesserix.app");
    const listed = await listKeys({ kind: "agent" });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ agent: "muse", label: "Muse", createdBy: "ops@tesserix.app" });
    expect(JSON.stringify(listed)).not.toMatch(/key_hash|keyHash/);
  });
});

describe("verifying a key", () => {
  it("resolves an agent key to its agent and records the use, at most once a minute", async () => {
    const { key } = await issueAgentKey("claude-audit", "ops@tesserix.app");

    expect(await verifyApiKey(key)).toMatchObject({ kind: "agent", agent: "claude-audit", actor: "agent:claude-audit" });
    const first = (await db.query<{ last_used_at: Date }>(`SELECT last_used_at FROM crm_api_keys`)).rows[0].last_used_at;
    expect(first).toBeInstanceOf(Date);
    await verifyApiKey(key);
    const second = (await db.query<{ last_used_at: Date }>(`SELECT last_used_at FROM crm_api_keys`)).rows[0].last_used_at;
    expect(second.getTime()).toBe(first.getTime());
  });

  it("refuses a revoked key on the very next call", async () => {
    const { id, key } = await issueAgentKey("muse", "ops@tesserix.app");
    expect(await revokeKey(id, "ops@tesserix.app")).toBe(true);
    expect(await verifyApiKey(key)).toBeNull();
  });

  it.each(["", "txk_short", "Bearer txk_x", `sk_${"a".repeat(43)}`, `txk_${"a".repeat(43)}`])(
    "refuses a malformed or unknown key: %j",
    async (raw) => {
      expect(await verifyApiKey(raw)).toBeNull();
    },
  );

  it("resolves a personal key to its owner, with their live capabilities", async () => {
    const { key } = await issuePersonalKey(OPS, "Laptop Claude");
    expect(await verifyApiKey(key, { ownerCapabilities: async () => ["read", "crm"] })).toMatchObject({
      kind: "personal",
      ownerSub: "sub-ops",
      ownerEmail: "ops@tesserix.app",
      capabilities: ["read", "crm"],
      actor: "ops@tesserix.app via Claude",
    });
  });

  it("refuses a personal key whose owner no longer holds crm, or cannot be checked", async () => {
    const { key } = await issuePersonalKey(OPS, "Claude");
    expect(await verifyApiKey(key, { ownerCapabilities: async () => ["read"] })).toBeNull();
    expect(await verifyApiKey(key, { ownerCapabilities: async () => null })).toBeNull();
  });
});

describe("revoking a key", () => {
  it("lets an owner revoke only their own personal key", async () => {
    const mine = await issuePersonalKey(OPS, "Claude");
    const theirs = await issuePersonalKey({ sub: "sub-priya", email: "priya@tesserix.app" }, "Claude");

    expect(await revokeKey(theirs.id, "ops@tesserix.app", "sub-ops")).toBe(false);
    expect(await verifyApiKey(theirs.key, { ownerCapabilities: crmOwner })).not.toBeNull();
    expect(await revokeKey(mine.id, "ops@tesserix.app", "sub-ops")).toBe(true);
    expect(await verifyApiKey(mine.key, { ownerCapabilities: crmOwner })).toBeNull();
  });

  it("does not let an owner revoke an agent key through the personal path", async () => {
    const agent = await issueAgentKey("muse", "ops@tesserix.app");
    expect(await revokeKey(agent.id, "ops@tesserix.app", "sub-ops")).toBe(false);
  });
});

describe("personal key limits", () => {
  it("expire after 90 days; agent keys do not", async () => {
    const personal = await issuePersonalKey(OPS, "Claude");
    const agent = await issueAgentKey("muse", "ops@tesserix.app");
    const { rows } = await db.query<{ kind: string; days: number | null }>(
      `SELECT kind, round(extract(epoch FROM expires_at - created_at) / 86400)::int AS days FROM crm_api_keys`,
    );
    expect(rows.find((r) => r.kind === "personal")?.days).toBe(90);
    expect(rows.find((r) => r.kind === "agent")?.days).toBeNull();

    await db.query(`UPDATE crm_api_keys SET expires_at = now() - interval '1 second' WHERE id = $1`, [personal.id]);
    expect(await verifyApiKey(personal.key, { ownerCapabilities: crmOwner })).toBeNull();
    expect(await listKeys({ ownerSub: "sub-ops" })).toHaveLength(0);
    expect(await verifyApiKey(agent.key)).not.toBeNull();
  });

  it("reach the CRM only, even for an owner who holds more", async () => {
    const { key } = await issuePersonalKey(OPS, "Claude");
    const principal = await verifyApiKey(key, {
      ownerCapabilities: async () => ["read", "crm", "hard-delete", "rotate-credentials", "platform"],
    });
    expect(principal && principal.kind === "personal" ? principal.capabilities : null).toEqual(["read", "crm"]);
  });

  it("are not marked used when the owner check refuses them", async () => {
    const { key } = await issuePersonalKey(OPS, "Claude");
    await verifyApiKey(key, { ownerCapabilities: async () => ["read"] });
    const { rows } = await db.query<{ last_used_at: Date | null }>(`SELECT last_used_at FROM crm_api_keys`);
    expect(rows[0].last_used_at).toBeNull();
  });
});
