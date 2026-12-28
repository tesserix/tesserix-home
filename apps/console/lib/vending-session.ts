import "server-only";
import { createHash } from "node:crypto";
import { EncryptJWT, jwtDecrypt } from "jose";
import { NextResponse, type NextRequest } from "next/server";
import { cookieOptions, sessionName, verifyVendingToken } from "./vending-auth";

export const rememberName = "__Secure-vending-remember";
export const flowName = "__Secure-vending-google";
export const sessionOptions = { ...cookieOptions, sameSite: "lax" as const, maxAge: 86400 };
export const rememberOptions = { ...sessionOptions, maxAge: 30 * 86400 };

function settings() {
  const id = process.env.VENDING_CLIENT_ID;
  const secret = process.env.VENDING_CLIENT_SECRET;
  const domain = process.env.VENDING_GOOGLE_DOMAIN;
  if (!id || !secret || !domain) throw new Error("Missing vending OAuth configuration");
  return { id, secret, domain };
}

function rememberKey() {
  return createHash("sha256").update("vending-remember-v1:").update(settings().secret).digest();
}

export async function rememberOperator(subject: string, refresh: string) {
  return new EncryptJWT({ refresh }).setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setSubject(subject).setAudience(settings().id).setIssuedAt()
    .setExpirationTime("30d").encrypt(rememberKey());
}

async function readRemembered(value: string) {
  const { payload } = await jwtDecrypt(value, rememberKey(), {
    audience: settings().id, keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"],
    requiredClaims: ["sub", "exp", "iat"],
  });
  if (!payload.sub || typeof payload.refresh !== "string" || !payload.refresh) throw new Error("Invalid session");
  return { subject: payload.sub, refresh: payload.refresh };
}

function cognito(endpoint: "token" | "revoke", fields: Record<string, string>) {
  const { domain, id, secret } = settings();
  return fetch(domain + "/oauth2/" + endpoint, {
    method: "POST", cache: "no-store", signal: AbortSignal.timeout(5000),
    headers: { Authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64") },
    body: new URLSearchParams({ client_id: id, ...fields }),
  });
}

export async function restoreOperator(request: NextRequest) {
  const cookie = request.cookies.get(rememberName)?.value;
  if (!cookie || request.cookies.has(sessionName)) return NextResponse.next();
  const forget = () => {
    const response = NextResponse.next();
    response.cookies.set(rememberName, "", { ...cookieOptions, maxAge: 0 });
    return response;
  };
  const saved = await readRemembered(cookie).catch(() => null);
  if (!saved) return forget();
  try {
    const response = await cognito("token", { grant_type: "refresh_token", refresh_token: saved.refresh });
    if (!response.ok) return response.status === 400 ? forget() : NextResponse.next();
    const token = (await response.json()).id_token;
    if (typeof token !== "string" || await verifyVendingToken(token) !== saved.subject) return forget();
    request.cookies.set(sessionName, token);
    const next = NextResponse.next({ request: { headers: request.headers } });
    next.cookies.set(sessionName, token, sessionOptions);
    return next;
  } catch {
    // A transient provider outage must not erase the remembered login or grant access.
    return NextResponse.next();
  }
}

export async function forgetOperator(value: string | undefined, clear: (name: string) => void) {
  for (const name of [sessionName, rememberName, flowName]) clear(name);
  if (!value) return;
  try {
    const { refresh } = await readRemembered(value);
    await cognito("revoke", { token: refresh });
  } catch {
    // Local sign-out always wins, even when Cognito cannot be reached.
  }
}
