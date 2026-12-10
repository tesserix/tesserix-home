import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import type { Announcement } from "@/lib/announcements";
import { AnnouncementsView } from "./announcements-view";

const OTHER: Announcement = {
  id: "a1",
  title: "Old estate-wide notice",
  body: "b",
  severity: "info",
  starts_at: "2026-01-01T00:00:00Z",
  ends_at: null,
  audience_filter: { products: ["kora"] },
  is_published: true,
  updated_at: "2026-01-01T00:00:00Z",
};

describe("AnnouncementsView", () => {
  it("names mark8ly and offers no Products field", () => {
    render(<AnnouncementsView announcements={[]} />);
    expect(screen.getByText(/Broadcast to mark8ly merchants/)).toBeTruthy();
    expect(screen.queryByLabelText("Products")).toBeNull();
    expect(screen.getByLabelText("Statuses")).toBeTruthy();
  });

  it("still displays an existing announcement's own products", () => {
    render(<AnnouncementsView announcements={[OTHER]} />);
    expect(screen.getByText(/kora/)).toBeTruthy();
  });
});
