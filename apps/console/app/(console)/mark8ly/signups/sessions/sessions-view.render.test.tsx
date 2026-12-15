import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  usePathname: () => "/mark8ly/signups/sessions",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));

const followUpSignupAction = vi.fn();
vi.mock("./actions", () => ({
  followUpSignupAction: (...args: unknown[]) => followUpSignupAction(...args),
}));
// Radix Select does not open under jsdom; a native select keeps the contract
// (empty until chosen, value reported upward) under test.
vi.mock("@/components/kit/lawful-basis-select", () => ({
  LawfulBasisSelect: ({ id, value, onValueChange }: { id: string; value?: string; onValueChange?: (v: string) => void }) => (
    <select id={id} aria-label="Lawful basis" value={value ?? ""} onChange={(e) => onValueChange?.(e.target.value)}>
      <option value="">Choose</option>
      <option value="legitimate_interests">Legitimate interests</option>
    </select>
  ),
  LawfulBasisHint: () => null,
}));

import type { OnboardingSession } from "@/lib/onboarding-sessions";
import { formatIdle, formatInstant, outcomeLabel, SessionsView } from "./sessions-view";

const ROW: OnboardingSession = {
  id: "sess-1",
  email: "merchant@example.com",
  status: "in_progress",
  createdAt: "2026-08-28T09:00:00Z",
  lastActivityAt: "2026-08-29T11:30:00Z",
  idleHours: 21.5,
  abandoned: false,
  completedAt: null,
  tenantId: null,
};

function renderView(props: Partial<Parameters<typeof SessionsView>[0]> = {}) {
  render(
    <SessionsView
      descriptors={[{ key: "status", label: "Status", type: "search" }]}
      values={{}}
      source="mark8ly"
      rows={[ROW]}
      total={1}
      pager={{ precedingCount: 0, nextHref: null, previousHref: null }}
      state={{ kind: "ready" }}
      emptyMessage="No onboarding sessions match this view."
      scopeNote="Times are RFC 3339 instants."
      reauthReturnTo="/mark8ly/signups/sessions"
      {...props}
    />,
  );
}

describe("formatInstant", () => {
  it("renders an unparseable value verbatim rather than inventing a placeholder", () => {
    // The product sent something, and showing what it sent is how somebody
    // finds out what is wrong with it.
    expect(formatInstant("not-a-date")).toBe("not-a-date");
  });

  it("renders an absent completion as a dash, not as an epoch", () => {
    expect(formatInstant(null)).toBe("—");
  });

  it("renders a real instant to the minute", () => {
    expect(formatInstant("2026-08-29T11:30:45Z")).toBe("2026-08-29 11:30");
  });
});

describe("formatIdle", () => {
  it("reports the product's own measurement at a readable scale", () => {
    expect(formatIdle(0.5)).toBe("30m");
    expect(formatIdle(21.5)).toBe("22h");
    expect(formatIdle(96)).toBe("4d");
  });
});

describe("outcomeLabel", () => {
  it("calls a completed session completed even when it was once abandoned", () => {
    // Reporting a converted merchant as abandoned would put them on a chase
    // list; the order of these checks is the whole of that guarantee.
    expect(
      outcomeLabel({ ...ROW, abandoned: true, completedAt: "2026-08-29T12:00:00Z" }),
    ).toBe("Completed");
  });

  it("uses the product's own abandoned flag rather than deriving one from idle time", () => {
    expect(outcomeLabel({ ...ROW, abandoned: true, idleHours: 0 })).toBe("Abandoned");
    expect(outcomeLabel({ ...ROW, abandoned: false, idleHours: 999 })).toBe("In flight");
  });
});

describe("SessionsView", () => {
  it("renders the merchant and the product's status untranslated", () => {
    renderView();
    expect(screen.getByText("merchant@example.com")).toBeTruthy();
    expect(screen.getByText("in_progress")).toBeTruthy();
  });

  it("names the tenant a converted session became", () => {
    renderView({ rows: [{ ...ROW, completedAt: "2026-08-29T12:00:00Z", tenantId: "tnt-9" }] });
    expect(screen.getByText(/tnt-9/)).toBeTruthy();
  });

  it("renders no tenant line at all for a session that has not converted", () => {
    // A placeholder would make "still a session" look like "the product sent
    // nothing".
    renderView();
    expect(screen.queryByText(/tenant/i)).toBeNull();
  });

  it("shows no rows outside the ready state", () => {
    renderView({ state: { kind: "error", message: "mark8ly: upstream down" }, rows: [] });
    expect(screen.queryAllByTestId("session-row")).toHaveLength(0);
    expect(screen.getByText(/upstream down/)).toBeTruthy();
  });

  it("keeps the filter bar in every state, because changing a filter is the way out", () => {
    renderView({ state: { kind: "filtered-empty" }, rows: [] });
    expect(screen.getByRole("search")).toBeTruthy();
  });
});

describe("follow up", () => {
  const ABANDONED: OnboardingSession = { ...ROW, id: "sess-2", email: "priya@acme.in", abandoned: true };

  it("offers the button only on abandoned rows, and only with canFollowUp", () => {
    renderView({ rows: [ROW, ABANDONED], canFollowUp: true });
    expect(screen.getAllByRole("button", { name: "Follow up" })).toHaveLength(1);
  });

  it("offers nothing without canFollowUp", () => {
    renderView({ rows: [ABANDONED] });
    expect(screen.queryByRole("button", { name: "Follow up" })).toBeNull();
  });

  it("prefills the organisation and holds Confirm until a lawful basis is chosen", async () => {
    followUpSignupAction.mockResolvedValue({ ok: true, organisationId: "org-9" });
    renderView({ rows: [ABANDONED], canFollowUp: true });
    fireEvent.click(screen.getByRole("button", { name: "Follow up" }));

    expect((screen.getByLabelText("Organisation name") as HTMLInputElement).value).toBe("acme.in");
    expect(screen.getByText(/stopped\. This adds them to the CRM as a lead for mark8ly/)).toBeTruthy();
    const confirm = screen.getByRole("button", { name: "Add to CRM" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Lawful basis"), { target: { value: "legitimate_interests" } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(followUpSignupAction).toHaveBeenCalledWith({
        sessionId: "sess-2",
        email: "priya@acme.in",
        name: "acme.in",
        lawfulBasis: "legitimate_interests",
      }),
    );
    const link = await screen.findByRole("link", { name: /In CRM/ });
    expect(link.getAttribute("href")).toBe("/platform/crm/org-9");
    expect(screen.queryByRole("button", { name: "Follow up" })).toBeNull();
  });

  it("shows the refusal and keeps the dialog open", async () => {
    followUpSignupAction.mockResolvedValue({ ok: false, message: "That contact is already in the CRM." });
    renderView({ rows: [ABANDONED], canFollowUp: true });
    fireEvent.click(screen.getByRole("button", { name: "Follow up" }));
    fireEvent.change(screen.getByLabelText("Lawful basis"), { target: { value: "legitimate_interests" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to CRM" }));
    expect(await screen.findByText("That contact is already in the CRM.")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /In CRM/ })).toBeNull();
  });
});
