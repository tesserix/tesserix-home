import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { RequestDetail } from "@/lib/onboarding-requests";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("../actions", () => ({ changeRequestStatus: vi.fn(), getArchiveChunk: vi.fn(), getDownloadLink: vi.fn(), grantAIRuns: vi.fn(async () => ({ ok: true, value: 3 })) }));

const { RequestPanel } = await import("./request-panel");
const actions = await import("../actions");

const base: RequestDetail = {
  id: "0b6f0c1e-7c2a-4f55-9d0e-1a2b3c4d5e6f", tenantId: "t1", storeName: "Acme", storeSlug: "acme", countryCode: "AU",
  status: "in_progress", kind: "staff", aiUsage: null, aiRunsLeft: null, merchantNote: "", staffNote: "", assignee: "", templateVersion: "", requestedAt: null, consentAt: null,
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

  it("shows what a seller's AI run cost, and offers staff no status moves on it", () => {
    render(<RequestPanel environment="development" canRespond detail={{
      ...base, status: "ready_to_check", kind: "ai", aiUsage: { calls: 4, inputTokens: 9000, outputTokens: 7000, usd: 0.0221 },
    }} />);
    expect(screen.getByText("AI cost (estimate)").nextElementSibling).toHaveTextContent("$0.02 · 4 calls · 9,000 in / 7,000 out tokens");
    expect(screen.queryByRole("button", { name: "Send for review" })).toBeNull();
  });

  it("shows the store's AI setups left and gives 3 more", async () => {
    render(<RequestPanel environment="development" canRespond detail={{ ...base, kind: "ai", status: "ready_to_check", aiRunsLeft: 0 }} />);
    expect(screen.getByText("AI setups left").nextElementSibling).toHaveTextContent("0");
    fireEvent.click(screen.getByRole("button", { name: "Give 3 more AI runs" }));
    await waitFor(() => expect(actions.grantAIRuns).toHaveBeenCalledWith("development", base.id));
  });

  it("does not offer more AI runs to staff who cannot respond", () => {
    render(<RequestPanel environment="production" canRespond={false} detail={{ ...base, aiRunsLeft: 0 }} />);
    expect(screen.queryByRole("button", { name: "Give 3 more AI runs" })).toBeNull();
  });

  it("has no AI cost row for a staff request", () => {
    render(<RequestPanel environment="production" detail={base} canRespond />);
    expect(screen.queryByText("AI cost (estimate)")).toBeNull();
  });

  it("waits for the owner while under review", () => {
    render(<RequestPanel environment="production" canRespond detail={{
      ...base, status: "ready_for_review", reviewRequestedAt: "2026-12-01T09:00:00Z", autoApproveAt: "2026-12-08T09:00:00Z",
    }} />);
    expect(screen.getByText(/Waiting for the owner/)).toHaveTextContent("8 Dec 2026, 09:00 UTC");
    expect(screen.queryByRole("button", { name: "Send for review" })).toBeNull();
  });
});

const files = [
  { id: "a", uploaded: true, relativePath: "data/items.csv", sizeBytes: 3, contentType: "text/csv" },
  { id: "b", uploaded: false, relativePath: "data/draft.csv", sizeBytes: 4, contentType: "text/csv" },
];
it("offers one ZIP alongside the uploaded files during review", () => {
  render(<RequestPanel environment="production" detail={{ ...base, status: "ready_for_review", files }} canRespond />);
  expect(screen.getByRole("button", { name: "Download all (.zip)" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Download" })).toBeEnabled();
  expect(screen.queryByText(/draft.csv/)).toBeNull();
});
it.each([{ accessRevoked: true }, { filesDeleted: true }, { filesArchived: true }, { files: [] }])("hides ZIP when unavailable %o", (flags) => {
  render(<RequestPanel environment="production" detail={{ ...base, files, ...flags }} canRespond />);
  expect(screen.queryByText(/Download all/)).toBeNull();
});
it("does not offer ZIP to viewers", () => {
  render(<RequestPanel environment="production" detail={{ ...base, files }} canRespond={false} />);
  expect(screen.queryByText(/Download all/)).toBeNull();
});

it.each([true, false])("commits the local download only on success (%s)", async success => {
  const { getArchiveChunk } = await import("../actions");
  vi.mocked(getArchiveChunk).mockResolvedValueOnce(success
    ? { ok: true, value: "AQID" }
    : { ok: false, message: "Access ended." });
  const stream = { write: vi.fn(), close: vi.fn(), abort: vi.fn(async () => {}) };
  const picker = vi.fn(async () => ({ createWritable: async () => stream }));
  vi.stubGlobal("showSaveFilePicker", picker);
  try {
    render(<RequestPanel environment="production" detail={{ ...base, files }} canRespond />);
    fireEvent.click(screen.getByRole("button", { name: "Download all (.zip)" }));
    await waitFor(() => expect(success ? stream.close : stream.abort).toHaveBeenCalledOnce());
    expect(picker).toHaveBeenCalledWith({ suggestedName: "acme-setup.zip" });
    expect(getArchiveChunk).toHaveBeenCalledWith("production", base.id, "a", 0, 3);
    expect(success ? stream.abort : stream.close).not.toHaveBeenCalled();
    if (!success) expect(screen.getByRole("alert")).toHaveTextContent("Access ended.");
  } finally {
    vi.unstubAllGlobals();
  }
});
