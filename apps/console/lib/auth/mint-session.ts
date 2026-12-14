import "server-only";

import { randomBytes } from "node:crypto";

import {
  CONSOLE_ENTRY_CAPABILITY,
  capabilitiesFor,
  hasCapability,
  measureSessionCookie,
  sessionCookieName,
  sessionCookieOptions,
  signSession,
  verifyCognitoAccessToken,
  verifyCognitoIdToken,
} from "@tesserix/platform-auth";

import { withDeadline } from "./deadline";
import type { ConsoleOidcConfig, TokenResponse } from "./oidc";
import { accessTokenExpiresAt, saveTokens } from "./operator-token-store";

/**
 * Turning verified tokens into a console session — the ONE path every sign-in
 * takes, whether the tokens came from `/auth/callback`'s code exchange or from
 * the console's own Cognito sign-in (`cognito-signin.ts`). Verification,
 * admission on `read`, the session lifetime and the encrypted token store are
 * therefore identical by construction, not by two copies agreeing.
 */

export interface SessionIdentity {
  readonly sub: string;
  readonly email: string;
  readonly name?: string;
  readonly orgId?: string;
  readonly roles: readonly string[];
}

export type CognitoAdmission =
  | { readonly identity: SessionIdentity }
  | { readonly refused: "no_access_token" | "invalid_id_token" | "no_read" };

/**
 * Cognito is the door (invite-only pool), so the Zitadel org check and the
 * email allowlist do not apply. Capabilities come ONLY from the verified
 * access token; the ID token says who signed in. A user without the entry
 * capability is refused. `expectedNonce: null` for tokens that never went
 * through a redirect (InitiateAuth), which must then carry no nonce.
 */
export async function admitCognito(
  config: ConsoleOidcConfig,
  tokens: TokenResponse,
  expectedNonce: string | null,
  label: string,
): Promise<CognitoAdmission> {
  if (!tokens.id_token || !tokens.access_token) return { refused: "no_access_token" };
  const cognito = { issuer: config.issuer, clientId: config.clientId };
  let identity: SessionIdentity;
  try {
    const verified = await verifyCognitoIdToken(tokens.id_token, cognito, expectedNonce);
    const granted = await verifyCognitoAccessToken(tokens.access_token, cognito);
    identity = { ...verified, roles: granted };
  } catch (err) {
    console.error(`[${label}] cognito token verification failed`, err);
    return { refused: "invalid_id_token" };
  }
  if (!hasCapability(identity.roles, CONSOLE_ENTRY_CAPABILITY)) {
    console.warn(`[${label}] refused a Cognito user without read`, { sub: identity.sub });
    return { refused: "no_read" };
  }
  return { identity };
}

/**
 * One rule for every sign-in cookie: Secure unless the console's own redirect
 * URI is plain http (local dev), where a Secure cookie would be dropped.
 */
export function secureCookies(config: ConsoleOidcConfig): boolean {
  return new URL(config.redirectUri).protocol === "https:";
}

export interface MintedSession {
  readonly token: string;
  readonly cookie: {
    readonly name: string;
    readonly httpOnly: true;
    readonly secure: boolean;
    readonly sameSite: "lax";
    readonly path: "/";
    readonly domain: string;
    readonly maxAge: number;
  };
}

/**
 * How long the token-store write may run before this login stops waiting on
 * it.
 *
 * `saveTokens` is awaited with no deadline of its own, and nothing bounds a
 * query that has already started: `connectionTimeoutMillis` in
 * `lib/db/tesserix.ts` bounds POOL ACQUISITION only, and there is no
 * `statement_timeout` anywhere in this stack. An unreachable-but-not-refusing
 * Postgres, or an INSERT blocked on a lock, would otherwise stall this
 * response — and the operator's login — for as long as the query hangs. The
 * pool path also runs an opportunistic table-wide `pruneExpired()` DELETE
 * right after the INSERT (see `saveTokens`'s own JSDoc), so this deadline is
 * guarding two statements on the login critical path, not one.
 *
 * `withDeadline` REJECTS past this many milliseconds rather than resolving —
 * see its JSDoc in `lib/auth/deadline.ts` — which is exactly what lets
 * the timeout fall into the same `catch` a thrown store error falls into
 * below: a hang degrades identically to a throw, not differently from one.
 *
 * ACCEPTED COST: a slow-but-alive database now fails the token write at 2s
 * instead of eventually succeeding. That session gets "platform API
 * unreachable" (every caller of `getPlatformApiToken()` already handles this)
 * until the operator signs in again. That is strictly better than a login
 * that hangs — this is the exact path that was down for a day, and to an
 * operator a hung login is indistinguishable from that outage.
 */
const SAVE_TOKENS_DEADLINE_MS = 2_000;

