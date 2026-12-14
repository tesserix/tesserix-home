import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
const refresh = vi.hoisted(() => vi.fn());
const actions = vi.hoisted(() => ({
  startPasskeyRegistration: vi.fn(),
  completePasskeyRegistration: vi.fn(),
  removePasskey: vi.fn(),
}));
vi.mock("./passkey-actions", () => actions);
const browser = vi.hoisted(() => ({
  passkeysSupported: vi.fn(() => true),
  createCredential: vi.fn(),
  getAssertion: vi.fn(),
  isCancel: (e: unknown) => e instanceof Error && e.name === "NotAllowedError",
}));
vi.mock("@/lib/auth/webauthn-browser", () => browser);

const { Passkeys } = await import("./passkeys");

const LIST = {
  state: "ok" as const,
  passkeys: [{ id: "c1", name: "iCloud Keychain", createdAt: "2026-12-15T10:00:00.000Z", kind: "platform" as const }],
};

beforeEach(() => {
  vi.clearAllMocks();
  browser.passkeysSupported.mockReturnValue(true);
});

describe("Passkeys", () => {
  it("lists the person's passkeys", () => {
    render(<Passkeys list={LIST} />);
    expect(screen.getByText("iCloud Keychain")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove iCloud Keychain" })).toBeInTheDocument();
  });

  it("adds one: Cognito's options, the browser's prompt, then saved", async () => {
    actions.startPasskeyRegistration.mockResolvedValue({ ok: true, options: "{\"challenge\":\"c\"}" });
    browser.createCredential.mockResolvedValue("{\"id\":\"new\"}");
    actions.completePasskeyRegistration.mockResolvedValue({ ok: true });
    render(<Passkeys list={LIST} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Add a passkey" }));
    await waitFor(() => expect(actions.completePasskeyRegistration).toHaveBeenCalledWith("{\"id\":\"new\"}"));
    expect(browser.createCredential).toHaveBeenCalledWith("{\"challenge\":\"c\"}");
    expect(refresh).toHaveBeenCalled();
    expect(await screen.findByText("Passkey added. Next time, sign in with it.")).toBeInTheDocument();
  });

  it("says so calmly when the prompt is dismissed", async () => {
    actions.startPasskeyRegistration.mockResolvedValue({ ok: true, options: "{}" });
    browser.createCredential.mockRejectedValue(Object.assign(new Error("x"), { name: "NotAllowedError" }));
    render(<Passkeys list={LIST} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Add a passkey" }));
    expect(await screen.findByText("No passkey was added.")).toBeInTheDocument();
    expect(actions.completePasskeyRegistration).not.toHaveBeenCalled();
  });

  it("removes one and shows Cognito's refusal as a message", async () => {
    actions.removePasskey.mockResolvedValue({ ok: false, message: "That passkey was already removed." });
    render(<Passkeys list={LIST} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Remove iCloud Keychain" }));
    expect(actions.removePasskey).toHaveBeenCalledWith("c1");
    expect(await screen.findByText("That passkey was already removed.")).toBeInTheDocument();
    expect(refresh).toHaveBeenCalled();
  });

  it("asks for a fresh sign-in when the session has no usable token", () => {
    render(<Passkeys list={{ state: "no-token" }} />);
    expect(screen.getByText("Sign in again to manage passkeys.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add a passkey" })).not.toBeInTheDocument();
  });

  it("says when this browser cannot use passkeys", async () => {
    browser.passkeysSupported.mockReturnValue(false);
    render(<Passkeys list={LIST} />);
    expect(await screen.findByText("This browser can't use passkeys.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add a passkey" })).not.toBeInTheDocument();
  });
});
