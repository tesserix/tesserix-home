import { expect, it, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { parseRequestDetail } from "@/lib/onboarding-requests";
import { changeRequestStatus } from "./actions";
import { RequestPanel } from "./[id]/request-panel";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("./actions", () => ({ changeRequestStatus: vi.fn(async () => ({ ok: true })), getDownloadLink: vi.fn() }));
const detail = parseRequestDetail({ id: "request", tenant_id: "tenant", store_name: "Demo", store_slug: "demo", country_code: "AU", status: "requested" });
const staff = [{ email: "me@example.test", name: "Sam" }, { email: "lee@example.test", name: "Lee" }];

it("defaults to the signed-in responder, searches by email and submits only a selection with the note", async () => {
  render(<RequestPanel detail={detail} environment="production" canRespond staff={staff} />);
  const picker = screen.getByRole("combobox", { name: "Assignee" });
  expect(picker).toHaveValue("Sam (you)");
  fireEvent.focus(picker);
  fireEvent.change(picker, { target: { value: "unknown" } });
  expect(screen.getByText(/No matching/)).toBeInTheDocument();
  fireEvent.change(picker, { target: { value: "lee@" } });
  fireEvent.keyDown(picker, { key: "Enter" });
  fireEvent.change(screen.getByLabelText("Internal note"), { target: { value: "Checked" } });
  expect(screen.getByText("7 / 2,000")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Accept request" }));
  await waitFor(() => expect(changeRequestStatus).toHaveBeenCalledWith("production", "request", "in_progress", "Checked", "lee@example.test"));
});

it("preserves existing assignments and notes when read-only", () => {
  render(<RequestPanel detail={{ ...detail, assignee: "former@example.test", staffNote: "Handoff" }} environment="production" canRespond={false} />);
  expect(screen.getByText("former@example.test")).toBeInTheDocument();
  expect(screen.getByText("Handoff")).toBeInTheDocument();
  expect(screen.queryByRole("combobox")).toBeNull();
});
