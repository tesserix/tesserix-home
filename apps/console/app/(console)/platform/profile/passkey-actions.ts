"use server";

import {
  CognitoIdentityProviderClient,
  CompleteWebAuthnRegistrationCommand,
  DeleteWebAuthnCredentialCommand,
  ListWebAuthnCredentialsCommand,
  StartWebAuthnRegistrationCommand,
  type CompleteWebAuthnRegistrationRequest,
} from "@aws-sdk/client-cognito-identity-provider";
import { CONSOLE_ENTRY_CAPABILITY } from "@tesserix/platform-auth";
import { revalidatePath } from "next/cache";
import { getPlatformApiToken } from "@/lib/auth/platform-token";
import { withCrmWrite } from "@/lib/crm-write";

/**
 * A person's own passkeys, kept by Cognito. Every call uses the session's own
 * Cognito access token, so Cognito itself limits each person to their own
 * passkeys; the browser only runs the WebAuthn prompt on the options passed back.
 */

export interface Passkey {
  readonly id: string;
  readonly name: string;
  /** ISO timestamp. */
  readonly createdAt: string;
  readonly kind: "platform" | "cross-platform" | null;
}

export type PasskeyList = { state: "ok"; passkeys: Passkey[] } | { state: "no-token" } | { state: "unavailable" };
type Credential = NonNullable<CompleteWebAuthnRegistrationRequest["Credential"]>;
type Result<T = object> = ({ ok: true } & T) | { ok: false; message: string };

const PATH = "/platform/profile";
const MAX_CREDENTIAL_BYTES = 16_384;
const NO_TOKEN = "Sign in again to manage passkeys.";
const FAILED = "Passkeys are unavailable right now. Try again shortly.";
/** Cognito's words for a token that is expired, revoked or lacks the self-service scope. */
const TOKEN_REFUSED = new Set(["NotAuthorizedException", "ForbiddenException"]);

export async function listPasskeys(): Promise<PasskeyList> {
  const token = await getPlatformApiToken();
  if (!token) return { state: "no-token" };
  try {
    const res = await cognito().send(new ListWebAuthnCredentialsCommand({ AccessToken: token, MaxResults: 20 }));
    return {
      state: "ok",
      passkeys: (res.Credentials ?? []).map((c) => ({
        id: c.CredentialId ?? "",
        name: c.FriendlyCredentialName || "Passkey",
        createdAt: c.CreatedAt ? new Date(c.CreatedAt).toISOString() : "",
        kind: c.AuthenticatorAttachment === "platform" || c.AuthenticatorAttachment === "cross-platform" ? c.AuthenticatorAttachment : null,
      })),
    };
  } catch (error) {
    if (TOKEN_REFUSED.has(errorName(error))) return { state: "no-token" };
    console.warn("[passkeys] list failed", { name: errorName(error) });
    return { state: "unavailable" };
  }
}

export async function startPasskeyRegistration(): Promise<Result<{ options: string }>> {
  const token = await getPlatformApiToken();
  if (!token) return { ok: false, message: NO_TOKEN };
  try {
    const res = await cognito().send(new StartWebAuthnRegistrationCommand({ AccessToken: token }));
    return { ok: true, options: JSON.stringify(res.CredentialCreationOptions) };
  } catch (error) {
    return refused(error);
  }
}

export async function completePasskeyRegistration(credential: string): Promise<Result> {
  const parsed = parseCredential(credential);
  if (!parsed) return { ok: false, message: "The passkey wasn't saved. Try again." };
  const token = await getPlatformApiToken();
  if (!token) return { ok: false, message: NO_TOKEN };
  const result = await withCrmWrite(
    parsed.id,
    { capability: CONSOLE_ENTRY_CAPABILITY },
    () => cognito().send(new CompleteWebAuthnRegistrationCommand({ AccessToken: token, Credential: parsed.credential })),
    () => ({ action: "auth.passkey.add", summary: { passkeys: 1 } }),
    refused,
  );
  if (!result.ok) return result;
  revalidatePath(PATH);
  return { ok: true };
}

export async function removePasskey(credentialId: string): Promise<Result> {
  if (typeof credentialId !== "string" || !credentialId || credentialId.length > 1024) {
    return { ok: false, message: "That passkey was already removed." };
  }
  const token = await getPlatformApiToken();
  if (!token) return { ok: false, message: NO_TOKEN };
  const result = await withCrmWrite(
    credentialId,
    { capability: CONSOLE_ENTRY_CAPABILITY },
    () => cognito().send(new DeleteWebAuthnCredentialCommand({ AccessToken: token, CredentialId: credentialId })),
    () => ({ action: "auth.passkey.remove", summary: { passkeys: 1 } }),
    (error) =>
      errorName(error) === "ResourceNotFoundException"
        ? { ok: false, message: "That passkey was already removed." }
        : refused(error),
  );
  if (!result.ok) return result;
  revalidatePath(PATH);
  return { ok: true };
}

function cognito(): CognitoIdentityProviderClient {
  // The pool's region, from its issuer: cognito-idp.<region>.amazonaws.com.
  const issuer = process.env.COGNITO_ISSUER;
  return new CognitoIdentityProviderClient(issuer ? { region: new URL(issuer).hostname.split(".")[1] } : {});
}

function parseCredential(raw: unknown): { id: string; credential: Credential } | null {
  if (typeof raw !== "string" || !raw || raw.length > MAX_CREDENTIAL_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const id = (parsed as { id?: unknown }).id;
    return typeof id === "string" ? { id, credential: parsed as Credential } : null;
  } catch {
    return null;
  }
}

function refused(error: unknown): { ok: false; message: string } {
  const name = errorName(error);
  if (TOKEN_REFUSED.has(name)) return { ok: false, message: NO_TOKEN };
  if (name === "LimitExceededException") return { ok: false, message: "You already have the most passkeys allowed (20). Remove one first." };
  if (name === "WebAuthnNotEnabledException" || name === "WebAuthnConfigurationMissingException") {
    return { ok: false, message: "Passkeys aren't switched on for the console yet." };
  }
  if (name === "WebAuthnRelyingPartyMismatchException" || name === "WebAuthnOriginNotAllowedException") {
    return { ok: false, message: "Passkeys work only at console.tesserix.app." };
  }
  if (name === "WebAuthnCredentialNotSupportedException" || name === "WebAuthnChallengeNotFoundException") {
    return { ok: false, message: "The passkey wasn't saved. Try again." };
  }
  console.warn("[passkeys] cognito refused", { name });
  return { ok: false, message: FAILED };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}
