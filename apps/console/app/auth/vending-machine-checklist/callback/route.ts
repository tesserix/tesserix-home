import { createHash, randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { apps } from "@/lib/vending-surveys";
import { flowName as flow, rememberName, rememberOperator, rememberOptions, sessionOptions } from "@/lib/vending-session";
import { cookieOptions, sessionName, vendingPath, verifyVendingToken } from "@/lib/vending-auth";

const base = "https://questionnaire.tesserix.app" + vendingPath;
const redirect = base + "/callback";

export async function GET(request: NextRequest) {
  const domain = process.env.VENDING_GOOGLE_DOMAIN;
  const id = process.env.VENDING_CLIENT_ID;
  const secret = process.env.VENDING_CLIENT_SECRET;
  const failure = NextResponse.redirect(base + "?error=google");
  failure.cookies.set(flow, "", { ...cookieOptions, maxAge: 0 });
  if (!domain || !id || !secret) return failure;
  const params = request.nextUrl.searchParams;
  if (params.get("start") === "1") {
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code", client_id: id, redirect_uri: redirect, state,
      scope: "openid email profile", identity_provider: "Google",
      code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    const app = params.get("app") ?? "";
    const destination = Object.hasOwn(apps, app) ? app : "";
    const response = NextResponse.redirect(domain + "/oauth2/authorize?" + query);
    response.cookies.set(flow, state + "." + verifier + "." + destination, { ...cookieOptions, sameSite: "lax", maxAge: 600 });
    return response;
  }
  const [state, verifier, app] = (request.cookies.get(flow)?.value ?? "").split(".");
  const code = params.get("code");
  if (!code || !state || !verifier || state !== params.get("state")) return failure;
  try {
    const response = await fetch(domain + "/oauth2/token", {
      method: "POST", cache: "no-store",
      headers: { Authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64") },
      body: new URLSearchParams({ grant_type: "authorization_code", client_id: id,
        redirect_uri: redirect, code, code_verifier: verifier }),
    });
    if (!response.ok) return failure;
    const { id_token: token, refresh_token: refresh } = await response.json();
    if (typeof token !== "string" || typeof refresh !== "string" || !refresh) return failure;
    const subject = await verifyVendingToken(token);
    if (!subject) return failure;
    const target = new URL(base);
    if (app && Object.hasOwn(apps, app)) target.searchParams.set("app", app);
    const success = NextResponse.redirect(target);
    success.cookies.set(flow, "", { ...cookieOptions, maxAge: 0 });
    success.cookies.set(sessionName, token, sessionOptions);
    success.cookies.set(rememberName, await rememberOperator(subject, refresh), rememberOptions);
    return success;
  } catch {
    return failure;
  }
}
