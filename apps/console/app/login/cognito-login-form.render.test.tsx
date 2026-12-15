import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const actions = vi.hoisted(() => ({
  signInWithPassword: vi.fn(),
  submitTotpCode: vi.fn(),
  submitNewPassword: vi.fn(),
  submitMfaSetupCode: vi.fn(),
  requestPasswordReset: vi.fn(),
  confirmPasswordReset: vi.fn(),
  startPasskeySignIn: vi.fn(),
  completePasskeySignIn: vi.fn(),
}));
vi.mock("@/lib/auth/cognito-signin", () => actions);
const browser = vi.hoisted(() => ({
  passkeysSupported: vi.fn(() => true),
  getAssertion: vi.fn(),
  createCredential: vi.fn(),
  isCancel: (e: unknown) => e instanceof Error && e.name === "NotAllowedError",
}));
vi.mock("@/lib/auth/webauthn-browser", () => browser);

const { CognitoLoginForm } = await import("./cognito-login-form");

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  browser.passkeysSupported.mockReturnValue(true);
});

async function signIn() {
  const user = userEvent.setup();
  render(<CognitoLoginForm returnTo="/platform/crm" />);
  await user.type(screen.getByLabelText("Email"), "op@tesserix.test");
  await user.type(screen.getByLabelText("Password"), "hunter2");
  await user.click(screen.getByRole("button", { name: "Sign in" }));
  return user;
}

describe("CognitoLoginForm", () => {
  it("submits the credentials with the return path, then asks for the code", async () => {
    actions.signInWithPassword.mockResolvedValue({ outcome: "totp" });
    await signIn();
    expect(actions.signInWithPassword).toHaveBeenCalledWith({
      email: "op@tesserix.test",
      password: "hunter2",
      returnTo: "/platform/crm",
    });
    await waitFor(() => expect(screen.getByLabelText("Verification code")).toBeInTheDocument());
  });

  it("shows the enrolment QR, drawn locally, and the key as text", async () => {
    actions.signInWithPassword.mockResolvedValue({
      outcome: "mfa-setup",
      secret: "JBSWY3DPEHPK3PXP",
      qr: { size: 25, path: "M0 0h1v1h-1z" },
    });
    await signIn();
    const qr = await screen.findByRole("img", { name: "Authenticator setup QR code" });
    expect(qr.tagName.toLowerCase()).toBe("svg");
    expect(qr.querySelector("path")?.getAttribute("d")).toBe("M0 0h1v1h-1z");
    expect(screen.getByText("JBSWY3DPEHPK3PXP")).toBeInTheDocument();
  });

  it("reports a credential failure against the form, not a field", async () => {
    actions.signInWithPassword.mockResolvedValue({
      outcome: "failed",
      message: "That username and password don't match.",
    });
    await signIn();
    expect(await screen.findByText("That username and password don't match.")).toBeInTheDocument();
    expect(screen.getByLabelText("Email")).not.toHaveAttribute("aria-invalid", "true");
  });
});

describe("passkey sign-in", () => {
  const assign = vi.fn();
  beforeEach(() => vi.stubGlobal("location", { ...window.location, assign }));

  async function pressPasskey(email = "op@tesserix.test") {
    const user = userEvent.setup();
    render(<CognitoLoginForm returnTo="/platform/crm" />);
    if (email) await user.type(screen.getByLabelText("Email"), email);
    await user.click(screen.getByRole("button", { name: "Sign in with a passkey" }));
    return user;
  }

  it("runs the prompt on Cognito's options and signs in with the answer", async () => {
    actions.startPasskeySignIn.mockResolvedValue({ outcome: "passkey", options: "{\"challenge\":\"c\"}" });
    browser.getAssertion.mockResolvedValue("{\"id\":\"cred\"}");
    actions.completePasskeySignIn.mockResolvedValue({ outcome: "complete", redirectTo: "/platform/crm" });
    await pressPasskey();
    await waitFor(() => expect(assign).toHaveBeenCalledWith("/platform/crm"));
    expect(actions.startPasskeySignIn).toHaveBeenCalledWith({ email: "op@tesserix.test", returnTo: "/platform/crm" });
    expect(browser.getAssertion).toHaveBeenCalledWith("{\"challenge\":\"c\"}");
    expect(actions.completePasskeySignIn).toHaveBeenCalledWith({ credential: "{\"id\":\"cred\"}" });
    expect(actions.signInWithPassword).not.toHaveBeenCalled();
  });

  it("asks for the email first", async () => {
    await pressPasskey("");
    expect(await screen.findByText("Enter your email first.")).toBeInTheDocument();
    expect(actions.startPasskeySignIn).not.toHaveBeenCalled();
  });

  it("says so calmly when the prompt is dismissed", async () => {
    actions.startPasskeySignIn.mockResolvedValue({ outcome: "passkey", options: "{}" });
    browser.getAssertion.mockRejectedValue(Object.assign(new Error("x"), { name: "NotAllowedError" }));
    await pressPasskey();
    expect(await screen.findByText("Passkey sign-in was cancelled. Try again, or use your password.")).toBeInTheDocument();
    expect(actions.completePasskeySignIn).not.toHaveBeenCalled();
  });

  it("moves to the code step if Cognito still wants one", async () => {
    actions.startPasskeySignIn.mockResolvedValue({ outcome: "passkey", options: "{}" });
    browser.getAssertion.mockResolvedValue("{}");
    actions.completePasskeySignIn.mockResolvedValue({ outcome: "totp" });
    await pressPasskey();
    await waitFor(() => expect(screen.getByLabelText("Verification code")).toBeInTheDocument());
  });

  it("offers the passkey as an alternative under an 'or' divider, with no extra heading", () => {
    render(<CognitoLoginForm returnTo="/" />);
    expect(screen.getByText("or")).toBeInTheDocument();
    expect(screen.queryByText("Use a passkey")).not.toBeInTheDocument();
  });

  it("remembers the email on this device after signing in, and fills it in next time", async () => {
    actions.startPasskeySignIn.mockResolvedValue({ outcome: "passkey", options: "{}" });
    browser.getAssertion.mockResolvedValue("{}");
    actions.completePasskeySignIn.mockResolvedValue({ outcome: "complete", redirectTo: "/" });
    const { unmount } = render(<CognitoLoginForm returnTo="/" />);
    await userEvent.setup().type(screen.getByLabelText("Email"), "op@tesserix.test");
    await userEvent.setup().click(screen.getByRole("button", { name: "Sign in with a passkey" }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    unmount();
    render(<CognitoLoginForm returnTo="/" />);
    await waitFor(() => expect(screen.getByLabelText("Email")).toHaveValue("op@tesserix.test"));
  });

  it("hides the passkey button where the browser cannot use passkeys", () => {
    browser.passkeysSupported.mockReturnValue(false);
    render(<CognitoLoginForm returnTo="/" />);
    expect(screen.queryByRole("button", { name: "Sign in with a passkey" })).not.toBeInTheDocument();
  });
});
