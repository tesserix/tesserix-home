import "server-only";

import {
  AdminGetUserCommand,
  AdminListGroupsForUserCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import { capabilitiesForGroups, type Capability } from "@tesserix/platform-auth";

/**
 * What a personal key's owner may do right now: their Cognito groups mapped by
 * the same `capabilitiesForGroups` the pre-token trigger uses. Null means
 * "refuse" — the owner is disabled or gone, or Cognito could not be asked.
 */
export type OwnerCapabilities = (sub: string) => Promise<Capability[] | null>;

const CACHE_MS = 60_000;

/**
 * Live lookup with a 60 s per-owner cache, so a burst of calls costs one
 * Cognito round trip and a removed person's key stops within a minute.
 * Failures are not cached: the next call asks again.
 */
/** A key or token owner as Cognito knows them right now. */
export interface OwnerRecord {
  name?: string;
  email: string | null;
  capabilities: Capability[];
}

export type OwnerLookup = (sub: string) => Promise<OwnerRecord | null>;

/**
 * Live lookup with a 60 s per-owner cache, so a burst of calls costs one
 * Cognito round trip and a removed person's key stops within a minute.
 * Failures are not cached: the next call asks again.
 */
export function cognitoOwner(
  client: Pick<CognitoIdentityProviderClient, "send"> = defaultClient(),
  userPoolId: string | undefined = process.env.COGNITO_USER_POOL_ID,
  now: () => number = Date.now,
): OwnerLookup {
  const cache = new Map<string, { at: number; record: OwnerRecord }>();
  return async (sub) => {
    const hit = cache.get(sub);
    if (hit && now() - hit.at < CACHE_MS) return hit.record;
    if (!userPoolId) return null;
    try {
      // The pool's usernames are the users' subs (email is a sign-in alias).
      const user = await client.send(new AdminGetUserCommand({ UserPoolId: userPoolId, Username: sub }));
      if (!user.Enabled) return null;
      const groups = await client.send(
        new AdminListGroupsForUserCommand({ UserPoolId: userPoolId, Username: sub }),
      );
      const record: OwnerRecord = {
        name: user.UserAttributes?.find((a) => a.Name === "name")?.Value,
        email: user.UserAttributes?.find((a) => a.Name === "email")?.Value ?? null,
        // A key or agent never switches an app off: kill-switch stays with the person.
        capabilities: capabilitiesForGroups((groups.Groups ?? []).map((g) => g.GroupName ?? "")).filter(
          (c) => c !== "kill-switch",
        ),
      };
      cache.set(sub, { at: now(), record });
      return record;
    } catch (cause) {
      console.warn("[crm-keys] could not read the key owner from Cognito; refusing", {
        sub,
        cause: cause instanceof Error ? cause.name : String(cause),
      });
      return null;
    }
  };
}

/** Capabilities only, for personal keys (whose email is stored with the key). */
export function cognitoOwnerCapabilities(
  client?: Pick<CognitoIdentityProviderClient, "send">,
  userPoolId?: string,
  now?: () => number,
): OwnerCapabilities {
  const lookup = cognitoOwner(client, userPoolId, now);
  return async (sub) => (await lookup(sub))?.capabilities ?? null;
}

let shared: CognitoIdentityProviderClient | undefined;
function defaultClient(): CognitoIdentityProviderClient {
  shared ??= new CognitoIdentityProviderClient({});
  return shared;
}

let sharedLookup: OwnerCapabilities | undefined;
/** The process-wide lookup (one cache per Lambda instance). */
export function defaultOwnerCapabilities(): OwnerCapabilities {
  sharedLookup ??= cognitoOwnerCapabilities();
  return sharedLookup;
}

let sharedOwner: OwnerLookup | undefined;
/** The process-wide owner lookup (one cache per Lambda instance). */
export function defaultOwner(): OwnerLookup {
  sharedOwner ??= cognitoOwner();
  return sharedOwner;
}
