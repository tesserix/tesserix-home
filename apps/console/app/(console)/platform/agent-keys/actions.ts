"use server";

import { revalidatePath } from "next/cache";
import { isAgentId, issueAgentKey, revokeKey, type AgentId } from "@/lib/crm-keys/keys";
import { withCrmWrite } from "@/lib/crm-write";

/**
 * Issue and revoke the keys Muse and the morning audit use to reach the CRM
 * connector. `rotate-credentials` (super-admin only): a key hands an agent
 * write access to the CRM. Both are audited; the key itself is returned once
 * and never stored or logged.
 */

const PATH = "/platform/agent-keys";

export async function issueAgentKeyAction(
  agent: AgentId,
): Promise<{ ok: true; key: string } | { ok: false; message: string }> {
  if (!isAgentId(agent)) return { ok: false, message: "Unknown agent." };
  const result = await withCrmWrite(
    `agent:${agent}`,
    { capability: "rotate-credentials" },
    (actor) => issueAgentKey(agent, actor.email),
    (issued) => ({ action: "crm.key.issue", summary: { keys: 1 }, target: issued.id }),
  );
  if (!result.ok) return result;
  revalidatePath(PATH);
  return { ok: true, key: result.value.key };
}

export async function revokeAgentKeyAction(id: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const result = await withCrmWrite(
    id,
    { capability: "rotate-credentials" },
    (actor) => revokeKey(id, actor.email),
    (revoked) => ({ action: "crm.key.revoke", summary: { keys: revoked ? 1 : 0 } }),
  );
  if (!result.ok) return result;
  if (!result.value) return { ok: false, message: "That key was already revoked." };
  revalidatePath(PATH);
  return { ok: true };
}
