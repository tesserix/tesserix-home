/**
 * Cheap bot filters for the public forms, run before anything else is spent:
 *
 * - a honeypot field (`hp_field_x`), hidden from people and from assistive tech;
 * - a minimum fill time: `/api/form-stamp` hands the form an HMAC-signed
 *   timestamp (`SITE_FORM_SECRET`) when it loads, and a submission under 3 s
 *   after it is a script.
 *
 * Both answer the normal success body, so a bot learns nothing. A stamp that is
 * forged, missing or older than 2 h is refused with a 400 asking for a reload:
 * that is also what a person with a tab left open overnight sees.
 *
 * The stamp is stateless, so it can be replayed for its 2 h life; Turnstile is the real gate.
 *
 * Without `SITE_FORM_SECRET` the stamp is skipped on GKE/local, and refused in
 * platform-api mode (AWS), where the secret must be configured.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

import { NextResponse } from "next/server";

import { logger } from "@/lib/logger";
import { siteWritesViaPlatformApi } from "@/lib/platform-api";

const MIN_FILL_MS = 3_000;
const MAX_AGE_MS = 2 * 60 * 60 * 1000;

const sign = (secret: string, issuedAt: string) =>
  createHmac("sha256", secret).update(`form-stamp:${issuedAt}`).digest("base64url");

/** `<ms>.<hmac>`, or "" when no secret is configured. */
export function issueFormStamp(now = Date.now()): string {
  const secret = process.env.SITE_FORM_SECRET;
  return secret ? `${now}.${sign(secret, String(now))}` : "";
}

function validStamp(secret: string, stamp: unknown): number | null {
  if (typeof stamp !== "string") return null;
  const [issuedAt, mac, ...rest] = stamp.split(".");
  if (rest.length || !issuedAt || !mac || !/^\d{1,15}$/.test(issuedAt)) return null;
  const want = Buffer.from(sign(secret, issuedAt));
  const got = Buffer.from(mac);
  return got.length === want.length && timingSafeEqual(got, want) ? Number(issuedAt) : null;
}

/** A response to send instead of processing the submission, or null to carry on. */
export function screenSubmission(fields: Record<string, unknown>, now = Date.now()): Response | null {
  const drop = (reason: string) => {
    logger.warn("[FormGuard] submission dropped", { reason });
    return NextResponse.json({ success: true });
  };
  const expired = () =>
    NextResponse.json({ error: "This form has expired. Please reload the page and try again." }, { status: 400 });

  if (fields.hp_field_x) return drop("honeypot");

  const secret = process.env.SITE_FORM_SECRET;
  if (!secret) {
    if (!siteWritesViaPlatformApi()) return null;
    logger.error("[FormGuard] SITE_FORM_SECRET is not set; refusing submissions");
    return expired();
  }
  const issuedAt = validStamp(secret, fields.formStamp);
  if (issuedAt === null) {
    logger.warn("[FormGuard] bad form stamp");
    return expired();
  }
  const age = now - issuedAt;
  if (age < MIN_FILL_MS) return drop("too fast");
  if (age > MAX_AGE_MS) return expired();
  return null;
}
