import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SourcedAuditEntry } from "@/lib/audit";
import { AuditTimeline, type AuditTimelineProps } from "./audit-timeline";
import { AUDIT_FILTERS, TIMELINE_EMPTY_MESSAGE, TIMELINE_SCOPE_NOTE } from "./page";

// `useUrlFilters` reads the router — same mock as page.test.tsx, needed
// because `AuditTimeline` calls it unconditionally.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/platform/audit-log",
  useSearchParams: () => new URLSearchParams(),
}));

const entryWithMetadata: SourcedAuditEntry = {
  id: "mark8ly:9f2",
  source: "mark8ly",
  actor: "ops@mark8ly.com",
  action: "tenant.suspend",
  target: "tenant:acme",
  timestamp: "2026-08-16T09:03:00.000Z",
  metadata: '{"tenant":"tenant-42"}',
};

const entryWithoutMetadata: SourcedAuditEntry = {
  id: "console:41",
  source: "console",
  actor: "sunita@tesserix.app",
  action: "identity.lookup",
  target: "sunita@example.com",
  timestamp: "2026-08-16T09:02:00.000Z",
};

const baseProps: Omit<AuditTimelineProps, "entries"> = {
  descriptors: AUDIT_FILTERS,
  values: {},
  state: { kind: "ready" },
  emptyMessage: TIMELINE_EMPTY_MESSAGE,
  notices: [],
  failures: [],
  scopeNote: TIMELINE_SCOPE_NOTE,
};

describe("AuditTimeline's disclosure", () => {
  it("hides an entry's metadata behind a disclosure rather than rendering it inline", async () => {
    // Before 2.2.0 the viewer had no disclosure slot, so metadata rendered
    // inline on every row and each entry's headline was pushed down by the
    // body of the one above it.
    render(<AuditTimeline {...baseProps} entries={[entryWithMetadata]} />);

    const disclosure = screen.getByRole("button", { name: /show details/i });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    // The metadata's rendered content must NOT be in the accessibility tree
    // while collapsed — a visually-hidden-but-present block is the bug this
    // change exists to fix, not a fix for it.
    expect(screen.queryByText(/tenant-42/)).toBeNull();

    await userEvent.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/tenant-42/)).toBeInTheDocument();
  });

  it("offers no disclosure for an entry that carries no metadata", () => {
    // An empty disclosure is a control that promises something and delivers
    // nothing; most console_audit_log rows carry no metadata at all.
    render(<AuditTimeline {...baseProps} entries={[entryWithoutMetadata]} />);
    expect(screen.queryByRole("button", { name: /show details/i })).toBeNull();
  });

  it("still renders the source badge for every entry", () => {
    // renderSource is unrelated to the disclosure and must survive the change:
    // attribution is why this surface stopped using a local re-implementation
    // of the viewer in the first place.
    render(<AuditTimeline {...baseProps} entries={[entryWithMetadata]} />);
    expect(screen.getByText("Mark8ly")).toBeInTheDocument();
  });
});

describe("AuditTimeline's plain-words rows", () => {
  const row: SourcedAuditEntry = {
    id: "console:9",
    source: "console",
    actor: "a1d33d4a-a0c1-70bf-a494-584c35824eb6",
    action: "crm.organisation.update",
    target: "Bondi Baker (8b6a7a4a-0000-4000-8000-000000000001)",
    timestamp: "2026-12-14T09:11:59.168Z",
  };
  const described = {
    "console:9": {
      actor: "Mahesh",
      verb: "edited",
      target: { text: "Bondi Baker", href: "/platform/crm/8b6a7a4a-0000-4000-8000-000000000001" },
    },
  };

  it("reads as a sentence with the lead linked", () => {
    render(<AuditTimeline {...baseProps} entries={[row]} described={described} />);
    expect(screen.getByText("Mahesh").parentElement).toHaveTextContent("Mahesh edited Bondi Baker");
    expect(screen.getByRole("link", { name: "Bondi Baker" })).toHaveAttribute(
      "href",
      "/platform/crm/8b6a7a4a-0000-4000-8000-000000000001",
    );
    expect(screen.queryByText(/a1d33d4a/)).toBeNull();
  });

  it("shows the time in the reader's zone, keeping the exact instant on <time>", () => {
    const { container } = render(<AuditTimeline {...baseProps} entries={[row]} described={described} timeZone="Asia/Kolkata" />);
    const time = container.querySelector("time");
    expect(time).toHaveAttribute("datetime", "2026-12-14T09:11:59.168Z");
    expect(time?.textContent).toMatch(/14 Dec 2026.*14:41/);
  });

  it("falls back to the raw row when no description was supplied", () => {
    render(<AuditTimeline {...baseProps} entries={[row]} />);
    expect(screen.getByText(/crm.organisation.update/)).toBeInTheDocument();
  });
});

describe("AuditTimeline's first render", () => {
  const row: SourcedAuditEntry = {
    id: "console:9",
    source: "console",
    actor: "a1d33d4a-a0c1-70bf-a494-584c35824eb6",
    action: "crm.import",
    target: "leads.csv",
    timestamp: "2026-12-14T09:11:59.168Z",
  };

  it("renders on the server in UTC, so the browser's first render matches it", async () => {
    const { renderToString } = await import("react-dom/server");
    const html = renderToString(<AuditTimeline {...baseProps} entries={[row]} />);
    expect(html).toContain("14 Dec 2026, 09:11");
  });

  it("names the row in words for assistive technology", () => {
    render(
      <AuditTimeline
        {...baseProps}
        entries={[{ ...row, metadata: '{"created":1}' }]}
        described={{ "console:9": { actor: "Mahesh", verb: "imported leads from", target: { text: "leads.csv" } } }}
      />,
    );
    expect(screen.queryByRole("button", { name: /a1d33d4a/ })).toBeNull();
  });
});
