import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { indiaExample } from "@/lib/vending-profit";
import { RevenueDashboard } from "./revenue";
import { saveRevenueAction } from "./actions";

vi.mock("./actions", () => ({ saveRevenueAction: vi.fn() }));

it("starts with no fabricated revenue and preserves a failed edit", async () => {
  const user = userEvent.setup();
  vi.mocked(saveRevenueAction).mockResolvedValue({ ok: false, message: "Reload to resolve the conflict." });
  render(<RevenueDashboard initial={[]} currentMonth="2026-12" />);
  expect(screen.getByText("No saved figures for this month")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Enter figures" }));
  await user.type(screen.getByLabelText("Site name"), "Bhubaneswar");
  const sales = screen.getByLabelText("Sales (₹)");
  await user.clear(sales);
  await user.type(sales, "100000");
  await user.click(screen.getByRole("button", { name: "Save month" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Reload");
  expect(sales).toHaveValue(100000);
  expect(saveRevenueAction).toHaveBeenCalledWith(expect.objectContaining({
    currency: "INR", sites: [expect.objectContaining({ region: "Odisha", sales: 100000 })],
  }));
});

it("shows the saved forecast without recording sales or allowing future reports", async () => {
  const user = userEvent.setup();
  const saved = { currency: "INR" as const, month: "2026-12", revision: 1, region: "Odisha",
    machines: 3, months: 3, includePurchase: false, plan: indiaExample };
  render(<RevenueDashboard initial={[]} plans={[saved]} currentMonth={saved.month} />);
  expect(screen.getByLabelText("Forecast sales")).toHaveTextContent("₹1,62,000");
  expect(screen.getByText(/0 saved months/)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Jan 2027" }));
  expect(screen.queryByRole("button", { name: "Enter figures" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "AUD" }));
  expect(screen.queryByLabelText("Forecast sales")).toBeNull();
});
