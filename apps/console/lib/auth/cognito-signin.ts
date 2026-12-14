"use server";

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";

import {
  AssociateSoftwareTokenCommand,
  CognitoIdentityProviderClient,
  ConfirmForgotPasswordCommand,
  ForgotPasswordCommand,
  InitiateAuthCommand,
  RespondToAuthChallengeCommand,
  SetUserMFAPreferenceCommand,
  VerifySoftwareTokenCommand,
  type AuthenticationResultType,
  type ChallengeNameType,
} from "@aws-sdk/client-cognito-identity-provider";
import { cookies } from "next/headers";
import { toQR } from "toqr";

import {
  clearTotpFailures,
  recordLoginIdentity,
  recordTotpFailure,
  totpCooldownFor,
  type PendingLogin,
} from "@/lib/db/login-throttle";
import {
  CREDENTIAL_FAILURE,
  RESTART,
  TOTP_FAILURE,
  UNAVAILABLE,
  totpCooldownMessage,
} from "./login-messages";
import { admitCognito, mintSession, secureCookies } from "./mint-session";
import { getOidcConfig, safeReturnPath, type ConsoleOidcConfig } from "./oidc";

/**
 * The console's own sign-in on Cognito (`IDENTITY_PROVIDER=cognito`): server
 * actions driving InitiateAuth / RespondToAuthChallenge, no hosted page.
 *
 * A session is minted ONLY from the AuthenticationResult that answers a TOTP
 * challenge (`SOFTWARE_TOKEN_MFA`, or `MFA_SETUP` after a verified enrolment)
 * or a passkey challenge (`WEB_AUTHN`; the pool requires user verification and
 * counts a verified passkey as MFA), so neither a password alone nor a
 * temporary password can reach the console.
 * The minting itself is `mint-session.ts`, the path `/auth/callback` uses.
 *
 * The Cognito challenge `Session` and the username live only in the flow
 * cookie: AES-256-GCM, httpOnly, SameSite=Strict, `/login`, 3 minutes
 * (Cognito's own session limit), cleared on completion and on any restart.
 */

export type CognitoSignInOutcome =
  | { readonly outcome: "complete"; readonly redirectTo: string }
  | { readonly outcome: "totp" }
  /** WebAuthn request options (JSON) for the browser's passkey prompt. */
  | { readonly outcome: "passkey"; readonly options: string }
  | { readonly outcome: "new-password" }
  | {
      readonly outcome: "mfa-setup";
      /** For manual entry. The QR is drawn here, never by a third party. */
      readonly secret: string;
      /** QR modules as one SVG path over a `size`×`size` grid. */
      readonly qr: { readonly size: number; readonly path: string };
    }
  | { readonly outcome: "reset-code"; readonly message: string }
  | { readonly outcome: "credentials"; readonly message: string }
  | { readonly outcome: "failed" | "restart" | "unavailable"; readonly message: string };

const FLOW_COOKIE = "tx_cognito_flow";
const FLOW_MAX_AGE_SECONDS = 3 * 60;
const NO_ACCESS = "Your account does not have access to the Tesserix console.";
const RESET_SENT = "If that address has an account, a reset code is on its way.";
const RESET_DONE = "Password changed. Sign in with the new one.";
const PASSKEY_FAILED = "That passkey didn't work. Try again, or use your password.";
const MAX_CREDENTIAL_BYTES = 16_384;
const RESET_FAILED = "That code or password didn't work. Check both and try again.";
const PASSWORD_REJECTED = "That password doesn't meet the policy. Try a longer one.";

type Step = "totp" | "new-password" | "mfa-setup" | "passkey";

interface Flow {
  /** Throttle key for this flow; never sent anywhere. */
  readonly id: string;
  readonly step: Step;
  /** Cognito username: USER_ID_FOR_SRP when Cognito gives one. */
  readonly username: string;
  readonly email: string;
  readonly session: string;
  readonly returnTo: string;
  /** ms epoch. Enforced here too, not left to the browser's maxAge. */
  readonly exp: number;
}

// ---------------------------------------------------------------- actions

