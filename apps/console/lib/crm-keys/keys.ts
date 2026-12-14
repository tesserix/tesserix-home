import "server-only";

import { createHash, randomBytes } from "node:crypto";
import { hasCapability, type Capability } from "@tesserix/platform-auth";
import { tesserixQuery } from "../db/tesserix";
import { isAgentId, AGENTS, type AgentId, type KeyRow } from "./agents";
import { defaultOwnerCapabilities, type OwnerCapabilities } from "./owner";

/**
 * Keys for the CRM connector (2026-12-14 spec, Part 3; table: migration 0061).
 *
 * A key is `txk_` + 32 random bytes (base64url), shown once at creation. Only
 * its sha256 is stored, so a database leak reveals no usable key; the prefix
 * makes a leaked key greppable and tells keys apart on screen.
 *
 * - agent keys (Muse, the morning audit): issued by super-admin, act as `agent:<id>`.
 * - personal keys (one person's Claude): act with the owner's LIVE capabilities,
 *   read from Cognito on use, so removing or demoting the person stops the key.
 */

export { AGENTS, isAgentId, type AgentId, type KeyRow } from "./agents";

export type KeyPrincipal =
  | { kind: "agent"; keyId: string; agent: AgentId; actor: `agent:${AgentId}` }
  | {
      kind: "personal";
      keyId: string;
      ownerSub: string;
      ownerEmail: string;
      capabilities: Capability[];
      actor: string;
    };


const KEY_PATTERN = /^txk_[A-Za-z0-9_-]{43}$/;
/** A personal key lapses after this many days; the person creates a new one. */
export const PERSONAL_KEY_DAYS = 90;
const PERSONAL_KEY_CAPABILITIES: readonly Capability[] = ["read", "crm"];
const PREFIX_LENGTH = 12;

function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function newKey(): { key: string; prefix: string; hash: string } {
  const key = `txk_${randomBytes(32).toString("base64url")}`;
  return { key, prefix: key.slice(0, PREFIX_LENGTH), hash: hashKey(key) };
}

export async function issueAgentKey(
  agent: AgentId,
  createdBy: string,
): Promise<{ id: string; key: string; prefix: string }> {
  const { key, prefix, hash } = newKey();
  const rows = await tesserixQuery<{ id: string }>(
    `INSERT INTO crm_api_keys (kind, agent, label, key_prefix, key_hash, created_by)
     VALUES ('agent', $1, $2, $3, $4, $5) RETURNING id`,
    [agent, AGENTS[agent].label, prefix, hash, createdBy],
  );
  return { id: rows[0].id, key, prefix };
}

export async function issuePersonalKey(
  owner: { sub: string; email: string },
  label: string,
): Promise<{ id: string; key: string; prefix: string }> {
  const { key, prefix, hash } = newKey();
  const rows = await tesserixQuery<{ id: string }>(
    `INSERT INTO crm_api_keys (kind, owner_sub, owner_email, label, key_prefix, key_hash, created_by, expires_at)
     VALUES ('personal', $1, $2, $3, $4, $5, $2, now() + interval '${PERSONAL_KEY_DAYS} days') RETURNING id`,
    [owner.sub, owner.email, label, prefix, hash],
  );
  return { id: rows[0].id, key, prefix };
}

/**
 * Revoke a live key. With `ownerSub`, only that person's own personal key can
 * match — the profile page's path, so nobody revokes someone else's key by id.
 * Returns false when nothing was revoked.
 */
export async function revokeKey(id: string, by: string, ownerSub?: string): Promise<boolean> {
  const rows = await tesserixQuery<{ id: string }>(
    `UPDATE crm_api_keys
        SET revoked_at = now(), revoked_by = $2
      WHERE id = $1 AND revoked_at IS NULL
        AND ($3::text IS NULL OR (kind = 'personal' AND owner_sub = $3))
      RETURNING id`,
    [id, by, ownerSub ?? null],
  );
  return rows.length === 1;
}

export async function listKeys(filter: { kind: "agent" } | { ownerSub: string }): Promise<KeyRow[]> {
  const rows = await tesserixQuery<{
    id: string;
    kind: "agent" | "personal";
    agent: AgentId | null;
    owner_email: string | null;
    label: string;
    key_prefix: string;
    created_by: string;
    created_at: Date;
    last_used_at: Date | null;
    expires_at: Date | null;
  }>(
    `SELECT id, kind, agent, owner_email, label, key_prefix, created_by, created_at, last_used_at, expires_at
       FROM crm_api_keys
      WHERE revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > now())
        AND ${"kind" in filter ? "kind = 'agent'" : "kind = 'personal' AND owner_sub = $1"}
      ORDER BY created_at DESC`,
    "kind" in filter ? [] : [filter.ownerSub],
  );
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    agent: r.agent,
    ownerEmail: r.owner_email,
    label: r.label,
    prefix: r.key_prefix,
    createdBy: r.created_by,
    createdAt: new Date(r.created_at),
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at) : null,
    expiresAt: r.expires_at ? new Date(r.expires_at) : null,
  }));
}

/**
 * The principal behind a presented key, or null. Never throws for a bad key.
 * The key row is read fresh on every call (a revoke takes effect at once);
 * only a personal key's owner capabilities are cached, for 60 s, by `owner.ts`.
 */
export async function verifyApiKey(
  raw: string,
  deps: { ownerCapabilities?: OwnerCapabilities } = {},
): Promise<KeyPrincipal | null> {
  if (!KEY_PATTERN.test(raw)) return null;
  const rows = await tesserixQuery<{
    id: string;
    kind: "agent" | "personal";
    agent: AgentId | null;
    owner_sub: string | null;
    owner_email: string | null;
    stale: boolean;
  }>(
    `SELECT id, kind, agent, owner_sub, owner_email,
            (last_used_at IS NULL OR last_used_at < now() - interval '1 minute') AS stale
       FROM crm_api_keys
      WHERE key_hash = $1 AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > now())`,
    [hashKey(raw)],
  );
  const row = rows[0];
  if (!row) return null;
  // Recorded at most once a minute, and only for a key that is accepted.
  const touch = async () => {
    if (row.stale) await tesserixQuery(`UPDATE crm_api_keys SET last_used_at = now() WHERE id = $1`, [row.id]);
  };

  if (row.kind === "agent") {
    if (!row.agent || !isAgentId(row.agent)) return null;
    await touch();
    return { kind: "agent", keyId: row.id, agent: row.agent, actor: `agent:${row.agent}` };
  }

  if (!row.owner_sub || !row.owner_email) return null;
  const capabilities = await (deps.ownerCapabilities ?? defaultOwnerCapabilities())(row.owner_sub);
  if (!capabilities || !hasCapability(capabilities, "crm")) return null;
  await touch();
  return {
    kind: "personal",
    keyId: row.id,
    ownerSub: row.owner_sub,
    ownerEmail: row.owner_email,
    // The CRM only, whatever else the owner holds: a key in a chat client
    // must never carry hard-delete, credentials or another surface.
    capabilities: capabilities.filter((c) => PERSONAL_KEY_CAPABILITIES.includes(c)),
    actor: `${row.owner_email} via Claude`,
  };
}

/** Display labels for keys named in the audit log ("Muse key txk_AbCdEfGh"). */
export async function keyLabels(ids: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (unique.length === 0) return new Map();
  const rows = await tesserixQuery<{ id: string; label: string; key_prefix: string }>(
    `SELECT id, label, key_prefix FROM crm_api_keys WHERE id = ANY($1::uuid[])`,
    [unique],
  );
  return new Map(rows.map((r) => [r.id, `${r.label} key ${r.key_prefix}`]));
}
