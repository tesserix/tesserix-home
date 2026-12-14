import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The console's own Cognito sign-in. Cognito is mocked at the SDK boundary;
 * the session-minting path (verification, admission on `read`, cookie, token
 * store) is the real shared one, with only the JWT verifiers, signer and store
 * write stubbed.
 */

type Input = Record<string, unknown>;
const send = vi.hoisted(() => vi.fn());
vi.mock("@aws-sdk/client-cognito-identity-provider", () => {
  const command = (name: string) =>
    class {
      readonly name = name;
      constructor(readonly input: Input) {}
    };
  return {
    CognitoIdentityProviderClient: class {
      send = send;
    },
    InitiateAuthCommand: command("InitiateAuth"),
    RespondToAuthChallengeCommand: command("RespondToAuthChallenge"),
    AssociateSoftwareTokenCommand: command("AssociateSoftwareToken"),
    VerifySoftwareTokenCommand: command("VerifySoftwareToken"),
    SetUserMFAPreferenceCommand: command("SetUserMFAPreference"),
    ForgotPasswordCommand: command("ForgotPassword"),
    ConfirmForgotPasswordCommand: command("ConfirmForgotPassword"),
  };
});

const state = vi.hoisted(() => ({
  claims: null as null | Record<string, unknown>,
  capabilities: ["read", "crm"] as string[],
  idNonce: undefined as unknown,
  saved: 0,
}));
vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tesserix/platform-auth")>()),
  verifyCognitoIdToken: async (_t: string, _c: unknown, nonce: unknown) => {
    state.idNonce = nonce;
    return { sub: "staff-1", email: "new.staff@tesserix.app" };
  },
  verifyCognitoAccessToken: async () => state.capabilities,
  signSession: async (claims: Record<string, unknown>) => {
    state.claims = claims;
    return "session-token";
  },
}));
vi.mock("@/lib/auth/operator-token-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/operator-token-store")>()),
  saveTokens: async () => void state.saved++,
}));

const throttle = vi.hoisted(() => ({
  recordLoginIdentity: vi.fn(async () => {}),
  totpCooldownFor: vi.fn(async () => null as null | { retryAt: Date }),
  recordTotpFailure: vi.fn(async () => {}),
  clearTotpFailures: vi.fn(async () => {}),
}));
vi.mock("@/lib/db/login-throttle", () => throttle);

interface Cookie {
  value: string;
  options?: Record<string, unknown>;
}
const jar = vi.hoisted(() => new Map<string, Cookie>());
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)!.value } : undefined),
    set: (name: string, value: string, options?: Record<string, unknown>) =>
      void jar.set(name, { value, options }),
    delete: (arg: string | { name: string }) => void jar.delete(typeof arg === "string" ? arg : arg.name),
  }),
}));

const signin = await import("./cognito-signin");

const CLIENT_ID = "cid";
const CLIENT_SECRET = "csecret";
const FLOW = "tx_cognito_flow";
const CREDENTIAL_FAILURE = "That username and password don't match.";
const TOKENS = { IdToken: "id", AccessToken: "access", RefreshToken: "refresh", ExpiresIn: 900 };

const hash = (username: string) =>
  createHmac("sha256", CLIENT_SECRET).update(username + CLIENT_ID).digest("base64");
const named = (name: string, message = name) => Object.assign(new Error(message), { name });
const calls = () => send.mock.calls.map(([c]) => c as { name: string; input: Input });
const call = (name: string) => calls().filter((c) => c.name === name);

/** Cognito's answers, keyed by operation. */
let cognito: Record<string, (input: Input) => unknown>;

