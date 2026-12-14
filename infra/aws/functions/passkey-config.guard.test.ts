import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Pulumi's provider cannot carry FactorConfiguration, and whenever it finds the
 * pool's WebAuthn settings differ from its state it re-sends them without it,
 * which Cognito reads as SINGLE_FACTOR (and refuses once WEB_AUTHN sign-in is on).
 * So the pool declares exactly what Cognito reports back, and the passkey run
 * re-applies the factor whenever those inputs change.
 */
const config = readFileSync(new URL("../sst.config.ts", import.meta.url), "utf8");

describe("the staff pool's WebAuthn settings in sst.config.ts", () => {
  it("are declared on the pool, so Pulumi never plans to clear them", () => {
    expect(config).toMatch(
      /args\.webAuthnConfiguration = \{ relyingPartyId: passkeyRelyingParty, userVerification: PASSKEY_USER_VERIFICATION \}/,
    );
  });

  it("re-run the passkey function whenever the pool's MFA inputs change", () => {
    const run = config.slice(config.indexOf('"PasskeyConfigRun"'), config.indexOf("{ dependsOn: [passkeyConfig] }"));
    for (const trigger of ["mfa:", "relyingPartyId: passkeyRelyingParty", "userVerification: PASSKEY_USER_VERIFICATION"]) {
      expect(run).toContain(trigger);
    }
  });
});

describe("the staff pool's sign-in policy", () => {
  it("lets people sign in with a password or a passkey", () => {
    expect(config).toContain('args.signInPolicy = { allowedFirstAuthFactors: ["PASSWORD", "WEB_AUTHN"] };');
  });
});
