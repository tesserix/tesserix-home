/**
 * The site's calls to platform-api on AWS (`SITE_WRITES=platform-api`).
 *
 * platform-api's function URL is IAM-only: every request is SigV4-signed for
 * service `lambda` in `AWS_REGION` with the site Lambda role's credentials, and
 * that role is a service principal holding `site-intake`. No operator token.
 * Same approach as apps/console/lib/aws/sigv4.ts (aws4fetch signs,
 * credential-provider-node resolves and refreshes); no shared package exists.
 *
 * With `SITE_WRITES` unset (GKE, local) the routes keep writing to the
 * database through lib/db, and nothing here is called.
 */

import { createHash, randomUUID } from "node:crypto";

import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { AwsV4Signer } from "aws4fetch";
import { NextResponse } from "next/server";

import { logger } from "@/lib/logger";

export function siteWritesViaPlatformApi(): boolean {
  return process.env.SITE_WRITES === "platform-api";
}

// Memoised by the SDK: refreshes shortly before the role credentials expire.
let credentials: ReturnType<typeof defaultProvider> | undefined;

/**
 * One signed call. A body gets a fresh `Idempotency-Key`: the site makes its
 * own per request and never forwards one from the browser, which would let a
 * caller replay or collide keys under the site's principal.
 */
export async function platformApiFetch(method: "GET" | "POST", path: string, body?: unknown): Promise<Response> {
  const origin = process.env.PLATFORM_API_ORIGIN?.trim().replace(/\/+$/, "");
  if (!origin) throw new Error("PLATFORM_API_ORIGIN is not set");
  const region = process.env.AWS_REGION;
  if (!region) throw new Error("AWS_REGION is not set");

  const url = origin + path;
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers: Record<string, string> = {
    accept: "application/json",
    // Signed either way; CloudFront-fronted function URLs refuse a POST without it.
    "x-amz-content-sha256": createHash("sha256").update(payload ?? "").digest("hex"),
  };
  if (payload !== undefined) {
    headers["content-type"] = "application/json";
    headers["idempotency-key"] = randomUUID();
  }

  credentials ??= defaultProvider();
  const { accessKeyId, secretAccessKey, sessionToken } = await credentials();
  const signed = await new AwsV4Signer({
    url,
    method,
    headers,
    body: payload,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    service: "lambda",
    region,
  }).sign();

  return fetch(url, {
    method,
    headers: Object.fromEntries(signed.headers),
    body: payload,
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
}

/**
 * POSTs a validated form and maps platform-api's envelope back to the site's
 * own response shapes: any 2xx (recorded, duplicate or quietly refused — the
 * API answers all three alike) is `{success:true}`; a 400 is the site's 400
 * body with the API's message; anything else, or no answer, is `failure` as a
 * 500, exactly as a database error was.
 */
export async function submitToPlatformApi(
  path: string,
  payload: unknown,
  failure: string,
  label: string,
): Promise<Response> {
  try {
    const res = await platformApiFetch("POST", path, payload);
    if (res.ok) return NextResponse.json({ success: true });
    const envelope = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    if (res.status === 400) {
      return NextResponse.json({ error: envelope?.error?.message || "Invalid input" }, { status: 400 });
    }
    logger.error(`${label} platform-api refused the submission`, { status: res.status, code: envelope?.error?.code });
  } catch (error) {
    logger.error(`${label} platform-api call failed`, { error: error instanceof Error ? error.message : String(error) });
  }
  return NextResponse.json({ error: failure }, { status: 500 });
}