beforeEach(() => {
  jar.clear();
  send.mockReset();
  send.mockImplementation(async (c: { name: string; input: Input }) => {
    const handler = cognito[c.name];
    if (!handler) throw new Error(`unexpected ${c.name}`);
    return handler(c.input);
  });
  state.claims = null;
  state.capabilities = ["read", "crm"];
  state.saved = 0;
  vi.stubEnv("IDENTITY_PROVIDER", "cognito");
  vi.stubEnv("COGNITO_ISSUER", "https://cognito-idp.ap-south-1.amazonaws.com/pool");
  vi.stubEnv("COGNITO_DOMAIN", "https://staff.auth.ap-south-1.amazoncognito.com");
  vi.stubEnv("COGNITO_CLIENT_ID", CLIENT_ID);
  vi.stubEnv("COGNITO_CLIENT_SECRET", CLIENT_SECRET);
  vi.stubEnv("COGNITO_REDIRECT_URI", "https://console.tesserix.app/auth/callback");
  vi.stubEnv("SESSION_ENCRYPT_KEY", "k".repeat(32));
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  cognito = {
    InitiateAuth: () => ({
      ChallengeName: "SOFTWARE_TOKEN_MFA",
      Session: "cognito-challenge-session",
      ChallengeParameters: { USER_ID_FOR_SRP: "user-uuid" },
    }),
    RespondToAuthChallenge: () => ({ AuthenticationResult: TOKENS }),
  };
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("password then authenticator code", () => {
  it("mints the session only after the code, through the shared path", async () => {
    const first = await signin.signInWithPassword({
      email: " Ops@Tesserix.app ",
      password: "pw",
      returnTo: "/platform/crm",
    });

    expect(first).toEqual({ outcome: "totp" });
    const [init] = call("InitiateAuth");
    expect(init.input).toEqual({
      AuthFlow: "USER_PASSWORD_AUTH",
      ClientId: CLIENT_ID,
      AuthParameters: { USERNAME: "Ops@Tesserix.app", PASSWORD: "pw", SECRET_HASH: hash("Ops@Tesserix.app") },
    });
    // Nothing minted at the password step.
    expect(state.claims).toBeNull();
    expect(jar.has("tx_session")).toBe(false);
    expect(throttle.recordLoginIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ authRequestId: expect.any(String) }),
      "Ops@Tesserix.app",
    );

    const done = await signin.submitTotpCode({ code: "123 456" });

    expect(done).toEqual({ outcome: "complete", redirectTo: "/platform/crm" });
    const [respond] = call("RespondToAuthChallenge");
    expect(respond.input).toEqual({
      ClientId: CLIENT_ID,
      ChallengeName: "SOFTWARE_TOKEN_MFA",
      Session: "cognito-challenge-session",
      ChallengeResponses: {
        USERNAME: "user-uuid",
        SOFTWARE_TOKEN_MFA_CODE: "123456",
        SECRET_HASH: hash("user-uuid"),
      },
    });
    expect(state.claims).toMatchObject({ sub: "staff-1", roles: ["read", "crm"] });
    expect(state.idNonce).toBeNull();
    expect(state.saved).toBe(1);
    expect(jar.get("tx_session")).toMatchObject({
      value: "session-token",
      options: expect.objectContaining({ httpOnly: true, secure: true, path: "/" }),
    });
    expect(jar.has(FLOW)).toBe(false);
    expect(throttle.clearTotpFailures).toHaveBeenCalled();
  });

  it("keeps the challenge in an encrypted, strict, 3-minute cookie and nowhere else", async () => {
    const outcome = await signin.signInWithPassword({ email: "ops@tesserix.app", password: "pw", returnTo: "/" });

    expect(JSON.stringify(outcome)).not.toContain("cognito-challenge-session");
    const flow = jar.get(FLOW)!;
    expect(flow.value).not.toContain("cognito-challenge-session");
    expect(flow.value).not.toContain("user-uuid");
    expect(flow.value).not.toContain("ops@");
    expect(flow.options).toMatchObject({ httpOnly: true, sameSite: "strict", maxAge: 180, path: "/login", secure: true });

    // Tampered: treated as absent.
    jar.set(FLOW, { value: `${flow.value.slice(0, -2)}xx` });
    await expect(signin.submitTotpCode({ code: "123456" })).resolves.toMatchObject({ outcome: "restart" });
    expect(call("RespondToAuthChallenge")).toHaveLength(0);
  });

  it("refuses a challenge cookie past its 3 minutes even if the browser kept it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await signin.signInWithPassword({ email: "ops@tesserix.app", password: "pw", returnTo: "/" });
    vi.setSystemTime(Date.now() + 181_000);

    await expect(signin.submitTotpCode({ code: "123456" })).resolves.toMatchObject({ outcome: "restart" });
    expect(call("RespondToAuthChallenge")).toHaveLength(0);
    expect(state.claims).toBeNull();
  });

  it("restarts when Cognito says the challenge session expired, and clears the cookie", async () => {
    await signin.signInWithPassword({ email: "ops@tesserix.app", password: "pw", returnTo: "/" });
    cognito.RespondToAuthChallenge = () => {
      throw named("NotAuthorizedException", "Invalid session for the user, session is expired.");
    };

    await expect(signin.submitTotpCode({ code: "123456" })).resolves.toMatchObject({ outcome: "restart" });
    expect(jar.has(FLOW)).toBe(false);
    expect(state.claims).toBeNull();
  });

  it("counts a rejected code, keeps the cookie for the next one", async () => {
    await signin.signInWithPassword({ email: "ops@tesserix.app", password: "pw", returnTo: "/" });
    cognito.RespondToAuthChallenge = () => {
      throw named("CodeMismatchException");
    };

    const out = await signin.submitTotpCode({ code: "000000" });

    expect(out).toMatchObject({ outcome: "failed" });
    expect(throttle.recordTotpFailure).toHaveBeenCalled();
    expect(jar.has(FLOW)).toBe(true);
    expect(state.claims).toBeNull();
  });

  it("declines to forward a code during a throttle cooldown", async () => {
    await signin.signInWithPassword({ email: "ops@tesserix.app", password: "pw", returnTo: "/" });
    throttle.totpCooldownFor.mockResolvedValueOnce({ retryAt: new Date(Date.now() + 60_000) });

    const out = await signin.submitTotpCode({ code: "123456" });

    expect(out).toMatchObject({ outcome: "failed", message: expect.stringContaining("wasn't sent") });
    expect(call("RespondToAuthChallenge")).toHaveLength(0);
  });

  it("refuses a user without read: no session, no tokens stored", async () => {
    state.capabilities = ["crm"];
    await signin.signInWithPassword({ email: "ops@tesserix.app", password: "pw", returnTo: "/" });

    const out = await signin.submitTotpCode({ code: "123456" });

    expect(out).toMatchObject({ outcome: "failed", message: expect.stringContaining("does not have access") });
    expect(state.claims).toBeNull();
    expect(state.saved).toBe(0);
    expect(jar.has("tx_session")).toBe(false);
    expect(jar.has(FLOW)).toBe(false);
  });

  it("refuses a step the cookie is not at", async () => {
    await signin.signInWithPassword({ email: "ops@tesserix.app", password: "pw", returnTo: "/" });
    await expect(signin.submitNewPassword({ password: "N3w-password!!" })).resolves.toMatchObject({
      outcome: "restart",
    });
    expect(call("RespondToAuthChallenge")).toHaveLength(0);
  });
});

