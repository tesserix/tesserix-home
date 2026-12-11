/**
 * Server-side Cloudflare Turnstile check for the public forms.
 *
 * Verifies the widget's token with `TURNSTILE_SECRET_KEY` and accepts it only
 * when Cloudflare says success for this site's hostname and the form's action.
 * No token or a bad verdict is a 400. Cloudflare unreachable (5 s timeout) or
 * answering `internal-error` is retried once, then a 503 with an honest
 * "try again in a minute" — fail closed, but not blamed on the visitor. The
 * token and secret are never logged.
 *
 * Without a secret the check is skipped on GKE/local (no widget is configured
 * there) and refused in platform-api mode (AWS), where it must be set.
 */

import { randomUUID } from "node:crypto";

import { logger } from "@/lib/logger";
import { siteWritesViaPlatformApi } from "@/lib/platform-api";
import { siteOrigin } from "@/lib/site-origin";

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** The visitor's IP: CloudFront's viewer address (`ip:port`), else the first x-forwarded-for hop. */
function visitorIp(headers: Headers): string | undefined {
  const viewer = headers.get("cloudfront-viewer-address");
  const cut = viewer?.lastIndexOf(":") ?? -1;
  if (viewer && cut > 0) return viewer.slice(0, cut);
  return headers.get("x-forwarded-for")?.split(",")[0]?.trim() || undefined;
}

type Verdict = { success?: boolean; hostname?: string; action?: string; "error-codes"?: string[] };

const refused = () =>
  Response.json({ error: "We couldn't verify you're human. Please try again." }, { status: 400 });
const unavailable = () =>
  Response.json(
    { error: "We couldn't check your request right now — please try again in a minute." },
    { status: 503 },
  );

/** Cloudflare's verdict, or null when it could not be had (network, timeout, unreadable answer). */
async function siteverify(form: URLSearchParams): Promise<Verdict | null> {
  try {
    const res = await fetch(SITEVERIFY, { method: "POST", body: form, signal: AbortSignal.timeout(5_000) });
    return (await res.json()) as Verdict;
  } catch (error) {
    logger.error("[Turnstile] siteverify call failed", { error: error instanceof Error ? error.name : "unknown" });
    return null;
  }
}

/** null when the visitor passed; otherwise the response to send instead. */
export async function verifyTurnstile(token: unknown, action: string, headers: Headers): Promise<Response | null> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) {
    if (!siteWritesViaPlatformApi()) return null;
    logger.error("[Turnstile] TURNSTILE_SECRET_KEY is not set; refusing submissions", { action });
    return unavailable();
  }
  // Cloudflare's tokens are at most 2048 characters.
  if (typeof token !== "string" || !token || token.length > 2048) {
    logger.warn("[Turnstile] missing token", { action });
    return refused();
  }

  // The same idempotency_key on the retry lets Cloudflare accept a token it
  // already redeemed on an attempt whose answer we never got.
  const form = new URLSearchParams({ secret, response: token, idempotency_key: randomUUID() });
  const ip = visitorIp(headers);
  if (ip) form.set("remoteip", ip);

  const transient = (v: Verdict | null) => v === null || (v["error-codes"] ?? []).includes("internal-error");
  let verdict = await siteverify(form);
  if (transient(verdict)) verdict = await siteverify(form);
  if (transient(verdict)) {
    logger.error("[Turnstile] siteverify unavailable after a retry", { action, codes: verdict?.["error-codes"] });
    return unavailable();
  }

  const v = verdict as Verdict;
  if (v.success === true && v.hostname === new URL(siteOrigin()).hostname && v.action === action) return null;
  logger.warn("[Turnstile] verification failed", {
    action,
    codes: v["error-codes"],
    hostname: v.hostname,
    verdictAction: v.action,
  });
  return refused();
}
