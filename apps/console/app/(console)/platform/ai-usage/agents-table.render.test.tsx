import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { parseAiUsageAgents } from "@/lib/ai-usage";
import { AgentsTable } from "./agents-table";

const row = {
  product: "roamie",
  name: "roamie-weather-agent",
  id: "0192-id",
  version: "1.1.0",
  title: "Roamie Weather",
  model: "roamie-auto",
  release_state: "candidate",
  registered: true,
  requests: 0,
  tokens: 0,
  cost_usd: 0,
  unpriced_requests: 0,
  last_seen: null,
};

function renderRows(rows: unknown[]) {
  const { agents } = parseAiUsageAgents({
    window: { key: "24h", from: "a", to: "b", bucket_seconds: 3600 },
    agents: rows,
  });
  render(<AgentsTable agents={agents} state={{ kind: "ready" }} emptyMessage="none" />);
}

describe("AgentsTable", () => {
  it("shows a registered agent's identity and marks it idle rather than costing nothing", () => {
    renderRows([row]);
    for (const text of ["Roamie Weather", "0192-id", "roamie-auto", "Idle", "candidate · v1.1.0"]) {
      expect(screen.getByText(text)).toBeInTheDocument();
    }
    expect(screen.queryByText("$0.00")).not.toBeInTheDocument();
  });

  it("names an unregistered caller and never shows unpriced traffic as free", () => {
    renderRows([{ ...row, name: "roamie-api-production", id: "", title: "", version: "", release_state: "", registered: false, requests: 3, tokens: 1200, unpriced_requests: 3, last_seen: "2026-12-24T01:02:03Z" }]);
    expect(screen.getByText("roamie-api-production")).toBeInTheDocument();
    expect(screen.getByText("Not registered")).toBeInTheDocument();
    expect(screen.getByText("Unpriced")).toBeInTheDocument();
    expect(screen.getByText("1.2K")).toBeInTheDocument();
  });
});