describe("first sign-in: temporary password, new password, TOTP enrolment", () => {
  beforeEach(() => {
    cognito.InitiateAuth = () => ({
      ChallengeName: "NEW_PASSWORD_REQUIRED",
      Session: "cognito-challenge-session",
      ChallengeParameters: { USER_ID_FOR_SRP: "user-uuid" },
    });
    cognito.RespondToAuthChallenge = (input) =>
      input.ChallengeName === "NEW_PASSWORD_REQUIRED"
        ? { ChallengeName: "MFA_SETUP", Session: "S2" }
        : { AuthenticationResult: TOKENS };
    cognito.AssociateSoftwareToken = () => ({ SecretCode: "JBSWY3DPEHPK3PXP", Session: "S3" });
    cognito.VerifySoftwareToken = () => ({ Status: "SUCCESS", Session: "S4" });
    cognito.SetUserMFAPreference = () => ({});
  });

  it("needs both the new password and a verified TOTP before a session exists", async () => {
    expect(
      await signin.signInWithPassword({ email: "new@tesserix.app", password: "pw", returnTo: "/" }),
    ).toEqual({ outcome: "new-password" });

    const setup = await signin.submitNewPassword({ password: "N3w-password!!" });
    expect(call("RespondToAuthChallenge")[0].input).toEqual({
      ClientId: CLIENT_ID,
      ChallengeName: "NEW_PASSWORD_REQUIRED",
      Session: "cognito-challenge-session",
      ChallengeResponses: { USERNAME: "user-uuid", NEW_PASSWORD: "N3w-password!!", SECRET_HASH: hash("user-uuid") },
    });
    expect(call("AssociateSoftwareToken")[0].input).toEqual({ Session: "S2" });
    expect(setup).toMatchObject({ outcome: "mfa-setup", secret: "JBSWY3DPEHPK3PXP" });
    if (setup.outcome !== "mfa-setup") throw new Error("unreachable");
    expect(setup.qr.size).toBeGreaterThan(20);
    expect(setup.qr.path).toMatch(/^M\d/);
    expect(JSON.stringify(setup)).not.toContain("S3");
    expect(state.claims).toBeNull();

    const done = await signin.submitMfaSetupCode({ code: "654321" });

    expect(call("VerifySoftwareToken")[0].input).toMatchObject({ Session: "S3", UserCode: "654321" });
    expect(call("RespondToAuthChallenge")[1].input).toEqual({
      ClientId: CLIENT_ID,
      ChallengeName: "MFA_SETUP",
      Session: "S4",
      ChallengeResponses: { USERNAME: "user-uuid", SECRET_HASH: hash("user-uuid") },
    });
    expect(call("SetUserMFAPreference")[0].input).toEqual({
      AccessToken: "access",
      SoftwareTokenMfaSettings: { Enabled: true, PreferredMfa: true },
    });
    expect(done).toEqual({ outcome: "complete", redirectTo: "/" });
    expect(state.claims).toMatchObject({ sub: "staff-1" });
    expect(jar.has(FLOW)).toBe(false);
    // Preference set before the session is minted.
    const order = calls().map((c) => c.name);
    expect(order.at(-1)).toBe("SetUserMFAPreference");
  });

  it("mints nothing when the MFA preference cannot be saved", async () => {
    cognito.SetUserMFAPreference = () => {
      throw named("InternalErrorException");
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    await signin.signInWithPassword({ email: "new@tesserix.app", password: "pw", returnTo: "/" });
    await signin.submitNewPassword({ password: "N3w-password!!" });

    await expect(signin.submitMfaSetupCode({ code: "654321" })).resolves.toMatchObject({ outcome: "unavailable" });
    expect(state.claims).toBeNull();
  });

  it("never mints from a password-only result (no TOTP proven)", async () => {
    cognito.RespondToAuthChallenge = () => ({ AuthenticationResult: TOKENS });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await signin.signInWithPassword({ email: "new@tesserix.app", password: "pw", returnTo: "/" });

    await expect(signin.submitNewPassword({ password: "N3w-password!!" })).resolves.toMatchObject({
      outcome: "unavailable",
    });
    expect(state.claims).toBeNull();
  });

  it("a rejected setup code keeps the enrolment open", async () => {
    cognito.VerifySoftwareToken = () => {
      throw named("EnableSoftwareTokenMFAException");
    };
    await signin.signInWithPassword({ email: "new@tesserix.app", password: "pw", returnTo: "/" });
    await signin.submitNewPassword({ password: "N3w-password!!" });

    await expect(signin.submitMfaSetupCode({ code: "000000" })).resolves.toMatchObject({ outcome: "failed" });
    expect(jar.has(FLOW)).toBe(true);
    expect(state.claims).toBeNull();
  });
});

describe("no enumeration", () => {
  it.each(["NotAuthorizedException", "UserNotFoundException", "UserNotConfirmedException", "PasswordResetRequiredException"])(
    "%s reads exactly like a wrong password",
    async (name) => {
      cognito.InitiateAuth = () => {
        throw named(name, "detail that must not leak");
      };
      const out = await signin.signInWithPassword({ email: "who@tesserix.app", password: "pw", returnTo: "/" });
      expect(out).toEqual({ outcome: "failed", message: CREDENTIAL_FAILURE });
      expect(jar.has(FLOW)).toBe(false);
    },
  );

  it("never mints from a direct AuthenticationResult (no TOTP proven)", async () => {
    cognito.InitiateAuth = () => ({ AuthenticationResult: TOKENS });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      signin.signInWithPassword({ email: "ops@tesserix.app", password: "pw", returnTo: "/" }),
    ).resolves.toMatchObject({ outcome: "unavailable" });
    expect(state.claims).toBeNull();
  });
});

