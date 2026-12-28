"use server";

import { createHmac } from "node:crypto";
import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import {
  CognitoIdentityProviderClient, InitiateAuthCommand, RespondToAuthChallengeCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { saveChecklist, reserveCode, recordSurvey } from "@/lib/db/vending";
import { checklistSchema, type Checklist } from "@/lib/vending";
import { surveySchema } from "@/lib/vending-surveys";
import {
  cookieOptions, operators, sessionName, vendingPath, vendingUser, verifyVendingToken,
} from "@/lib/vending-auth";

const flowName = "__Secure-vending-flow";
const client = new CognitoIdentityProviderClient({ maxAttempts: 1 });

export async function signIn(form: FormData) {
  const email = String(form.get("email")).trim().toLowerCase();
  const code = String(form.get("code") ?? "").trim();
  const jar = await cookies();
  const ClientId = process.env.VENDING_CLIENT_ID;
  const secret = process.env.VENDING_CLIENT_SECRET;
  if (!ClientId || !secret) return "Sign-in is unavailable. Try again later.";
  const hash = (user: string) => createHmac("sha256", secret).update(user + ClientId).digest("base64");
  const sent = "If this address has access, a code will arrive shortly. Wait a minute before resending.";
  const failed = "Could not sign in. Check the code or request a new one.";
  try {
    if (!code) {
      if (!operators.includes(email) || !await reserveCode(operators.indexOf(email))) return sent;
      const result = await client.send(new InitiateAuthCommand({
        ClientId, AuthFlow: "USER_AUTH",
        AuthParameters: { USERNAME: email, SECRET_HASH: hash(email), PREFERRED_CHALLENGE: "EMAIL_OTP" },
      }));
      if (result.ChallengeName !== "EMAIL_OTP" || !result.Session) return failed;
      const user = result.ChallengeParameters?.USER_ID_FOR_SRP ?? email;
      jar.set(flowName, JSON.stringify([email, user, result.Session]), { ...cookieOptions, maxAge: 300 });
      return sent;
    }
    const [address, user, Session] = JSON.parse(jar.get(flowName)?.value ?? "[]");
    if (!operators.includes(email) || address !== email || typeof user !== "string" ||
        typeof Session !== "string" || !/^\d{6,8}$/.test(code)) return failed;
    const result = await client.send(new RespondToAuthChallengeCommand({
      ClientId, ChallengeName: "EMAIL_OTP", Session,
      ChallengeResponses: { USERNAME: user, SECRET_HASH: hash(user), EMAIL_OTP_CODE: code },
    }));
    const token = result.AuthenticationResult?.IdToken;
    if (!token || !await verifyVendingToken(token)) return failed;
    jar.set(sessionName, token, { ...cookieOptions, maxAge: 3600 });
    jar.set(flowName, "", { ...cookieOptions, maxAge: 0 });
    revalidatePath(vendingPath);
    return "";
  } catch {
    return code ? failed : "Could not send a code. Try again later.";
  }
}

export async function signOut() {
  const jar = await cookies();
  for (const name of [sessionName, flowName]) jar.set(name, "", { ...cookieOptions, maxAge: 0 });
  revalidatePath(vendingPath);
}

export async function saveAction(input: Checklist) {
  const actor = await vendingUser();
  if (!actor) return { ok: false as const, message: "Session expired. Sign in again in another tab, then retry." };
  const parsed = checklistSchema.safeParse(input);
  if (!parsed.success) return { ok: false as const, message: parsed.error.issues[0].message };
  try {
    const saved = await saveChecklist(parsed.data, actor);
    if (!saved) return { ok: false as const, message: input.revision
      ? "Someone changed this checklist. Copy your edits, then reload to see the latest version."
      : "This customer and site already exist. Open the saved checklist or use another location." };
    revalidatePath(vendingPath);
    return { ok: true as const, value: saved };
  } catch {
    return { ok: false as const, message: "Could not save. Check the site name is unique and retry." };
  }
}

export async function submitSurvey(input: unknown) {
  const actor = await vendingUser();
  if (!actor) return { ok: false, message: "Please sign in again before saving." };
  const parsed = surveySchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0].message };
  try {
    if (!await recordSurvey(parsed.data, actor)) return { ok: false, message: "This response was already recorded. Reload before adding another." };
    revalidatePath(vendingPath);
    return { ok: true, message: "Response recorded." };
  } catch {
    return { ok: false, message: "Could not save the response. Please retry." };
  }
}