export async function signInWithPassword(input: {
  email: string;
  password: string;
  returnTo: string;
}): Promise<CognitoSignInOutcome> {
  const config = cognitoConfig();
  if (!config) return unavailable();
  const email = String(input?.email ?? "").trim();
  const password = String(input?.password ?? "");
  if (!email || !password) return { outcome: "failed", message: CREDENTIAL_FAILURE };
  await clearFlow();

  try {
    const res = await cognito(config).send(
      new InitiateAuthCommand({
        AuthFlow: "USER_PASSWORD_AUTH",
        ClientId: config.clientId,
        AuthParameters: {
          USERNAME: email,
          PASSWORD: password,
          SECRET_HASH: secretHash(config, email),
        },
      }),
    );
    const flow = {
      id: randomBytes(16).toString("hex"),
      email,
      username: res.ChallengeParameters?.USER_ID_FOR_SRP ?? email,
      returnTo: safeReturnPath(String(input?.returnTo ?? "")),
    };
    const next = await advance(config, flow, res.ChallengeName, res.Session);
    // After the password passed, from the server's hand: see login-throttle.ts.
    if (next.outcome !== "unavailable") await recordLoginIdentity(throttleKey(flow.id), email);
    return next;
  } catch (error) {
    return failure(error, CREDENTIAL_FAILURE);
  }
}

/**
 * Passkey sign-in, step one. An address with no passkey (or no account) gets
 * decoy options that no authenticator can answer, the same shape Cognito sends
 * for an unknown address, so the button never says whether an account exists.
 */
export async function startPasskeySignIn(input: {
  email: string;
  returnTo: string;
}): Promise<CognitoSignInOutcome> {
  const config = cognitoConfig();
  if (!config) return unavailable();
  const email = String(input?.email ?? "").trim();
  await clearFlow();
  if (!email) return { outcome: "failed", message: CREDENTIAL_FAILURE };

  try {
    const res = await cognito(config).send(
      new InitiateAuthCommand({
        AuthFlow: "USER_AUTH",
        ClientId: config.clientId,
        AuthParameters: { USERNAME: email, PREFERRED_CHALLENGE: "WEB_AUTHN", SECRET_HASH: secretHash(config, email) },
      }),
    );
    const options = res.ChallengeParameters?.CREDENTIAL_REQUEST_OPTIONS;
    if (res.ChallengeName !== "WEB_AUTHN" || !res.Session || !options) return decoyPasskey(config);
    await writeFlow(config, {
      id: randomBytes(16).toString("hex"),
      step: "passkey",
      // The WEB_AUTHN challenge names no user; the address is what Cognito accepts back.
      username: email,
      email,
      session: res.Session,
      returnTo: safeReturnPath(String(input?.returnTo ?? "")),
    });
    return { outcome: "passkey", options };
  } catch (error) {
    if (ENUMERABLE.has(errorName(error))) return decoyPasskey(config);
    return failure(error, CREDENTIAL_FAILURE);
  }
}

/** Passkey sign-in, step two: the browser's signed answer, passed through to Cognito. */
export async function completePasskeySignIn(input: { credential: string }): Promise<CognitoSignInOutcome> {
  const config = cognitoConfig();
  if (!config) return unavailable();
  const flow = await readFlow("passkey");
  if (!flow) return restart();
  const credential = String(input?.credential ?? "");
  if (!isCredentialJson(credential)) return { outcome: "failed", message: PASSKEY_FAILED };

  try {
    const res = await cognito(config).send(
      new RespondToAuthChallengeCommand({
        ClientId: config.clientId,
        ChallengeName: "WEB_AUTHN",
        Session: flow.session,
        ChallengeResponses: {
          USERNAME: flow.username,
          CREDENTIAL: credential,
          SECRET_HASH: secretHash(config, flow.username),
        },
      }),
    );
    if (res.AuthenticationResult) return completeWith(config, flow, res.AuthenticationResult);
    // Cognito asking for more (a code, if passkeys stopped counting as MFA): the usual steps.
    return await advance(config, flow, res.ChallengeName, res.Session);
  } catch (error) {
    return failure(error, RESTART);
  }
}

export async function submitTotpCode(input: { code: string }): Promise<CognitoSignInOutcome> {
  return codeStep("totp", input?.code, async (config, flow, code) => {
    const res = await cognito(config).send(
      new RespondToAuthChallengeCommand({
        ClientId: config.clientId,
        ChallengeName: "SOFTWARE_TOKEN_MFA",
        Session: flow.session,
        ChallengeResponses: {
          USERNAME: flow.username,
          SOFTWARE_TOKEN_MFA_CODE: code,
          SECRET_HASH: secretHash(config, flow.username),
        },
      }),
    );
    return res.AuthenticationResult;
  });
}