/**
 * What the deadline above rejects with, and the only way to tell a hang apart
 * from a failure at the catch below.
 *
 * The distinction is not cosmetic. `saveTokens` runs an opportunistic
 * table-wide `pruneExpired()` DELETE AFTER its INSERT has already committed
 * (see its JSDoc), so a deadline that fires during the prune means the row is
 * almost certainly there. Logging both cases as "failed to store" tells the
 * 2am reader the tokens are missing when they are probably fine — a false
 * negative that sends them looking for the wrong outage.
 */
const SAVE_TOKENS_TIMEOUT_MESSAGE = "operator token store save timed out";

/**
 * Sign the session and store the platform-API tokens. Returns null only when
 * the cookie would exceed the browser's limit (logged); the caller refuses the
 * login with its own response. `logFields` rides on the success line.
 */
export async function mintSession(
  config: ConsoleOidcConfig,
  identity: SessionIdentity,
  tokens: TokenResponse,
  label: string,
  logFields: Record<string, unknown> = {},
): Promise<MintedSession | null> {
  // Minted once, held in a variable, and used twice: as the session's `sid`
  // claim below, and as the key `saveTokens` writes the IdP's tokens under
  // further down. Generating it twice would mint a cookie whose `sid` names a
  // row that was never written.
  const sid = randomBytes(16).toString("hex");

  // Computed ONCE, here, and used twice: as the session cookie's `roles` claim
  // below, and as the `capabilities` column `saveTokens` writes further down.
  //
  // NOT recomputed at the second call site, and this is the point of the whole
  // change rather than a tidy-up. The cookie's copy is a UX hint that decides
  // which buttons render; the stored copy is what the verb gate enforces
  // (tesserix-home#285). Deriving them from one expression is what guarantees
  // they start out agreeing — two `capabilitiesFor(...)` calls would be two
  // representations of one grant that can drift, which is exactly the failure
  // this issue is about.
  const capabilities = capabilitiesFor(identity.roles);

  const token = await signSession({
    sub: identity.sub,
    email: identity.email,
    name: identity.name,
    // Narrow to known capabilities before they reach the session: an
    // unrecognised role cannot be checked meaningfully, and carrying it invites
    // code elsewhere to match on a string the capability model never sanctioned.
    roles: capabilities,
    // THE IdP'S ACCESS AND REFRESH TOKENS (Zitadel or Cognito) ARE DELIBERATELY NOT HERE.
    //
    // They were, for ADR-003 D8, and it broke console login outright. The
    // browser enforces a 4096-byte per-cookie limit by DISCARDING the whole
    // `Set-Cookie` without telling the origin; with ten roles the encrypted
    // payload cleared it. This handler logged `session minted` seven times in
    // ten seconds while the browser kept none of them, and the operator got
    // ERR_TOO_MANY_REDIRECTS. See
    // `.planning/debug/console-login-state-mismatch.md`.
    //
    // So the cookie carries IDENTITY only, and the credentials move to a
    // server-side store keyed by `sid` below, read on the requests that
    // actually call the platform API rather than on every request — the
    // encrypted operator token store (`operator-token-store.ts`), written
    // below and read by `lib/auth/platform-token.ts`.
    //
    // Do not put a token back in here to "just make the tickets module work".
    // The guard below will refuse to mint it and login will fail loudly, which
    // is the improvement.
    //
    // `sid` is the key the token-store row is found by, the same CSPRNG pattern
    // /auth/login already uses for its state/nonce cookies. Adds ~40 bytes to
    // a cookie currently measuring 499 — the size guard below still applies
    // and is the thing that would catch it if that ever stopped being true.
    sid,
  });

  // The browser's silent 4096-byte drop is what made this bug invisible for a
  // day: the server saw seven successful logins and the browser had no cookie.
  // Measure before handing it over, so the failure can never be silent again.
  const fit = measureSessionCookie(sessionCookieName(), token);
  if (fit.exceedsLimit) {
    // REFUSE rather than mint. Setting it anyway reproduces the original bug
    // exactly — the browser discards it, middleware bounces back to
    // /auth/login, and the loop ends in ERR_TOO_MANY_REDIRECTS with every
    // server-side signal green. A 500 with this line in the log is a bug an
    // operator can report and an engineer can act on in a minute.
    console.error(`[${label}] session cookie exceeds the browser limit`, {
      sub: identity.sub,
      roleCount: identity.roles.length,
      bytes: fit.bytes,
      limit: fit.limit,
      overBy: -fit.headroom,
      hint: "the browser would discard this Set-Cookie silently; the session was not issued",
    });
    return null;
  }
  if (fit.nearLimit) {
    // Still works, for this operator. The next one with more roles is the one
    // it stops working for, and by then nobody is looking. error, not warn:
    // this is a countdown to an outage, not a curiosity.
    console.error(
      `[${label}] session cookie is close to the browser limit`,
      {
        sub: identity.sub,
        roleCount: identity.roles.length,
        bytes: fit.bytes,
        warnAt: fit.warnAt,
        limit: fit.limit,
        headroom: fit.headroom,
        hint: "an operator with more roles will exceed 4096 bytes and be unable to sign in",
      },
    );
  }

  // The success line, so the logs can tell "no callback ever completed" apart
  // from "one completed and a later one failed". Without it, the absence of a
  // failure is the only evidence a login worked, and that is not evidence.
  // `sub` identifies the operator; no token, no cookie value, no code. The
  // byte count is here too — a size that creeps up release by release is only
  // visible if it is recorded when nothing is wrong.
  console.info(`[${label}] session minted`, {
    sub: identity.sub,
    ...logFields,
    roleCount: identity.roles.length,
    cookieBytes: fit.bytes,
    cookieLimit: fit.limit,
  });

  // Computed here — rather than where it is used below, on the redirect
  // response — because `saveTokens` needs `maxAge` too: `session_expires_at`
  // is supposed to mirror the session cookie's own lifetime, and reading it
  // from the one call site that already exists keeps that true by
  // construction instead of by two numbers agreeing on trust.
  const cookie = sessionCookieOptions();

  // Write the platform-API tokens the exchange just returned into the store,
  // keyed by the `sid` already minted into the session above.
  //
  // THE ASYMMETRY THAT MATTERS: the size guard above REFUSES to mint a
  // session when the cookie would break login, because breaking login is not
  // an option. This call is the mirror image and must resolve the opposite
  // way — it must never be allowed to refuse a login. Reaching the platform
  // API is an optional capability layered on top of a session that already
  // exists; the database being down, the encryption key being unset, or this
  // INSERT failing outright must degrade to "no platform API this session"
  // (which every reader of `getPlatformApiToken()` already treats as a normal
  // outcome), not to "no login". Coupling the two would turn an ordinary
  // database blip into an outage of the entire console over a capability most
  // pages never touch. It must also never make the operator WAIT — see
  // `SAVE_TOKENS_DEADLINE_MS` above for the hang half of this guarantee.
  if (tokens.access_token) {
    try {
      await withDeadline(
        saveTokens(
          sid,
          identity.sub,
          {
            accessToken: tokens.access_token,
            accessExpiresAt: accessTokenExpiresAt(tokens.expires_in),
            // `?? null`, not `?? ""`: an IdP omitting a refresh token must
            // be stored as "no refresh token"
            // (`OperatorTokensInput.refreshToken` is `string | null |
            // undefined`), never as an empty string that would later decrypt
            // to a token nothing issued.
            refreshToken: tokens.refresh_token ?? null,
            // The AUTHORITATIVE copy of what this operator may do, and the
            // first `capabilities_checked_at` this session will have. The same
            // value the cookie above carries — see where `capabilities` is
            // computed — so the two cannot start out disagreeing.
            //
            // `new Date()` and not a value from the token: this records when
            // THE IdP WAS ASKED, which is now. The exchange that produced
            // `identity.roles` completed moments ago, so an operator whose
            // grant is revoked one second later still holds it for
            // CAPABILITY_REVALIDATE_SECONDS — that bound is the acceptance
            // criterion, not zero.
            capabilities,
            capabilitiesCheckedAt: new Date(),
          },
          new Date(Date.now() + cookie.maxAge * 1000),
        ),
        SAVE_TOKENS_DEADLINE_MS,
        SAVE_TOKENS_TIMEOUT_MESSAGE,
      );
    } catch (cause) {
      // Either a thrown error (see `saveTokens`'s JSDoc — it already
      // swallows pool-path errors and returns, but this call site does not
      // lean on that alone) or the deadline above rejecting a hang. Both mean
      // the same thing to THIS CALLER: the login proceeds exactly as if the
      // store did not exist.
      //
      // They do not mean the same thing to whoever reads the log, so they do
      // not share a line. A timeout leaves the row's fate genuinely unknown —
      // and, because the prune runs after the INSERT commits, more likely
      // written than not.
      const timedOut =
        cause instanceof Error && cause.message === SAVE_TOKENS_TIMEOUT_MESSAGE;
      console.error(
        timedOut
          ? `[${label}] platform API token store timed out; the row may or may not have been written`
          : `[${label}] failed to store platform API tokens`,
        { sub: identity.sub, sid },
      );
    }
  } else {
    // The IdP can return an id_token without an access_token depending on
    // grant configuration. Not fatal — the session is still minted below —
    // but worth a line, since it means this operator's session cannot reach
    // the platform API until they sign in again with it fixed.
    console.warn(
      `[${label}] token exchange returned no access token; platform API unreachable this session`,
      { sub: identity.sub, sid },
    );
  }

  return {
    token,
    cookie: {
      name: sessionCookieName(),
      httpOnly: true,
      secure: secureCookies(config),
      sameSite: "lax",
      path: "/",
      domain: cookie.domain,
      maxAge: cookie.maxAge,
    },
  };
}
