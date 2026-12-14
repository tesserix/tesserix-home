import { CognitoIdentityProviderClient, SetUserPoolMfaConfigCommand } from "@aws-sdk/client-cognito-identity-provider";

/**
 * The staff pool's MFA and passkey settings, applied on deploy by `PasskeyConfigRun`
 * in sst.config.ts. MFA stays ON (TOTP for password sign-in); a passkey with user
 * verification counts as MFA, so passkey sign-in needs no code. Pulumi's provider
 * cannot set `FactorConfiguration` yet, hence this function.
 *
 * Must run before the pool's sign-in policy allows WEB_AUTHN: Cognito refuses that
 * policy while MFA is ON and passkeys are single-factor.
 */
type Sender = Pick<CognitoIdentityProviderClient, "send">;

/** Also declared on the pool in sst.config.ts, so Pulumi's state matches what Cognito reports. */
export const PASSKEY_USER_VERIFICATION = "required";

export async function applyPasskeyConfig(
  input: { userPoolId: string; relyingPartyId: string },
  cognito: Sender = new CognitoIdentityProviderClient({}),
): Promise<void> {
  if (!input.relyingPartyId) throw new Error("passkey-config: no relying party id");
  await cognito.send(
    new SetUserPoolMfaConfigCommand({
      UserPoolId: input.userPoolId,
      MfaConfiguration: "ON",
      SoftwareTokenMfaConfiguration: { Enabled: true },
      WebAuthnConfiguration: {
        RelyingPartyId: input.relyingPartyId,
        UserVerification: PASSKEY_USER_VERIFICATION,
        FactorConfiguration: "MULTI_FACTOR_WITH_USER_VERIFICATION",
      },
    }),
  );
}

export async function handler(event: { userPoolId: string; relyingPartyId: string }): Promise<void> {
  await applyPasskeyConfig(event);
}
