import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("./actions", () => ({ setMaintenanceAction: vi.fn(), devRuntimeAction: vi.fn() }));

import type { MaintenanceChange, MaintenanceState } from "@/lib/maintenance";
import { MaintenanceView } from "./maintenance-view";

const OFF: MaintenanceState = { active: false, surfaces: [], message: null, ends_at: null, updated_at: null };
const ON: MaintenanceState = {
  active: true,
  surfaces: ["storefront", "admin"],
  message: "Back soon",
  ends_at: null,
  updated_at: "2026-12-24T10:00:00Z",
};
const HISTORY: MaintenanceChange[] = [
  { active: true, surfaces: ["storefront", "admin"], message: "Back soon", ends_at: null, changed_by: "Ava", changed_at: "2026-12-24T10:00:00Z" },
];

describe("MaintenanceView", () => {
  it("is read-only without manage-maintenance", () => {
    render(<MaintenanceView product="mark8ly" environment="production" state={ON} history={HISTORY} canManage={false} />);
    expect(screen.getByText(/Production maintenance is ON for storefront and admin/)).toBeTruthy();
    expect(screen.getByText(/needs the manage-maintenance permission/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("defaults every surface on and confirms naming the product and surfaces", () => {
    render(<MaintenanceView product="mark8ly" environment="production" state={OFF} history={[]} canManage />);
    for (const s of ["storefront", "admin", "onboarding"]) {
      expect((screen.getByLabelText(s) as HTMLInputElement).checked).toBe(true);
    }
    fireEvent.click(screen.getByLabelText("onboarding"));
    fireEvent.click(screen.getByRole("button", { name: "Turn on maintenance…" }));
    expect(screen.getByText("Turn on maintenance for mark8ly production?")).toBeTruthy();
    expect(screen.getByText(/mark8ly production will close storefront and admin/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Turn on for mark8ly production" })).toBeTruthy();
  });

  it("will not open the confirmation with no surface chosen", () => {
    render(<MaintenanceView product="mark8ly" environment="production" state={OFF} history={[]} canManage />);
    for (const s of ["storefront", "admin", "onboarding"]) fireEvent.click(screen.getByLabelText(s));
    expect((screen.getByRole("button", { name: "Turn on maintenance…" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows who changed it, when, and the state before", () => {
    render(<MaintenanceView product="mark8ly" environment="production" state={ON} history={HISTORY} canManage />);
    expect(screen.getByText("Ava")).toBeTruthy();
    expect(screen.getByText(/2026-12-24 10:00 UTC/, { selector: "span" })).toBeTruthy();
    expect(screen.getByText(/Before: off/)).toBeTruthy();
  });

  it("names the development environment in the confirmation", () => {
    render(<MaintenanceView product="mark8ly" environment="development" state={OFF} history={[]} canManage />);
    fireEvent.click(screen.getByRole("button", { name: "Turn on maintenance…" }));
    expect(screen.getByText("Turn on maintenance for mark8ly development?")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Turn on for mark8ly development" })).toBeTruthy();
  });

  it("names its environment on the card, so the two tabs cannot be mistaken", () => {
    const { unmount } = render(<MaintenanceView product="mark8ly" environment="development" state={OFF} history={[]} canManage />);
    expect(screen.getByText("Development maintenance is off.")).toBeTruthy();
    expect(screen.getByText("Turn on development maintenance")).toBeTruthy();
    unmount();
    render(<MaintenanceView product="mark8ly" environment="production" state={OFF} history={[]} canManage />);
    expect(screen.getByText("Production maintenance is off.")).toBeTruthy();
  });
});
