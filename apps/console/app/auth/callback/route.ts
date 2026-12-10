import { NextResponse, type NextRequest } from "next/server";

import {
  sessionCookieName,
  verifyIdToken,
  isPlatformOperator,
} from "@tesserix/platform-auth";

import {
  callbackRetryEnabled,
  describeCallbackRequest,
  retryRefusal,
} from "@/lib/auth/callback-diagnostics";
import {
  cognitoLogoutUrl,
  decodeState,
  exchangeCode,
  getOidcConfig,
  type ConsoleOidcConfig,
  type TokenResponse,
} from "@/lib/auth/oidc";
import { admitCognito, mintSession, type SessionIdentity } from "@/lib/auth/mint-session";
import { publicOrigin } from "@/lib/public-origin";

// GET /auth/callback — finish the OIDC flow and mint the session.

export const runtime = "nodejs";

const STATE_COOKIE = "cx_oauth_state";
const NONCE_COOKIE = "cx_oidc_nonce";

function failure(reason: string, status = 401): NextResponse {
  // Deliberately terse to the browser, detailed in the log. The operator does
  // not need to know which check failed; whoever reads the logs does.
  return NextResponse.json({ error: reason }, { status });
}

/**
 * A Cognito user without `read`: say so briefly, then end the managed-login
 * session via Cognito `/logout`. Without that, every retry signs straight back
 * in to the same silent 403, and there is no console session to sign out of.
 */
