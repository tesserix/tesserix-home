import "server-only";

import { AdminGetUserCommand, CognitoIdentityProviderClient } from "@aws-sdk/client-cognito-identity-provider";
import { AGENTS, isAgentId } from "./crm-keys/agents";

/**
 * Who an audit row names, for display. Rows keep what they recorded (the
 * console's actor is the operator's Cognito `sub`, a documented contract);
 * this turns it into a person at read time.
 *
 * - an email (product rows) is shown as is;
 * - `agent:<id>` is the agent's name;
 * - `unknown` is a request that had no session;
 * - anything else is looked up in Cognito (name, else email). An id Cognito no
 *   longer knows (a Zitadel-era account, a deleted user), or a lookup that
 *   fails, reads "Former account (abcd1234)" — the page never fails on it.
 */

export interface ActorLabel {
  label: string;
  email?: string;
}

type Lookup = (sub: string) => Promise<{ name?: string; email?: string } | null>;

const LOOKUP_TIMEOUT_MS = 1500;
const CACHE_MS = 10 * 60_000;
const cache = new Map<string, { at: number; value: ActorLabel }>();

const former = (id: string): ActorLabel => ({ label: `Former account (${id.slice(0, 8)})` });

export async function resolveActors(
  actors: readonly string[],
  deps: { lookup?: Lookup } = {},
): Promise<Map<string, ActorLabel>> {
  const lookup = deps.lookup ?? cognitoLookup;
  const useCache = !deps.lookup;
  const out = new Map<string, ActorLabel>();
  await Promise.all(
    [...new Set(actors)].map(async (actor) => {
      if (actor.includes("@")) return out.set(actor, { label: actor, email: actor });
      if (actor.startsWith("agent:")) {
        const id = actor.slice("agent:".length);
        return out.set(actor, { label: isAgentId(id) ? AGENTS[id].label : actor });
      }
      if (actor === "unknown") return out.set(actor, { label: "Signed-out visitor" });

      const hit = useCache ? cache.get(actor) : undefined;
      if (hit && Date.now() - hit.at < CACHE_MS) return out.set(actor, hit.value);
      const found = await withTimeout(lookup(actor)).catch(() => undefined);
      // A failed lookup says nothing about the person: a neutral short id,
      // not "Former account", and not cached.
      if (found === undefined) return out.set(actor, { label: actor.slice(0, 8) });
      const value = found ? { label: found.name || found.email || former(actor).label, email: found.email } : former(actor);
      if (useCache) cache.set(actor, { at: Date.now(), value });
      return out.set(actor, value);
    }),
  );
  return out;
}

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), LOOKUP_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

let client: CognitoIdentityProviderClient | undefined;

/** The staff pool's usernames are the users' `sub`s, so the id is the username. */
async function cognitoLookup(sub: string): Promise<{ name?: string; email?: string } | null> {
  const pool = process.env.COGNITO_USER_POOL_ID;
  if (!pool) return null;
  client ??= new CognitoIdentityProviderClient({});
  try {
    const user = await client.send(new AdminGetUserCommand({ UserPoolId: pool, Username: sub }));
    const attr = (name: string) => user.UserAttributes?.find((a) => a.Name === name)?.Value;
    return { name: attr("name"), email: attr("email") };
  } catch (cause) {
    if (cause instanceof Error && cause.name === "UserNotFoundException") return null;
    throw cause;
  }
}
