import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ProductOverviewTabs } from "./overview-tabs";

describe("ProductOverviewTabs", () => {
  it("links Overview and Signups", () => {
    render(<ProductOverviewTabs product="mark8ly" active="overview" />);
    expect(screen.getAllByRole("link")).toHaveLength(2);
    expect(screen.getByRole("link", { name: "Overview" }).getAttribute("href")).toBe("/mark8ly");
    expect(screen.getByRole("link", { name: "Signups" }).getAttribute("href")).toBe(
      "/mark8ly/signups",
    );
  });

  it.each([
    ["overview", "Overview", "Signups"],
    ["signups", "Signups", "Overview"],
  ] as const)("marks only the %s tab current", (active, current, other) => {
    render(<ProductOverviewTabs product="mark8ly" active={active} />);
    expect(screen.getByRole("link", { name: current }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: other }).getAttribute("aria-current")).toBeNull();
  });
});
