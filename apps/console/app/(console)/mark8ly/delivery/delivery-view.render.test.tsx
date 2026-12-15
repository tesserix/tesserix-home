import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const replace = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  usePathname: () => "/mark8ly/delivery",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("./actions", () => ({
  retryJobAction: vi.fn(),
  giveUpJobAction: vi.fn(),
  retryJobsAction: vi.fn(),
}));

import type { EmailSendRow, JobRow } from "@/lib/delivery";
import { giveUpJobAction, retryJobAction, retryJobsAction } from "./actions";
import { DeliveryView, type DeliveryViewProps } from "./delivery-view";

const TENANT = "11111111-1111-1111-1111-111111111111";

const FAILED: JobRow = {
  id: "job_failed",
  tenant_id: TENANT,
  aggregate: "order",
  aggregate_id: "o-1",
  event_type: "order.created",
  status: "failed",
  created_at: "2026-12-15T09:00:00Z",
  error: "webhook returned 500",
};
const SECOND: JobRow = { ...FAILED, id: "job_two", event_type: "order.paid", error: undefined };
const DELIVERED: JobRow = { ...FAILED, id: "job_done", status: "published", event_type: "order.shipped" };
const GIVEN_UP: JobRow = {
  ...FAILED,
  id: "job_given_up",
  status: "dead_lettered",
  event_type: "order.refunded",
  dead_letter_reason: "payload was corrupt",
};

const BOUNCED: EmailSendRow = {
  id: "send_1",
  tenant_id: TENANT,
  store_id: null,
  recipient: "ava@example.com",
  kind: "order_confirmation",
  status: "bounced",
  created_at: "2026-12-15T09:00:00Z",
  error: "mailbox full",
};

function page<T>(items: T[]) {
  return { rows: items, total: items.length, page: 1, pageSize: 50 };
}

function renderView(props: Partial<DeliveryViewProps> = {}) {
  return render(
    <DeliveryView
      jobs={page([FAILED, SECOND, DELIVERED, GIVEN_UP])}
      emails={page([BOUNCED])}
      jobsView="needs-attention"
      emailsView="failed"
      jobsState={{ kind: "ready" }}
      emailsState={{ kind: "ready" }}
      {...props}
    />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(retryJobAction).mockResolvedValue({ ok: true });
  vi.mocked(giveUpJobAction).mockResolvedValue({ ok: true });
});

