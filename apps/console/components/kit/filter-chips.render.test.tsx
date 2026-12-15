import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FilterDescriptor } from "./filter-bar";
import { FilterChips } from "./filter-chips";

const DESCRIPTORS: FilterDescriptor[] = [
  { key: "account", label: "Account", type: "select", options: [{ value: "838547582458", label: "prod" }] },
  { key: "q", label: "Search", type: "search" },
];

describe("FilterChips", () => {
  it("shows one chip per active filter, with the option's label, and removes it", async () => {
    const onRemove = vi.fn();
    render(<FilterChips descriptors={DESCRIPTORS} values={{ account: "838547582458", q: "flowers" }} onRemove={onRemove} />);
    expect(screen.getByText("Account: prod")).toBeInTheDocument();
    expect(screen.getByText("Search: flowers")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Remove Account: prod" }));
    expect(onRemove).toHaveBeenCalledWith("account");
  });

  it("renders nothing when no filter is active", () => {
    const { container } = render(<FilterChips descriptors={DESCRIPTORS} values={{}} onRemove={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });
});