export async function submitNewPassword(input: { password: string }): Promise<CognitoSignInOutcome> {
  const config = cognitoConfig();
  if (!config) return unavailable();
  const flow = await readFlow("new-password");
  if (!flow) return restart();
  const password = String(input?.password ?? "");
  if (!password) return { outcome: "failed", message: PASSWORD_REJECTED };

  try {
    const res = await cognito(config).send(
      new RespondToAuthChallengeCommand({
        ClientId: config.clientId,
        ChallengeName: "NEW_PASSWORD_REQUIRED",
        Session: flow.session,
        ChallengeResponses: {
          USERNAME: flow.username,
          NEW_PASSWORD: password,
          SECRET_HASH: secretHash(config, flow.username),
        },
      }),
    );
    return await advance(config, flow, res.ChallengeName, res.Session);
  } catch (error) {
    if (errorName(error) === "InvalidPasswordException") {
      return { outcome: "failed", message: PASSWORD_REJECTED };
    }
    return failure(error, RESTART);
  }
}

export async function submitMfaSetupCode(input: { code: string }): Promise<CognitoSignInOutcome> {
  return codeStep("mfa-setup", input?.code, async (config, flow, code) => {
    const verified = await cognito(config).send(
      new VerifySoftwareTokenCommand({
        Session: flow.session,
        UserCode: code,
        FriendlyDeviceName: "Tesserix Console",
      }),
    );
    if (verified.Status !== "SUCCESS") throw named("CodeMismatchException");
    const res = await cognito(config).send(
      new RespondToAuthChallengeCommand({
        ClientId: config.clientId,
        ChallengeName: "MFA_SETUP",
        Session: verified.Session,
        ChallengeResponses: {
          USERNAME: flow.username,
          SECRET_HASH: secretHash(config, flow.username),
        },
      }),
    );
    const result = res.AuthenticationResult;
    // TOTP enabled AND preferred before any session exists, so the next
    // sign-in is challenged for it. A failure here mints nothing.
    if (result?.AccessToken) {
      await cognito(config).send(
        new SetUserMFAPreferenceCommand({
          AccessToken: result.AccessToken,
          SoftwareTokenMfaSettings: { Enabled: true, PreferredMfa: true },
        }),
      );
    }
    return result;
  });
}

/** Same answer whether or not the address has an account. */
export async function requestPasswordReset(input: { email: string }): Promise<CognitoSignInOutcome> {
  const config = cognitoConfig();
  if (!config) return unavailable();
  const email = String(input?.email ?? "").trim();
  if (!email) return { outcome: "failed", message: RESET_FAILED };
  try {
    await cognito(config).send(
      new ForgotPasswordCommand({
        ClientId: config.clientId,
        Username: email,
        SecretHash: secretHash(config, email),
      }),
    );
  } catch (error) {
    console.warn("[login] cognito forgot-password refused", { name: errorName(error) });
  }
  return { outcome: "reset-code", message: RESET_SENT };
}

/**
 * No flow cookie: an emailed code can take longer than 3 minutes to arrive,
 * and the code itself is the proof (Cognito rate-limits attempts). The email
 * comes from the form, so a sign-in started meanwhile cannot interfere.
 */
export async function confirmPasswordReset(input: {
  email: string;
  code: string;
  password: string;
}): Promise<CognitoSignInOutcome> {
  const config = cognitoConfig();
  if (!config) return unavailable();
  const email = String(input?.email ?? "").trim();
  if (!email) return { outcome: "failed", message: RESET_FAILED };
  try {
    await cognito(config).send(
      new ConfirmForgotPasswordCommand({
        ClientId: config.clientId,
        Username: email,
        SecretHash: secretHash(config, email),
        ConfirmationCode: String(input?.code ?? "").trim(),
        Password: String(input?.password ?? ""),
      }),
    );
  } catch (error) {
    console.warn("[login] cognito reset confirmation refused", { name: errorName(error) });
    return { outcome: "failed", message: RESET_FAILED };
  }
  return { outcome: "credentials", message: RESET_DONE };
}

// ---------------------------------------------------------------- the flow

