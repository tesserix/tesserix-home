import { PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import type { TxQuery } from "@/lib/db/tesserix";

/**
 * The agent gateway's denylist (/platform/agentgateway/blocked-actors; aws-foundation
 * shared/agentgateway/solo). It is always derived from billing_switches, never edited
 * on its own: the gateway re-reads it every minute and 403s the callers on it.
 */

export class DenylistNotConfiguredError extends Error {
  constructor() {
    super("BLOCKED_ACTORS_PARAMETER is not set");
    this.name = "DenylistNotConfiguredError";
  }
}

export function blockedList(rows: readonly { gatewayActor: string | null }[]): string[] {
  return [...new Set(rows.flatMap((r) => (r.gatewayActor ? [r.gatewayActor] : [])))].sort();
}

const requestHandler = { connectionTimeout: 3_000, requestTimeout: 5_000 };

/** Overwrites the gateway's denylist parameter. */
export async function putDenylist(value: string): Promise<void> {
  const name = process.env.BLOCKED_ACTORS_PARAMETER;
  if (!name) throw new DenylistNotConfiguredError();
  await new SSMClient({ region: "ap-south-1", requestHandler }).send(
    new PutParameterCommand({ Name: name, Value: value, Type: "String", Overwrite: true }),
  );
}

/**
 * Rewrites the denylist from the active cut-ai rows, inside the caller's transaction, so a
 * failed write rolls the switch back with it. Throws on failure.
 */
export async function writeDenylist(query: TxQuery, put: (value: string) => Promise<void> = putDenylist): Promise<string[]> {
  const rows = await query<{ gateway_actor: string | null }>(
    `SELECT a.gateway_actor FROM billing_switches s JOIN billing_apps a ON a.id = s.app_id
      WHERE s.switch = 'cut-ai' AND s.restored_at IS NULL`,
  );
  const list = blockedList(rows.map((r) => ({ gatewayActor: r.gateway_actor })));
  await put(JSON.stringify(list));
  return list;
}
