import "server-only";

import { createHash } from "node:crypto";
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload } from "jose";
import { hasCapability, type Capability } from "@tesserix/platform-auth";
import type { KeyPrincipal } from "./keys";
import { defaultOwner, type OwnerLookup } from "./owner";
import { RESOURCE_URL } from "./oauth-resource";

/**
 * OAuth at the CRM connector: Claude (Duet, the apps, Claude Code) signs a
 * person in through the staff Cognito pool and presents the access token.
 * Accepted only from the connector's app client (or Claude's CIMD URL as the
 * client), only as an access token, only for this resource. The person is
 * then checked live, exactly like a personal key: CRM access only, refused if
 * disabled or without `crm`, recorded as "<email> via Claude".
 */

export { RESOURCE_URL } from "./oauth-resource";

const CLAUDE_CIMD_CLIENTS = new Set([
  "https://claude.ai/oauth/mcp-oauth-client-metadata",
  "https://claude.ai/oauth/claude-code-client-metadata",
]);
const CONNECTOR_CAPABILITIES: readonly Capability[] = ["read", "crm"];

/** A stable UUID per person, for the per-key write counter. */
export function uuidFromSub(sub: string): string {
  const h = createHash("sha256").update(`oauth:${sub}`).digest("hex");
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;
async function verifyWithCognito(token: string): Promise<JWTPayload> {
  const issuer = process.env.COGNITO_ISSUER;
  if (!issuer) throw new Error("COGNITO_ISSUER is not set");
  jwks ??= createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
  const { payload } = await jwtVerify(token, jwks, { issuer });
  return payload;
}

export async function verifyConnectorToken(
  token: string,
  deps: { verify?: (token: string) => Promise<JWTPayload>; owner?: OwnerLookup; connectorClientId?: string } = {},
): Promise<KeyPrincipal | null> {
  const connectorClientId = deps.connectorClientId ?? process.env.CLAUDE_CONNECTOR_CLIENT_ID;
  let payload: JWTPayload;
  try {
    payload = await (deps.verify ?? verifyWithCognito)(token);
  } catch (cause) {
    // A bad token (expired, forged, malformed) is refused. Anything else —
    // Cognito's keys unreachable — is thrown, so the caller answers 503 and
    // Claude retries instead of discarding the person's sign-in.
    if (cause instanceof errors.JOSEError && !(cause instanceof errors.JWKSTimeout)) return null;
    throw cause;
  }
  if (payload.token_use !== "access" || typeof payload.sub !== "string") return null;
  const clientId = payload.client_id;
  const fromClaude =
    typeof clientId === "string" && (clientId === connectorClientId || CLAUDE_CIMD_CLIENTS.has(clientId));
  if (!fromClaude || !connectorClientId) return null;
  // Claude always asks for a token bound to this resource (RFC 8707), and
  // Cognito sets it as `aud`; a token without it came another way (SRP, a
  // direct /authorize) and is refused.
  const aud = payload.aud;
  if (!(Array.isArray(aud) ? aud.includes(RESOURCE_URL) : aud === RESOURCE_URL)) return null;

  const owner = await (deps.owner ?? defaultOwner())(payload.sub);
  if (!owner || !owner.email || !hasCapability(owner.capabilities, "crm")) return null;
  return {
    kind: "personal",
    keyId: uuidFromSub(payload.sub),
    ownerSub: payload.sub,
    ownerEmail: owner.email,
    capabilities: owner.capabilities.filter((c) => CONNECTOR_CAPABILITIES.includes(c)),
    actor: `${owner.email} via Claude`,
  };
}