describe("tabs and rows", () => {
  it("offers Background jobs first and Emails second", () => {
    renderView();
    const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent?.trim());
    expect(tabs).toEqual(["Background jobs", "Emails"]);
    expect(screen.getByText("order.created")).toBeInTheDocument();
    expect(screen.getAllByText("webhook returned 500").length).toBeGreaterThan(0);
  });

  it("names the store, and falls back to a short id for one it can't name", () => {
    renderView({ storeNames: { [TENANT]: "Glebe Flowers" } });
    expect(screen.getAllByText("Glebe Flowers").length).toBeGreaterThan(0);
    expect(screen.queryByText(TENANT)).not.toBeInTheDocument();
  });

  it("shows a short id when no names could be read", () => {
    renderView({ storeNames: {} });
    expect(screen.getAllByText("11111111…").length).toBeGreaterThan(0);
  });

  it("offers Retry and Give up only on jobs that can still be worked", () => {
    renderView();
    expect(screen.getByRole("button", { name: "Retry job_failed" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Give up job_failed" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry job_done" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry job_given_up" })).toBeNull();
    expect(screen.getByText(/payload was corrupt/)).toBeInTheDocument();
  });

  it("shows emails on the second tab with recipient, kind, status and error", async () => {
    renderView();
    await userEvent.click(screen.getByRole("tab", { name: "Emails" }));
    expect(screen.getByText("ava@example.com")).toBeInTheDocument();
    expect(screen.getByText("order_confirmation")).toBeInTheDocument();
    expect(screen.getByText("bounced")).toBeInTheDocument();
    expect(screen.getByText("mailbox full")).toBeInTheDocument();
  });

  it("renders the unavailable state instead of a table when mark8ly serves nothing", () => {
    renderView({
      jobs: page([]),
      jobsState: {
        kind: "instrumentation-unavailable",
        title: "Delivery health is not available",
        message: "mark8ly does not report it.",
      },
    });
    expect(screen.getByText("Delivery health is not available")).toBeInTheDocument();
    expect(screen.queryByText("order.created")).toBeNull();
  });
});

describe("retry", () => {
  it("retries one job", async () => {
    renderView();
    await userEvent.click(screen.getByRole("button", { name: "Retry job_failed" }));
    expect(retryJobAction).toHaveBeenCalledWith("job_failed");
    expect(await screen.findByText(/queued for another try/i)).toBeInTheDocument();
  });

  it("shows the calm already-delivered sentence when it was delivered meanwhile", async () => {
    vi.mocked(retryJobAction).mockResolvedValue({
      ok: false,
      message: "That job was already delivered, so there is nothing to do. The list has been refreshed.",
    });
    renderView();
    await userEvent.click(screen.getByRole("button", { name: "Retry job_failed" }));
    expect(await screen.findByText(/already delivered/i)).toBeInTheDocument();
  });

  it("says retry is not available rather than erroring", async () => {
    vi.mocked(retryJobAction).mockResolvedValue({
      ok: false,
      message: "Retry and give-up are not available from mark8ly yet, so nothing was changed.",
    });
    renderView();
    await userEvent.click(screen.getByRole("button", { name: "Retry job_failed" }));
    expect(await screen.findByText(/not available/i)).toBeInTheDocument();
  });
});

describe("give up", () => {
  it("will not confirm without a reason, then sends it", async () => {
    renderView();
    await userEvent.click(screen.getByRole("button", { name: "Give up job_failed" }));
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Give up on this job" });
    expect(confirm).toBeDisabled();

    await userEvent.type(within(dialog).getByLabelText("Reason"), "  payload was corrupt ");
    expect(confirm).toBeEnabled();
    await userEvent.click(confirm);

    expect(giveUpJobAction).toHaveBeenCalledWith("job_failed", "  payload was corrupt ");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps the dialog open and says why when the write is refused", async () => {
    vi.mocked(giveUpJobAction).mockResolvedValue({ ok: false, message: "mark8ly could not be reached." });
    renderView();
    await userEvent.click(screen.getByRole("button", { name: "Give up job_failed" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(within(dialog).getByLabelText("Reason"), "why");
    await userEvent.click(within(dialog).getByRole("button", { name: "Give up on this job" }));
    expect(await within(dialog).findByText(/could not be reached/)).toBeInTheDocument();
  });
});

describe("bulk retry", () => {
  it("retries the selection and shows each id's own outcome", async () => {
    vi.mocked(retryJobsAction).mockResolvedValue({
      ok: true,
      results: [
        { id: "job_failed", ok: true },
        { id: "job_two", ok: false, message: "Already delivered" },
      ],
    });
    renderView();
    await userEvent.click(screen.getByRole("checkbox", { name: /Select order.created/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Select order.paid/ }));
    await userEvent.click(screen.getByRole("button", { name: "Retry selected" }));

    expect(retryJobsAction).toHaveBeenCalledWith(["job_failed", "job_two"]);
    expect(await screen.findByText(/1 queued for another try, 1 not retried/i)).toBeInTheDocument();
    expect(screen.getByText("job_two — Already delivered")).toBeInTheDocument();
  });

  it("never retries a delivered or given-up job, even when everything is selected", async () => {
    vi.mocked(retryJobsAction).mockResolvedValue({ ok: true, results: [{ id: "job_failed", ok: true }, { id: "job_two", ok: true }] });
    renderView();
    await userEvent.click(screen.getByRole("checkbox", { name: "Select all rows on this page" }));
    await userEvent.click(screen.getByRole("button", { name: "Retry selected" }));
    expect(retryJobsAction).toHaveBeenCalledWith(["job_failed", "job_two"]);
    expect(await screen.findByText(/2 skipped: already delivered or given up/i)).toBeInTheDocument();
  });

  it("clears the selection when the list changes", async () => {
    const { rerender } = renderView();
    await userEvent.click(screen.getByRole("checkbox", { name: /Select order.created/ }));
    expect(screen.getByRole("button", { name: "Retry selected" })).toBeInTheDocument();
    rerender(
      <DeliveryView
        jobs={page([SECOND])}
        emails={page([BOUNCED])}
        jobsView="stuck"
        emailsView="failed"
        jobsState={{ kind: "ready" }}
        emailsState={{ kind: "ready" }}
      />,
    );
    expect(screen.queryByRole("button", { name: "Retry selected" })).not.toBeInTheDocument();
  });

  it("reports a whole-batch refusal inline and keeps the selection", async () => {
    vi.mocked(retryJobsAction).mockResolvedValue({
      ok: false,
      message: "Retry and give-up are not available from mark8ly yet, so nothing was changed.",
    });
    renderView();
    await userEvent.click(screen.getByRole("checkbox", { name: /Select order.created/ }));
    await userEvent.click(screen.getByRole("button", { name: "Retry selected" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/not available/i);
    expect(screen.getByRole("checkbox", { name: /Select order.created/ })).toBeChecked();
  });
});

describe("filters", () => {
  it("offers the job views with Needs attention in effect", () => {
    renderView();
    expect(screen.getAllByRole("combobox")[0]).toHaveTextContent("Needs attention");
  });
});
