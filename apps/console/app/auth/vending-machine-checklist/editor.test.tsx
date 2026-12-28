import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { emptyItem } from "@/lib/vending";
import { saveAction, submitSurvey } from "./actions";
import { ChecklistEditor } from "./editor";
import { SurveyForm } from "./survey";

vi.mock("./actions", () => ({ saveAction: vi.fn(), submitSurvey: vi.fn() }));

const site = {
  id: "ace121d4-f255-44f9-a2df-53471b6db8ad", revision: 1,
  customer: "Green Gym", site: "Reception",
  items: { access: { ...emptyItem, owner: "Mai", status: "Done" as const,
    signedBy: "Mai and Pat", signedOn: "2026-12-02", notes: "Ref A42" } },
};

it("retains the signed agreement when a distributor update is saved from another section", async () => {
  const user = userEvent.setup();
  vi.mocked(saveAction).mockImplementation(async value => ({ ok: true, value: { ...value, revision: 2 } }));
  render(<ChecklistEditor initial={[site]} />);
  expect(screen.getByRole("combobox", { name: /customer site/i })).toBeVisible();
  await user.click(screen.getByRole("button", { name: /^Distributors/ }));
  await user.click(screen.getByRole("button", { name: /Approve the primary distributor/ }));
  await user.type(screen.getByLabelText("Responsible person"), "Alex");
  await user.click(screen.getByRole("combobox", { name: "Status" }));
  await user.click(await screen.findByRole("option", { name: "Blocked" }));
  await user.click(screen.getByRole("button", { name: /^Warehouse and storage/ }));
  await user.click(screen.getByRole("button", { name: /New site/ }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await user.click(screen.getByRole("button", { name: "Save checklist" }));
  await waitFor(() => expect(saveAction).toHaveBeenCalledWith(expect.objectContaining({
    items: { ...site.items, distributor: { ...emptyItem, status: "Blocked", owner: "Alex" } },
  })));
});

it("saves selected survey products and clears the custom controls for the next interview", async () => {
  const user = userEvent.setup();
  vi.mocked(submitSurvey).mockResolvedValue({ ok: true, message: "Response recorded." });
  render(<SurveyForm form="vending-customers" />);
  await user.type(screen.getByLabelText("Customer site"), "Gym");
  await user.click(screen.getByRole("checkbox", { name: "Water" }));
  await user.click(screen.getByRole("combobox", { name: "First choice" }));
  await user.click(await screen.findByRole("option", { name: "Water" }));
  await user.type(screen.getByLabelText(/Maximum price/), "3 AUD");
  await user.click(screen.getByRole("combobox", { name: /How often/ }));
  await user.click(await screen.findByRole("option", { name: "Daily" }));
  await user.click(screen.getByRole("button", { name: "Record response" }));
  expect(submitSurvey).toHaveBeenCalledWith(expect.objectContaining({ products: ["Water"], choice: "Water", frequency: "Daily" }));
  expect(screen.getByRole("checkbox", { name: "Water" })).not.toBeChecked();
});

it("handles no purchase without requiring a price or retaining a previous favourite", async () => {
  const user = userEvent.setup();
  vi.mocked(submitSurvey).mockResolvedValue({ ok: true, message: "Response recorded." });
  render(<SurveyForm form="vending-customers" />);
  await user.type(screen.getByLabelText("Customer site"), "Gym");
  await user.click(screen.getByRole("checkbox", { name: "Water" }));
  await user.click(screen.getByRole("checkbox", { name: "None" }));
  expect(screen.getByRole("checkbox", { name: "Water" })).not.toBeChecked();
  await user.click(screen.getByRole("button", { name: "Record response" }));
  expect(submitSurvey).toHaveBeenCalledWith(expect.objectContaining({
    products: ["None"], choice: "None", frequency: "Never", price: "Not applicable",
  }));
});

it("opens a preorder from the section picker and lets an operator clear an ETA", async () => {
  const user = userEvent.setup();
  render(<ChecklistEditor initial={[{ ...site, items: { stockOrder: { ...emptyItem, eta: "2027-01-04" } } }]} />);
  await user.click(screen.getByRole("combobox", { name: "Checklist section" }));
  await user.click(await screen.findByRole("option", { name: "Preorders" }));
  await user.click(screen.getByRole("button", { name: /Place the opening stock preorder/ }));
  await user.click(screen.getByRole("button", { name: "Clear ETA" }));
  expect(screen.queryByText(/Due 2027-01-04/)).toBeNull();
  expect(screen.getByRole("button", { name: /Select eta/i })).toBeVisible();
});