describe("forgot password", () => {
  beforeEach(() => {
    cognito.ForgotPassword = () => ({});
    cognito.ConfirmForgotPassword = () => ({});
  });

  it("sends a code, then resets with no flow cookie involved", async () => {
    const sent = await signin.requestPasswordReset({ email: " ops@tesserix.app " });
    expect(sent).toMatchObject({ outcome: "reset-code" });
    expect(call("ForgotPassword")[0].input).toEqual({
      ClientId: CLIENT_ID,
      Username: "ops@tesserix.app",
      SecretHash: hash("ops@tesserix.app"),
    });
    expect(jar.has(FLOW)).toBe(false);

    const done = await signin.confirmPasswordReset({
      email: "ops@tesserix.app",
      code: "112233",
      password: "N3w-password!!",
    });
    expect(call("ConfirmForgotPassword")[0].input).toEqual({
      ClientId: CLIENT_ID,
      Username: "ops@tesserix.app",
      SecretHash: hash("ops@tesserix.app"),
      ConfirmationCode: "112233",
      Password: "N3w-password!!",
    });
    expect(done).toMatchObject({ outcome: "credentials" });
    expect(state.claims).toBeNull();
  });

  it("still confirms long after 3 minutes, and after a sign-in started in between", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await signin.requestPasswordReset({ email: "ops@tesserix.app" });
    await signin.signInWithPassword({ email: "other@tesserix.app", password: "pw", returnTo: "/" });
    vi.setSystemTime(Date.now() + 181_000);

    await expect(
      signin.confirmPasswordReset({ email: "ops@tesserix.app", code: "112233", password: "N3w-password!!" }),
    ).resolves.toMatchObject({ outcome: "credentials" });
    expect(call("ConfirmForgotPassword")[0].input).toMatchObject({ Username: "ops@tesserix.app" });
  });

  it("answers the same for an unknown address, and one generic error for a wrong code", async () => {
    cognito.ForgotPassword = () => {
      throw named("UserNotFoundException");
    };
    cognito.ConfirmForgotPassword = () => {
      throw named("CodeMismatchException", "detail that must not leak");
    };
    const sent = await signin.requestPasswordReset({ email: "nobody@tesserix.app" });
    expect(sent).toMatchObject({ outcome: "reset-code" });
    const out = await signin.confirmPasswordReset({ email: "nobody@tesserix.app", code: "1", password: "x" });
    expect(out).toEqual({
      outcome: "failed",
      message: "That code or password didn't work. Check both and try again.",
    });
  });
});

