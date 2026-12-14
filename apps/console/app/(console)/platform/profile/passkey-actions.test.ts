import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
    ListWebAuthnCredentialsCommand: command("List"),
    StartWebAuthnRegistrationCommand: command("Start"),
    CompleteWebAuthnRegistrationCommand: command("Complete"),
    DeleteWebAuthnCredentialCommand: command("Delete"),
  };
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@tesserix/platform-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tesserix/platform-auth")>()),
  getCurrentSession: vi.fn(),
}));
vi.mock("@/lib/auth/platform-token", () => ({ getPlatformApiToken: vi.fn() }));
vi.mock("@/lib/db/tesserix", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/tesserix")>()),
  tesserixQuery: vi.fn(),
  isDatabaseConfigured: vi.fn(),
}));

import { getCurrentSession } from "@tesserix/platform-auth";
import { getPlatformApiToken } from "@/lib/auth/platform-token";
import { isDatabaseConfigured, tesserixQuery } from "@/lib/db/tesserix";
import {
  completePasskeyRegistration,
  listPasskeys,
  removePasskey,
  startPasskeyRegistration,
} from "./passkey-actions";

const named = (name: string) => Object.assign(new Error(name), { name });
const calls = (name: string) => send.mock.calls.map(([c]) => c as { name: string; input: Input }).filter((c) => c.name === name);
const auditActions = () =>
  vi.mocked(tesserixQuery).mock.calls
    .filter(([sql]) => String(sql).includes("console_audit_log"))
    .map(([, params]) => (params as unknown[]).find((p) => typeof p === "string" && p.startsWith("auth.passkey.")));
const CREDENTIAL = JSON.stringify({ id: "Y3JlZA", rawId: "Y3JlZA", type: "public-key", response: {} });

beforeEach(() => {
  vi.clearAllMocks();
  send.mockReset();
  vi.stubEnv("COGNITO_ISSUER", "https://cognito-idp.ap-south-1.amazonaws.com/pool");
  vi.mocked(getCurrentSession).mockResolvedValue({ sub: "sub-ops", email: "ops@tesserix.app", roles: ["read"], iat: 0, exp: 0 } as never);
  vi.mocked(getPlatformApiToken).mockResolvedValue("access-token");
  vi.mocked(isDatabaseConfigured).mockReturnValue(true);
  vi.mocked(tesserixQuery).mockResolvedValue([]);
});

afterEach(() => vi.unstubAllEnvs());

describe("listing passkeys", () => {
  it("maps Cognito's credentials for the page", async () => {
    send.mockResolvedValue({
      Credentials: [
        { CredentialId: "c1", FriendlyCredentialName: "iCloud Keychain", CreatedAt: new Date("2026-12-15T10:00:00Z"), AuthenticatorAttachment: "platform" },
        { CredentialId: "c2", CreatedAt: new Date("2026-12-14T10:00:00Z") },
      ],
    });
    await expect(listPasskeys()).resolves.toEqual({
      state: "ok",
      passkeys: [
        { id: "c1", name: "iCloud Keychain", createdAt: "2026-12-15T10:00:00.000Z", kind: "platform" },
        { id: "c2", name: "Passkey", createdAt: "2026-12-14T10:00:00.000Z", kind: null },
      ],
    });
    expect(calls("List")[0].input).toMatchObject({ AccessToken: "access-token" });
  });

  it("says when there is no usable token, rather than failing", async () => {
    vi.mocked(getPlatformApiToken).mockResolvedValue(null);
    await expect(listPasskeys()).resolves.toEqual({ state: "no-token" });
    expect(send).not.toHaveBeenCalled();
    vi.mocked(getPlatformApiToken).mockResolvedValue("access-token");
    send.mockRejectedValue(named("NotAuthorizedException"));
    await expect(listPasskeys()).resolves.toEqual({ state: "no-token" });
    send.mockRejectedValue(named("InternalErrorException"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(listPasskeys()).resolves.toEqual({ state: "unavailable" });
  });
});

describe("adding a passkey", () => {
  it("hands Cognito's creation options to the browser", async () => {
    send.mockResolvedValue({ CredentialCreationOptions: { challenge: "abc", rp: { id: "console.tesserix.app" } } });
    await expect(startPasskeyRegistration()).resolves.toEqual({
      ok: true,
      options: JSON.stringify({ challenge: "abc", rp: { id: "console.tesserix.app" } }),
    });
  });

  it("passes the browser's credential through and records it", async () => {
    send.mockResolvedValue({});
    await expect(completePasskeyRegistration(CREDENTIAL)).resolves.toEqual({ ok: true });
    expect(calls("Complete")[0].input).toEqual({ AccessToken: "access-token", Credential: JSON.parse(CREDENTIAL) });
    expect(auditActions()).toContain("auth.passkey.add");
  });

  it("refuses a malformed credential without calling Cognito", async () => {
    await expect(completePasskeyRegistration("nope")).resolves.toMatchObject({ ok: false });
    expect(send).not.toHaveBeenCalled();
  });

  it("asks for a fresh sign-in when there is no token", async () => {
    vi.mocked(getPlatformApiToken).mockResolvedValue(null);
    await expect(startPasskeyRegistration()).resolves.toEqual({ ok: false, message: "Sign in again to manage passkeys." });
  });
});

describe("removing a passkey", () => {
  it("deletes it with the person's own token and records it", async () => {
    send.mockResolvedValue({});
    await expect(removePasskey("c1")).resolves.toEqual({ ok: true });
    expect(calls("Delete")[0].input).toEqual({ AccessToken: "access-token", CredentialId: "c1" });
    expect(auditActions()).toContain("auth.passkey.remove");
  });

  it("says so when the passkey is already gone", async () => {
    send.mockRejectedValue(named("ResourceNotFoundException"));
    await expect(removePasskey("c9")).resolves.toEqual({ ok: false, message: "That passkey was already removed." });
  });
});
