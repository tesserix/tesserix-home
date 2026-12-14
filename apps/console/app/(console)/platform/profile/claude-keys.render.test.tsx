import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const issuePersonalKeyAction = vi.fn();
const revokePersonalKeyAction = vi.fn();
vi.mock("./claude-key-actions", () => ({
  issuePersonalKeyAction: (...args: unknown[]) => issuePersonalKeyAction(...args),
  revokePersonalKeyAction: (...args: unknown[]) => revokePersonalKeyAction(...args),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { ClaudeKeys } from "./claude-keys";

const KEY = {
  id: "k1",
  kind: "personal" as const,
  agent: null,
  ownerEmail: "ops@tesserix.app",
  label: "Laptop",
  prefix: "txk_LaPtOp12",
  createdBy: "ops@tesserix.app",
  createdAt: new Date("2026-12-14T00:00:00Z"),
  lastUsedAt: null,
  expiresAt: null,
};

describe("ClaudeKeys", () => {
  it("lists the person's keys by name and prefix, with Revoke", async () => {
    revokePersonalKeyAction.mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    render(<ClaudeKeys keys={[KEY]} />);
    expect(screen.getByText("Laptop")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Revoke Laptop" }));
    expect(revokePersonalKeyAction).toHaveBeenCalledWith("k1");
  });

  it("shows a new key once, with setup for Claude Code and the desktop app", async () => {
    issuePersonalKeyAction.mockResolvedValue({ ok: true, key: "txk_fresh-key" });
    const user = userEvent.setup();
    render(<ClaudeKeys keys={[]} />);
    await user.type(screen.getByLabelText("Name"), "Desk");
    await user.click(screen.getByRole("button", { name: "Create key" }));

    expect(issuePersonalKeyAction).toHaveBeenCalledWith("Desk");
    expect(screen.getByText(/won.t see this key again/i)).toBeInTheDocument();
    expect(screen.getByText(/claude mcp add --transport http crm https:\/\/console\.tesserix\.app\/api\/mcp/)).toHaveTextContent(
      "Authorization: Bearer txk_fresh-key",
    );
    expect(screen.getByText(/mcp-remote/)).toHaveTextContent("txk_fresh-key");
  });
});

describe("connecting Claude with OAuth", () => {
  it("tells people how to add the connector in Duet and the Claude apps", () => {
    render(<ClaudeKeys keys={[]} />);
    const line = screen.getByText(/Claude Duet, desktop and web/).closest("p");
    expect(line).toHaveTextContent("https://console.tesserix.app/api/mcp");
    expect(line).toHaveTextContent("sign-in method OAuth");
  });
});
