import { SetUserPoolMfaConfigCommand } from "@aws-sdk/client-cognito-identity-provider";
import { describe, expect, it, vi } from "vitest";
import { applyPasskeyConfig } from "./passkey-config";

describe("the staff pool's passkey settings", () => {
  it("keep MFA on with TOTP and make a verified passkey count as MFA", async () => {
    const cognito = { send: vi.fn(async (_command: unknown) => ({})) };
    await applyPasskeyConfig({ userPoolId: "ap-south-1_X", relyingPartyId: "console.tesserix.app" }, cognito as never);
    expect(cognito.send).toHaveBeenCalledTimes(1);
    const command = cognito.send.mock.calls[0][0] as unknown;
    expect(command).toBeInstanceOf(SetUserPoolMfaConfigCommand);
    expect((command as SetUserPoolMfaConfigCommand).input).toEqual({
      UserPoolId: "ap-south-1_X",
      MfaConfiguration: "ON",
      SoftwareTokenMfaConfiguration: { Enabled: true },
      WebAuthnConfiguration: {
        RelyingPartyId: "console.tesserix.app",
        UserVerification: "required",
        FactorConfiguration: "MULTI_FACTOR_WITH_USER_VERIFICATION",
      },
    });
  });

  it("refuse to run without a relying party", async () => {
    const cognito = { send: vi.fn() };
    await expect(applyPasskeyConfig({ userPoolId: "ap-south-1_X", relyingPartyId: "" }, cognito as never)).rejects.toThrow();
    expect(cognito.send).not.toHaveBeenCalled();
  });
});