/** Where a Cognito answer leads. Only `completeWith` ever mints. */
async function advance(
  config: ConsoleOidcConfig,
  flow: Pick<Flow, "id" | "email" | "username" | "returnTo">,
  challenge: ChallengeNameType | string | undefined,
  session: string | undefined,
): Promise<CognitoSignInOutcome> {
  if (challenge && session) {
    if (challenge === "SOFTWARE_TOKEN_MFA") {
      await writeFlow(config, { ...flow, step: "totp", session });
      return { outcome: "totp" };
    }
    if (challenge === "NEW_PASSWORD_REQUIRED") {
      await writeFlow(config, { ...flow, step: "new-password", session });
      return { outcome: "new-password" };
    }
    if (challenge === "MFA_SETUP") {
      const assoc = await cognito(config).send(new AssociateSoftwareTokenCommand({ Session: session }));
      if (!assoc.SecretCode || !assoc.Session) throw new Error("cognito: no TOTP secret");
      await writeFlow(config, { ...flow, step: "mfa-setup", session: assoc.Session });
      const uri =
        `otpauth://totp/Tesserix:${encodeURIComponent(flow.email)}` +
        `?secret=${assoc.SecretCode}&issuer=Tesserix`;
      return { outcome: "mfa-setup", secret: assoc.SecretCode, qr: qrPath(uri) };
    }
  }
  // A password-only result (no TOTP proven) or a challenge this page does not
  // run. The pool requires TOTP, so this is a misconfiguration, not a login.
  console.error("[login] cognito answered with a step the console does not accept", {
    challenge: challenge ?? (session ? "none" : "authentication-result"),
  });
  await clearFlow();
  return unavailable();
}

