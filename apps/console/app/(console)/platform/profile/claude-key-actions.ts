"use server";

import { revalidatePath } from "next/cache";
import { issuePersonalKey, revokeKey } from "@/lib/crm-keys/keys";
import { withCrmWrite } from "@/lib/crm-write";

/**
 * A person's own keys for their Claude (Claude Code or the desktop app). Gated
 * on `crm`; the key acts with its owner's live capabilities, so it can do no
 * more than the person can. Revoke matches the session's own `sub`, so nobody
 * revokes someone else's key by id.
 */

const PATH = "/platform/profile";
const MAX_LABEL = 60;

export async function issuePersonalKeyAction(
  label: string,
): Promise<{ ok: true; key: string } | { ok: false; message: string }> {
  if (typeof label !== "string") return { ok: false, message: "Give the key a name." };
  const trimmed = label.trim() || "Claude";
  if (trimmed.length > MAX_LABEL) return { ok: false, message: `Keep the name under ${MAX_LABEL} characters.` };
  const result = await withCrmWrite(
    "personal key",
    { capability: "crm" },
    (actor) => issuePersonalKey({ sub: actor.sub, email: actor.email }, trimmed),
    (issued) => ({ action: "crm.key.issue", summary: { keys: 1 }, target: issued.id }),
  );
  if (!result.ok) return result;
  revalidatePath(PATH);
  return { ok: true, key: result.value.key };
}

export async function revokePersonalKeyAction(id: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const result = await withCrmWrite(
    id,
    { capability: "crm" },
    (actor) => revokeKey(id, actor.email, actor.sub),
    (revoked) => ({ action: "crm.key.revoke", summary: { keys: revoked ? 1 : 0 } }),
  );
  if (!result.ok) return result;
  if (!result.value) return { ok: false, message: "That key is not yours, or was already revoked." };
  revalidatePath(PATH);
  return { ok: true };
}
