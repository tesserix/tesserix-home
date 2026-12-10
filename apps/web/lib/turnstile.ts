/**
 * Server-side Cloudflare Turnstile check for the public forms.
 *
 * Verifies the widget's token with `TURNSTILE_SECRET_KEY` and accepts it only
 * when Cloudflare says success for this site's hostname and the form's action.
 * Anything else — no token, a bad verdict, Cloudflare unreachable within 5 s —
 * is a refusal (fail closed). The token and secret are never logged.
 *
 * Without a secret the check is skipped on GKE/local (no widget is configured
 * there) and refused in platform-api mode (AWS), where it must be set.
 */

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

export async function verifyTurnstile(token: unknown, action: string, headers: Headers): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) {
    if (!siteWritesViaPlatformApi()) return true;
    logger.error("[Turnstile] TURNSTILE_SECRET_KEY is not set; refusing submissions", { action });
    return false;
  }
  // Cloudflare's tokens are at most 2048 characters.
  if (typeof token !== "string" || !token || token.length > 2048) {
    logger.warn("[Turnstile] missing token", { action });
    return false;
  }

  const form = new URLSearchParams({ secret, response: token });
  const ip = visitorIp(headers);
  if (ip) form.set("remoteip", ip);

  try {
    const res = await fetch(SITEVERIFY, { method: "POST", body: form, signal: AbortSignal.timeout(5_000) });
    const verdict = (await res.json()) as { success?: boolean; hostname?: string; action?: string; "error-codes"?: string[] };
    const ok =
      verdict.success === true && verdict.hostname === new URL(siteOrigin()).hostname && verdict.action === action;
    if (!ok) {
      logger.warn("[Turnstile] verification failed", {
        action,
        codes: verdict["error-codes"],
        hostname: verdict.hostname,
        verdictAction: verdict.action,
      });
    }
    return ok;
  } catch (error) {
    logger.error("[Turnstile] siteverify call failed", { action, error: error instanceof Error ? error.name : "unknown" });
    return false;
  }
}

export const turnstileRefusal = () =>
  Response.json({ error: "We couldn't verify you're human. Please try again." }, { status: 400 });
