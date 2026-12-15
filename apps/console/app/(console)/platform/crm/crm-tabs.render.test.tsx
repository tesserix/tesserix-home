import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { CrmTabs } from "./crm-tabs";

function links() {
  const nav = screen.getByRole("navigation", { name: "CRM sections" });
  return Array.from(nav.querySelectorAll("a"));
}

describe("CrmTabs", () => {
  it("links the CRM's five sections, in order", () => {
    render(<CrmTabs current="leads" />);
    expect(links().map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["Leads", "/platform/crm"],
      ["Follow-ups", "/platform/crm/follow-ups"],
      ["Awaiting review", "/platform/crm?review=pending"],
      ["Rejected", "/platform/crm?review=rejected"],
      ["Do-not-contact", "/platform/crm/suppressions"],
    ]);
  });

  it("marks only the current tab", () => {
    render(<CrmTabs current="suppressions" />);
    expect(links().map((a) => a.getAttribute("aria-current"))).toEqual([
      null,
      null,
      null,
      null,
      "page",
    ]);
  });

  it("counts what awaits review when the count is known", () => {
    render(<CrmTabs current="pending" pendingCount={3} />);
    const pending = links()[2];
    expect(pending.textContent).toBe("Awaiting review3");
    expect(pending.getAttribute("aria-current")).toBe("page");
  });

  it("shows no count when it is unknown or zero", () => {
    const { unmount } = render(<CrmTabs current="leads" pendingCount={null} />);
    expect(links()[2].textContent).toBe("Awaiting review");
    unmount();
    render(<CrmTabs current="leads" pendingCount={0} />);
    expect(links()[2].textContent).toBe("Awaiting review");
  });
});