function cognitoRefusal(config: ConsoleOidcConfig, origin: string): NextResponse {
  const logout = cognitoLogoutUrl(config, origin).replaceAll("&", "&amp;");
  const html =
    `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="5;url=${logout}">` +
    `<title>No console access</title><p>Your account does not have access to the Tesserix console. ` +
    `Signing you out&hellip; <a href="${logout}">Continue</a></p>`;
  return new NextResponse(html, {
    status: 403,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

export async function GET(request: NextRequest): Promise<Response> {
  const params = request.nextUrl.searchParams;

  const oauthError = params.get("error");
  if (oauthError) {
    console.error("[auth/callback] provider returned an error", {
      error: oauthError,
      description: params.get("error_description"),
    });
    return failure("provider_error");
  }

  const code = params.get("code");
  if (!code) return failure("missing_code");

  const state = decodeState(params.get("state"));
  if (!state) return failure("bad_state");

  // CSRF: the nonce in `state` must match the httpOnly cookie set at /auth/login.
  // Without this an attacker can feed the browser a code of their choosing and
  // have the console mint a session for THEIR identity.
  // The CSRF check: the nonce inside `state` must match the httpOnly cookie
  // /auth/login set. Without it an attacker can feed the browser a code of
  // their choosing and have the console mint a session for THEIR identity.
  //
  // The two ways this fails are logged apart, because they have completely
  // different fixes and the single "state_mismatch" that used to cover both
  // cost an afternoon:
  //
  //   ABSENT  — this browser never visited /auth/login, or did so more than
  //             STATE_MAX_AGE ago. Landing straight on an authorize URL (a
  //             bookmark, a pasted link, a stale tab) does exactly this.
  //   DIFFERS — a login was started more than once and an OLDER tab was
  //             completed: each /auth/login overwrites the cookie, so the
  //             newest one no longer matches the state the old tab carries.
  //
  // Only the log distinguishes them; the response deliberately does not, so a
  // probe cannot learn whether a given browser has a live login in flight.
  const stateCookie = request.cookies.get(STATE_COOKIE)?.value;
  if (!stateCookie) {
    const origin = publicOrigin(request);
    // Held in a const rather than spread inline: the same description both
    // goes in the log and decides whether this request may be retried, and
    // reading the headers twice could disagree with itself. It is frozen by
    // construction — nothing here writes to it.
    const shape = describeCallbackRequest(request, {
      sessionCookie: sessionCookieName(),
      origin,
    });
    const refusal = retryRefusal(shape, {
      enabled: callbackRetryEnabled(),
      retried: state.retried,
    });

    console.warn("[auth/callback] no state cookie", {
      reason: "absent",
      hint: "this browser did not start at /auth/login, or the cookie expired",
      retried: state.retried,
      // Why this request was not healed — "speculative" and "not_a_navigation"
      // are findings, not mere refusals. See callback-diagnostics.ts.
      retryRefusal: refusal,
      // Names and presence only — never a cookie VALUE. See
      // lib/auth/callback-diagnostics.ts for what each field is asking.
      ...shape,
    });

    // Self-healing, exactly once, and only when explicitly switched on.
    //
    // The common cause of `absent` is benign: a browser that arrived on an
    // authorize URL without ever visiting /auth/login — a bookmark, a pasted
    // link, a tab left open past STATE_MAX_AGE. Dead-ending that on JSON tells
    // an operator nothing and leaves them stuck; one more trip through
    // /auth/login fixes it silently.
    //
    // Three things have to hold before that bounce is safe, and all three live
    // in retryRefusal():
    //
    //   ENABLED       — CONSOLE_CALLBACK_RETRY is opt-in, default off, because
    //                   the writer of the guard (/auth/login) may not be on
    //                   every pod yet during a rollout.
    //   NOT RETRIED   — `state.retried` came back from Zitadel inside `state`,
    //                   so it is readable even on the requests where no cookie
    //                   arrives, which is precisely the condition being
    //                   recovered from. A cookie-based marker would be missing
    //                   on those same requests, fail open, and spin forever.
    //   A NAVIGATION  — a speculative prefetch is cookieless by design;
    //                   bouncing one would re-run /auth/login behind the
    //                   operator's back and overwrite the cookies of a login
    //                   that was working.
    //
    // At most ONE extra round trip, then the error below.
    if (refusal === null) {
      const retry = new URL("/auth/login", origin);
      retry.searchParams.set("returnTo", state.returnTo);
      retry.searchParams.set("retry", "1");
      return NextResponse.redirect(retry);
    }

    // A retry that came back just as cookieless is not a stale tab — it is the
    // open bug, and looping on it would only make it harder to see.
    if (refusal === "already_retried") {
      console.error(
        "[auth/callback] retry also arrived without a state cookie",
        { reason: "absent_after_retry" },
      );
    }
    return failure("state_mismatch");
  }
  if (stateCookie !== state.nonce) {
    console.warn("[auth/callback] state cookie does not match", {
      reason: "differs",
      hint: "an older login tab was completed after a newer one was started",
    });
    return failure("state_mismatch");
  }

  let config;
  try {
    config = getOidcConfig();
  } catch (err) {
    console.error("[auth/callback] Zitadel config missing", err);
    return failure("auth_misconfigured", 500);
  }

  let tokens: TokenResponse;
  try {
    tokens = await exchangeCode(config, code);
  } catch (err) {
    console.error("[auth/callback] token exchange failed", err);
    return failure("token_exchange_failed");
  }
  const idToken = tokens.id_token;
  if (!idToken) return failure("no_id_token");

  // Replay protection: the nonce we generated at /auth/login must come back
  // inside the token, so a stolen or replayed code cannot mint a session.
  const expectedNonce = request.cookies.get(NONCE_COOKIE)?.value;
  if (!expectedNonce) return failure("missing_nonce");

  let identity: SessionIdentity;
  if (config.provider === "cognito") {
    const admission = await admitCognito(config, tokens, expectedNonce, "auth/callback");
    if ("refused" in admission) {
      if (admission.refused === "no_access_token") return failure("no_access_token");
      if (admission.refused === "invalid_id_token") return failure("invalid_id_token");
      return cognitoRefusal(config, publicOrigin(request));
    }
    identity = admission.identity;
  } else {
    // VERIFY, never decode. The token carries the roles that decide whether this
    // operator may rotate live payment keys or move money; that has to be
    // cryptographically attributable to Zitadel, not merely well-formed.
    try {
      identity = await verifyIdToken(
        idToken,
        {
          issuer: config.issuer,
          clientId: config.clientId,
          internalOrgId: config.internalOrgId,
        },
        expectedNonce,
      );
    } catch (err) {
      console.error("[auth/callback] id_token verification failed", err);
      return failure("invalid_id_token");
    }

    // The allowlist decides, and the org check still gates it: `email` in the
    // token is not proven verified, so the internal tenant stays the trust
    // anchor and an allowlisted address alone is not a way in from another org.
    const inInternalOrg =
      !config.internalOrgId || identity.orgId === config.internalOrgId;
    const admitted = inInternalOrg && isPlatformOperator(identity.email);
    if (!admitted) {
      // Authenticated, but not an internal operator — no roles on the Platform
      // Console project, or a member of another organization. 403 rather than
      // 401: signing in again would produce the same result.
      console.warn("[auth/callback] refused a non-internal identity", {
        sub: identity.sub,
        orgId: identity.orgId,
        roleCount: identity.roles.length,
      });
      return failure("not_internal", 403);
    }
  }

  const minted = await mintSession(config, identity, tokens, "auth/callback", {
    retried: state.retried,
  });
  if (!minted) return failure("session_too_large", 500);

  // publicOrigin, NOT nextUrl.origin: behind the ingress the latter is the pod's
  // own bind address, so this redirect shipped the browser to
  // http://0.0.0.0:3000 — the third time this codebase has made that mistake.
  const res = NextResponse.redirect(
    new URL(state.returnTo, publicOrigin(request)),
  );
  const { name, ...options } = minted.cookie;
  res.cookies.set(name, minted.token, options);
  // One-shot values: leaving them set would let a stale nonce satisfy a later
  // callback.
  res.cookies.delete(STATE_COOKIE);
  res.cookies.delete(NONCE_COOKIE);
  return res;
}
