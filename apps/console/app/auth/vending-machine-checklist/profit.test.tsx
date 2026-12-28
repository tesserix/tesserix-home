import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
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
