import { expect, it } from "vitest";
import { handler } from "./vending-signup";
import { vi } from "vitest";

it("only admits verified invited Google identities and blocks local signup", async () => {
  vi.stubEnv("VENDING_OPERATORS", "operator@example.com");
  const run = (source: string, email: string, verified: string) => handler({
    triggerSource: source, userName: "Google_123", response: {},
    request: { userAttributes: { email, email_verified: verified } },
  } as never, {} as never, () => {});
  try {
    await expect(run("PreSignUp_ExternalProvider", "Operator@example.com", "true")).resolves.toMatchObject({ response: { autoConfirmUser: true } });
    await expect(run("PreSignUp_ExternalProvider", "oper.ator@example.com", "true")).rejects.toThrow();
    await expect(run("PreSignUp_ExternalProvider", "operator@example.com", "true")).resolves.toMatchObject({ response: { autoConfirmUser: true } });
    await expect(handler({ triggerSource: "PreSignUp_ExternalProvider", userName: "google_456", response: {},
      request: { userAttributes: { email: "operator@example.com", email_verified: "true" } },
    } as never, {} as never, () => {})).resolves.toMatchObject({ response: { autoConfirmUser: true } });
    await expect(run("PreSignUp_ExternalProvider", "operator@example.com", "false")).rejects.toThrow();
    await expect(run("PreSignUp_ExternalProvider", "other@example.com", "true")).rejects.toThrow();
    await expect(run("PreSignUp_SignUp", "operator@example.com", "true")).rejects.toThrow();
  } finally {
    vi.unstubAllEnvs();
  }
});
