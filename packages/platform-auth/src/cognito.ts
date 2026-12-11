/**
 * Cognito (staff user pool) — verifying the tokens its managed login issues.
 *
 * Same stance as `zitadel.ts`: verify, never decode. Capabilities come ONLY
 * from the verified ACCESS token (`capabilities` claim, minted by the pool's
 * pre-token-generation Lambda); the ID token proves who signed in.
 */

import { createRemoteJWKSet, jwtVerify } from "jose";
import { toCapabilities, type Capability } from "./capabilities";

export interface CognitoConfig {
  /** `https://cognito-idp.<region>.amazonaws.com/<poolId>`, no trailing slash. */
  readonly issuer: string;
  readonly clientId: string;
}

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function jwks(issuer: string): ReturnType<typeof createRemoteJWKSet> {
  let set = jwksCache.get(issuer);
  if (!set) {
    set = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
    jwksCache.set(issuer, set);
  }
  return set;
}

export interface CognitoIdentity {
  readonly sub: string;
  readonly email: string;
  readonly name?: string;
}

/**
 * Throws on any failure: signature, iss, aud, exp, token_use, nonce, sub, email.
 * `expectedNonce: null` is the console's own sign-in (InitiateAuth): no redirect
 * to replay, so the token must carry no nonce at all.
 */
export async function verifyCognitoIdToken(
  idToken: string,
  config: CognitoConfig,
  expectedNonce: string | null,
): Promise<CognitoIdentity> {
  const { payload } = await jwtVerify(idToken, jwks(config.issuer), {
    issuer: config.issuer,
    audience: config.clientId,
  });
  if (payload.token_use !== "id") throw new Error("cognito: not an id_token");
  if (payload.nonce !== (expectedNonce ?? undefined)) {
    throw new Error("cognito: id_token nonce mismatch");
  }
  if (typeof payload.sub !== "string" || !payload.sub) {
    throw new Error("cognito: id_token has no subject");
  }
  if (typeof payload.email !== "string" || !payload.email) {
    throw new Error("cognito: id_token has no email");
  }
  return {
    sub: payload.sub,
    email: payload.email,
    name: typeof payload.name === "string" ? payload.name : undefined,
  };
}

/**
 * Verify an access token and return the capabilities it grants. Throws on any
 * failure. Cognito access tokens carry no `aud`, so the app client is checked
 * through `client_id`. A token with no `capabilities` claim grants `[]`.
 */
export async function verifyCognitoAccessToken(
  accessToken: string,
  config: CognitoConfig,
): Promise<Capability[]> {
  const { payload } = await jwtVerify(accessToken, jwks(config.issuer), {
    issuer: config.issuer,
  });
  if (payload.token_use !== "access") {
    throw new Error("cognito: not an access token");
  }
  if (payload.client_id !== config.clientId) {
    throw new Error("cognito: access token for another client");
  }
  const claim = payload.capabilities;
  return Array.isArray(claim)
    ? toCapabilities(claim.filter((c): c is string => typeof c === "string"))
    : [];
}
