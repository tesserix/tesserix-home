import "server-only";

import { tesserixQuery } from "../db/tesserix";

/** Writes one CRM key may make through the connector per minute. */
export const WRITES_PER_MINUTE = 60;

/**
 * Count one write for `keyId` in the current minute, refusing past the limit.
 * Postgres, not memory: Lambda instances share none. A refused call is not
 * counted, so a burst does not push the window further out.
 */
export async function consumeWrite(
  keyId: string,
  now: Date = new Date(),
): Promise<{ ok: true } | { ok: false; retryAfterSeconds: number }> {
  const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  const rows = await tesserixQuery<{ writes: number }>(
    `INSERT INTO crm_key_usage (key_id, minute, writes) VALUES ($1, $2, 1)
     ON CONFLICT (key_id, minute) DO UPDATE SET writes = crm_key_usage.writes + 1
       WHERE crm_key_usage.writes < $3
     RETURNING writes`,
    [keyId, minute, WRITES_PER_MINUTE],
  );
  // Housekeeping on the way: yesterday's counters are worthless.
  await tesserixQuery(`DELETE FROM crm_key_usage WHERE minute < $1::timestamptz - interval '1 day'`, [minute]);
  if (rows.length === 1) return { ok: true };
  return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((minute.getTime() + 60_000 - now.getTime()) / 1000)) };
}
