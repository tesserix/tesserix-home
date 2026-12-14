import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const issueAgentKeyAction = vi.fn();
const revokeAgentKeyAction = vi.fn();
vi.mock("./actions", () => ({
  issueAgentKeyAction: (...args: unknown[]) => issueAgentKeyAction(...args),
  revokeAgentKeyAction: (...args: unknown[]) => revokeAgentKeyAction(...args),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { AgentKeysView } from "./agent-keys-view";

const KEYS = [
  {
    id: "k1",
    kind: "agent" as const,
    agent: "muse" as const,
    ownerEmail: null,
    label: "Muse",
    prefix: "txk_AbCdEfGh",
    createdBy: "ops@tesserix.app",
    createdAt: new Date("2026-12-14T00:00:00Z"),
    lastUsedAt: null,
    expiresAt: null,
  },
];

describe("AgentKeysView", () => {
  it("lists each agent with its active keys by prefix, never a full key", () => {
    render(<AgentKeysView keys={KEYS} />);
    expect(screen.getByRole("heading", { name: "Muse" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Claude audit" })).toBeInTheDocument();
    expect(screen.getByText(/txk_AbCdEfGh/)).toBeInTheDocument();
    expect(screen.getByText("Never used")).toBeInTheDocument();
  });

  it("shows a new key exactly once, with a warning", async () => {
    issueAgentKeyAction.mockResolvedValue({ ok: true, key: "txk_brand-new-secret" });
    const user = userEvent.setup();
    render(<AgentKeysView keys={KEYS} />);

    await user.click(screen.getAllByRole("button", { name: "Create key" })[1]);
    expect(issueAgentKeyAction).toHaveBeenCalledWith("claude-audit");
    expect(screen.getByText("txk_brand-new-secret")).toBeInTheDocument();
    expect(screen.getByText(/won.t see this key again/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText("txk_brand-new-secret")).toBeNull();
  });

  it("revokes a key", async () => {
    revokeAgentKeyAction.mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    render(<AgentKeysView keys={KEYS} />);
    await user.click(screen.getByRole("button", { name: "Revoke txk_AbCdEfGh" }));
    expect(revokeAgentKeyAction).toHaveBeenCalledWith("k1");
  });
});