describe("passkey sign-in", () => {
  const OPTIONS = JSON.stringify({ challenge: "c2lnbi1pbg", rpId: "console.tesserix.app", allowCredentials: [{ type: "public-key", id: "Y3JlZA" }] });
  const CREDENTIAL = JSON.stringify({ id: "Y3JlZA", rawId: "Y3JlZA", type: "public-key", response: { signature: "c2ln" } });
  const passkeyChallenge = () => ({
    ChallengeName: "WEB_AUTHN",
    Session: "passkey-session",
    ChallengeParameters: { CREDENTIAL_REQUEST_OPTIONS: OPTIONS },
  });

  it("asks Cognito for a passkey challenge and hands the options to the browser", async () => {
    cognito.InitiateAuth = passkeyChallenge;
    const out = await signin.startPasskeySignIn({ email: " ops@tesserix.app ", returnTo: "/platform/crm" });
    expect(out).toEqual({ outcome: "passkey", options: OPTIONS });
    expect(call("InitiateAuth")[0].input).toEqual({
      AuthFlow: "USER_AUTH",
      ClientId: CLIENT_ID,
      AuthParameters: { USERNAME: "ops@tesserix.app", PREFERRED_CHALLENGE: "WEB_AUTHN", SECRET_HASH: hash("ops@tesserix.app") },
    });
    expect(jar.get(FLOW)?.options).toMatchObject({ httpOnly: true, sameSite: "strict", path: "/login" });
  });

  it("mints a session from the passkey answer alone, with no code step", async () => {
    cognito.InitiateAuth = passkeyChallenge;
    await signin.startPasskeySignIn({ email: "ops@tesserix.app", returnTo: "/platform/crm" });
    const out = await signin.completePasskeySignIn({ credential: CREDENTIAL });
    expect(out).toEqual({ outcome: "complete", redirectTo: "/platform/crm" });
    expect(call("RespondToAuthChallenge")[0].input).toEqual({
      ClientId: CLIENT_ID,
      ChallengeName: "WEB_AUTHN",
      Session: "passkey-session",
      ChallengeResponses: { USERNAME: "ops@tesserix.app", CREDENTIAL, SECRET_HASH: hash("ops@tesserix.app") },
    });
    expect(state.claims).not.toBeNull();
    expect(jar.has(FLOW)).toBe(false);
  });

  it("falls back to the authenticator code if Cognito still asks for one", async () => {
    cognito.InitiateAuth = passkeyChallenge;
    cognito.RespondToAuthChallenge = () => ({ ChallengeName: "SOFTWARE_TOKEN_MFA", Session: "totp-session" });
    await signin.startPasskeySignIn({ email: "ops@tesserix.app", returnTo: "/" });
    await expect(signin.completePasskeySignIn({ credential: CREDENTIAL })).resolves.toEqual({ outcome: "totp" });
    expect(state.claims).toBeNull();
  });

  const NO_PASSKEY = { outcome: "failed", message: "No passkey sign-in for that address. Use your password and code." };

  it("passes Cognito's other answers on as one neutral message, with no flow left behind", async () => {
    const answers: Array<() => unknown> = [
      () => ({ ChallengeName: "SELECT_CHALLENGE", Session: "s", AvailableChallenges: ["PASSWORD", "PASSWORD_SRP"] }),
      () => ({ ChallengeName: "PASSWORD", Session: "s" }),
      () => {
        throw named("PasswordResetRequiredException");
      },
      () => {
        throw named("UserNotFoundException");
      },
    ];
    for (const answer of answers) {
      cognito.InitiateAuth = answer;
      await expect(signin.startPasskeySignIn({ email: "x@tesserix.app", returnTo: "/" })).resolves.toEqual(NO_PASSKEY);
      expect(jar.has(FLOW)).toBe(false);
    }
  });

  it("clears an earlier flow when the next start has no passkey", async () => {
    cognito.InitiateAuth = passkeyChallenge;
    await signin.startPasskeySignIn({ email: "ops@tesserix.app", returnTo: "/" });
    cognito.InitiateAuth = () => ({ ChallengeName: "SELECT_CHALLENGE", Session: "s" });
    await signin.startPasskeySignIn({ email: "x@tesserix.app", returnTo: "/" });
    await expect(signin.completePasskeySignIn({ credential: CREDENTIAL })).resolves.toMatchObject({ outcome: "restart" });
  });

  it("is unavailable, not misleading, when Cognito fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    cognito.InitiateAuth = () => {
      throw named("InternalErrorException");
    };
    await expect(signin.startPasskeySignIn({ email: "x@tesserix.app", returnTo: "/" })).resolves.toMatchObject({
      outcome: "unavailable",
    });
  });

  it("refuses a malformed or oversized credential without calling Cognito", async () => {
    cognito.InitiateAuth = passkeyChallenge;
    await signin.startPasskeySignIn({ email: "ops@tesserix.app", returnTo: "/" });
    for (const credential of ["not json", "[]", JSON.stringify({ id: "x", pad: "a".repeat(40_000) })]) {
      await expect(signin.completePasskeySignIn({ credential })).resolves.toMatchObject({ outcome: "failed" });
    }
    expect(call("RespondToAuthChallenge")).toHaveLength(0);
  });

  it("restarts when Cognito rejects the passkey or the flow expired", async () => {
    cognito.InitiateAuth = passkeyChallenge;
    cognito.RespondToAuthChallenge = () => {
      throw named("NotAuthorizedException");
    };
    await signin.startPasskeySignIn({ email: "ops@tesserix.app", returnTo: "/" });
    await expect(signin.completePasskeySignIn({ credential: CREDENTIAL })).resolves.toMatchObject({ outcome: "restart" });
    await expect(signin.completePasskeySignIn({ credential: CREDENTIAL })).resolves.toMatchObject({ outcome: "restart" });
  });

  it("does not accept a password flow's cookie as a passkey flow", async () => {
    await signin.signInWithPassword({ email: "ops@tesserix.app", password: "pw", returnTo: "/" });
    await expect(signin.completePasskeySignIn({ credential: CREDENTIAL })).resolves.toMatchObject({ outcome: "restart" });
  });
});
