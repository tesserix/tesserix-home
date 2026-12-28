import { expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { RequestTable } from "./request-table";

it("explains an empty queue after a successful read", () => {
  render(<RequestTable environment="development" rows={[]} total={0} emptyMessage="No development requests yet." />);
  expect(screen.getByText("No development requests yet.")).toBeInTheDocument();
});

it("shows each run's AI cost, and a dash for a staff request", () => {
  const row = { id: "r1", tenantId: "t1", storeName: "Acme", storeSlug: "acme", countryCode: "BE", assignee: "", uploadedFiles: 1, slackNotified: false, requestedAt: null };
  render(<RequestTable environment="development" total={2} emptyMessage="" rows={[
    { ...row, status: "failed", kind: "ai", aiUsage: { calls: 3, inputTokens: 1, outputTokens: 1, usd: 0.0042 } },
    { ...row, id: "r2", status: "requested", kind: "staff", aiUsage: null },
  ]} />);
  expect(screen.getByText("$0.0042")).toBeInTheDocument();
  expect(screen.getByText("AI: failed")).toBeInTheDocument();
  expect(screen.getAllByText("—").length).toBeGreaterThan(0);
});