/** A six-digit code against the flow, under the existing TOTP throttle. */
async function codeStep(
  step: "totp" | "mfa-setup",
  rawCode: unknown,
  respond: (
    config: ConsoleOidcConfig,
    flow: Flow,
    code: string,
  ) => Promise<AuthenticationResultType | undefined>,
): Promise<CognitoSignInOutcome> {
  const config = cognitoConfig();
  if (!config) return unavailable();
  const flow = await readFlow(step);
  if (!flow) return restart();

  const key = throttleKey(flow.id);
  const cooldown = await totpCooldownFor(key);
  if (cooldown) return { outcome: "failed", message: totpCooldownMessage(cooldown.retryAt) };

  const code = String(rawCode ?? "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(code)) return { outcome: "failed", message: TOTP_FAILURE };

  let result: AuthenticationResultType | undefined;
  try {
    result = await respond(config, flow, code);
  } catch (error) {
    const name = errorName(error);
    // Cognito's words for a wrong (or already used) TOTP; keep the cookie for the next code.
    if (WRONG_CODE.has(name)) {
      await recordTotpFailure(key);
      return { outcome: "failed", message: TOTP_FAILURE };
    }
    return failure(error, RESTART);
  }
  await clearTotpFailures(key);
  return completeWith(config, flow, result);
}

async function completeWith(
  config: ConsoleOidcConfig,
  flow: Flow,
  result: AuthenticationResultType | undefined,
): Promise<CognitoSignInOutcome> {
  await clearFlow();
  const tokens = {
    id_token: result?.IdToken,
    access_token: result?.AccessToken,
    refresh_token: result?.RefreshToken,
    expires_in: result?.ExpiresIn,
  };
  const admission = await admitCognito(config, tokens, null, "login");
  if ("refused" in admission) {
    return admission.refused === "no_read"
      ? { outcome: "failed", message: NO_ACCESS }
      : unavailable();
  }
  const minted = await mintSession(config, admission.identity, tokens, "login");
  if (!minted) return unavailable();
  const { name, ...options } = minted.cookie;
  (await cookies()).set(name, minted.token, options);
  return { outcome: "complete", redirectTo: flow.returnTo };
}

// ---------------------------------------------------------------- helpers

function cognitoConfig(): ConsoleOidcConfig | null {
  try {
    const config = getOidcConfig();
    return config.provider === "cognito" ? config : null;
  } catch (error) {
    console.error("[login] cognito config missing", error);
    return null;
  }
}

function cognito(config: ConsoleOidcConfig): CognitoIdentityProviderClient {
  // The pool's own region, from its issuer: cognito-idp.<region>.amazonaws.com.
  return new CognitoIdentityProviderClient({ region: new URL(config.issuer).hostname.split(".")[1] });
}

/** base64(HMAC-SHA256(clientSecret, username + clientId)). */
function secretHash(config: ConsoleOidcConfig, username: string): string {
  return createHmac("sha256", config.clientSecret).update(username + config.clientId).digest("base64");
}

function throttleKey(flowId: string): PendingLogin {
  return { authRequestId: flowId, sessionId: flowId };
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function named(name: string): Error {
  return Object.assign(new Error(name), { name });
}

const WRONG_CODE = new Set([
  "CodeMismatchException",
  "EnableSoftwareTokenMFAException",
  "ExpiredCodeException",
]);

const ENUMERABLE = new Set([
  "NotAuthorizedException",
  "UserNotFoundException",
  "UserNotConfirmedException",
  "PasswordResetRequiredException",
]);

/**
 * At the password step every "who/what is wrong" answer is one message. Past
 * it, NotAuthorizedException means the challenge session expired: restart.
 */
async function failure(error: unknown, credentialMessage: string): Promise<CognitoSignInOutcome> {
  const name = errorName(error);
  console.warn("[login] cognito sign-in step failed", { name });
  if (ENUMERABLE.has(name)) {
    await clearFlow();
    return credentialMessage === CREDENTIAL_FAILURE
      ? { outcome: "failed", message: CREDENTIAL_FAILURE }
      : { outcome: "restart", message: RESTART };
  }
  if (name !== "TooManyRequestsException" && name !== "LimitExceededException") {
    console.error("[login] unexpected cognito failure", error);
  }
  await clearFlow();
  return unavailable();
}

/** A WebAuthn answer is a JSON object of a few KB; anything else never reaches Cognito. */
function isCredentialJson(raw: string): boolean {
  if (!raw || raw.length > MAX_CREDENTIAL_BYTES) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && typeof (parsed as { id?: unknown }).id === "string";
  } catch {
    return false;
  }
}

/** Options no authenticator holds a key for, and no flow cookie: completing restarts. */
function decoyPasskey(config: ConsoleOidcConfig): CognitoSignInOutcome {
  const options = {
    challenge: randomBytes(32).toString("base64url"),
    rpId: new URL(config.redirectUri).hostname,
    timeout: 180_000,
    userVerification: "required",
    allowCredentials: [{ type: "public-key", id: randomBytes(16).toString("base64url") }],
  };
  return { outcome: "passkey", options: JSON.stringify(options) };
}

function unavailable(): CognitoSignInOutcome {
  return { outcome: "unavailable", message: UNAVAILABLE };
}

async function restart(): Promise<CognitoSignInOutcome> {
  await clearFlow();
  return { outcome: "restart", message: RESTART };
}

function qrPath(uri: string): { size: number; path: string } {
  const modules = toQR(uri);
  const size = Math.sqrt(modules.length);
  let path = "";
  modules.forEach((dark, i) => {
    if (dark) path += `M${i % size} ${Math.floor(i / size)}h1v1h-1z`;
  });
  return { size, path };
}

// ---------------------------------------------------------------- the cookie

function flowKey(): Buffer {
  const raw = process.env.SESSION_ENCRYPT_KEY;
  if (!raw) throw new Error("SESSION_ENCRYPT_KEY is not set");
  // Domain-separated from the session JWE, which uses the same secret.
  return createHash("sha256").update(`cognito-flow:${raw}`).digest();
}

async function writeFlow(config: ConsoleOidcConfig, flow: Omit<Flow, "exp">): Promise<void> {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", flowKey(), iv);
  const body = Buffer.concat([
    cipher.update(JSON.stringify({ ...flow, exp: Date.now() + FLOW_MAX_AGE_SECONDS * 1000 })),
    cipher.final(),
  ]);
  (await cookies()).set(FLOW_COOKIE, Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url"), {
    httpOnly: true,
    secure: secureCookies(config),
    sameSite: "strict",
    path: "/login",
    maxAge: FLOW_MAX_AGE_SECONDS,
  });
}

/** The flow, if it is intact, unexpired and at `step`; otherwise nothing. */
async function readFlow(step: Step): Promise<Flow | null> {
  const raw = (await cookies()).get(FLOW_COOKIE)?.value;
  if (!raw) return null;
  try {
    const buf = Buffer.from(raw, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", flowKey(), buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    const flow = JSON.parse(
      Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8"),
    ) as Flow;
    return flow.step === step && flow.exp > Date.now() ? flow : null;
  } catch {
    return null;
  }
}

async function clearFlow(): Promise<void> {
  (await cookies()).delete({ name: FLOW_COOKIE, path: "/login" });
}
