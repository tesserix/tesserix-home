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
}));
vi.mock("@/lib/auth/cognito-signin", () => actions);

const { CognitoLoginForm } = await import("./cognito-login-form");

beforeEach(() => vi.clearAllMocks());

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
