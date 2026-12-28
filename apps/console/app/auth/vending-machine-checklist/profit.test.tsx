import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { savePlanAction } from "./actions";
import { indiaExample } from "@/lib/vending-profit";
import { ProfitPlanner } from "./profit";

it("updates projections in place and restores the example", async () => {
  const user = userEvent.setup();
  render(<ProfitPlanner />);
  const initial = screen.getByLabelText("Projected net profit").textContent;
  await user.click(screen.getByRole("button", { name: "10 machines" }));
  expect(screen.getByLabelText("Projected net profit").textContent).not.toBe(initial);
  await user.click(screen.getByRole("button", { name: "Add expense" }));
  expect(screen.getByLabelText("Expense 1")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Reset example" }));
  expect(screen.getByLabelText("Projected net profit").textContent).toBe(initial);
  expect(screen.queryByLabelText("Expense 1")).toBeNull();
});

it("shows operating costs first and optionally includes the upfront purchase", async () => {
  const user = userEvent.setup();
  render(<ProfitPlanner />);
  const toggle = screen.getByRole("checkbox", { name: "Include outright purchase" });
  expect(toggle).not.toBeChecked();
  const net = screen.getByLabelText("Projected net profit").textContent;
  await user.click(toggle);
  expect(screen.getByText("Day one cash")).toBeVisible();
  expect(screen.getByLabelText("Projected net profit").textContent).toBe(net);
});

it("keeps INR and AUD plans independent and groups rupees in lakhs", async () => {
  const user = userEvent.setup();
  render(<ProfitPlanner />);
  const price = screen.getByLabelText("Average sale (₹)");
  await user.clear(price);
  await user.type(price, "60");
  expect(screen.getByLabelText("Projected net profit")).toHaveTextContent("₹");
  await user.click(screen.getByRole("button", { name: "AUD" }));
  expect(screen.getByLabelText("Average sale ($)")).toHaveValue(4.5);
  await user.click(screen.getByRole("button", { name: "INR" }));
  expect(screen.getByLabelText("Average sale (₹)")).toHaveValue(60);
  expect(screen.getByText("₹1,50,000")).toBeVisible();
});

vi.mock("./actions", () => ({ savePlanAction: vi.fn() }));

it("saves edited settings with the loaded revision and links to the same dashboard month", async () => {
  const user = userEvent.setup();
  const saved = { currency: "INR" as const, month: "2027-01", revision: 2, region: "Odisha",
    machines: 3, months: 6, includePurchase: true, plan: indiaExample };
  vi.mocked(savePlanAction).mockResolvedValue({ ok: true, value: { ...saved, machines: 10, revision: 3 } });
  render(<ProfitPlanner initial={[saved]} currentMonth={saved.month} />);
  expect(screen.getByLabelText("Include outright purchase")).toBeChecked();
  await user.click(screen.getByRole("button", { name: "10 machines" }));
  await user.click(screen.getByRole("button", { name: "Save P/L" }));
  expect(savePlanAction).toHaveBeenCalledWith({ ...saved, machines: 10 });
  expect(await screen.findByRole("link", { name: "View Company Revenue" }))
    .toHaveAttribute("href", "?app=vending-revenue&currency=INR&month=2027-01");
});
