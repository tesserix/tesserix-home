import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { RequestDetail } from "@/lib/onboarding-requests";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("../actions", () => ({ changeRequestStatus: vi.fn(), getDownloadLink: vi.fn() }));

const { RequestPanel } = await import("./request-panel");

const base: RequestDetail = {
  id: "0b6f0c1e-7c2a-4f55-9d0e-1a2b3c4d5e6f", tenantId: "t1", storeName: "Acme", storeSlug: "acme", countryCode: "AU",
  status: "in_progress", merchantNote: "", staffNote: "", assignee: "", templateVersion: "", requestedAt: null, consentAt: null,
  completedAt: null, accessRevoked: false, filesArchived: false, filesDeleted: false, slackNotified: true, files: [],
  reviewRequestedAt: null, autoApproveAt: null, changeRequests: [], changeRoundsUsed: 0, changeRoundsAllowed: 2,
};

describe("RequestPanel", () => {
  it("sends an open request for the owner's review and cannot complete it", () => {
    render(<RequestPanel environment="production" detail={base} canRespond />);
    expect(screen.getByRole("button", { name: "Send for review" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /complete/i })).toBeNull();
  });

  it("shows the owner's change notes and the rounds used", () => {
    render(<RequestPanel environment="production" canRespond detail={{
      ...base, status: "changes_requested", changeRoundsUsed: 1,
      changeRequests: [{ note: "Use the blue logo", at: "2026-12-02T10:00:00Z" }],
    }} />);
    expect(screen.getByText("Use the blue logo")).toBeInTheDocument();
    expect(screen.getByText("1 of 2 change requests used")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send for review" })).toBeInTheDocument();
  });

  it("waits for the owner while under review", () => {
    render(<RequestPanel environment="production" canRespond detail={{
      ...base, status: "ready_for_review", reviewRequestedAt: "2026-12-01T09:00:00Z", autoApproveAt: "2026-12-08T09:00:00Z",
    }} />);
    expect(screen.getByText(/Waiting for the owner/)).toHaveTextContent("8 Dec 2026, 09:00 UTC");
    expect(screen.queryByRole("button", { name: "Send for review" })).toBeNull();
  });
});
