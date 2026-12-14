import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { CrmToolLinks } from "./crm-tool-links";

describe("CrmToolLinks", () => {
  it("offers do-not-contact but not import to a CRM editor", () => {
    render(<CrmToolLinks canImport={false} />);
    expect(screen.getByRole("link", { name: "Do-not-contact" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Import leads" })).toBeNull();
  });

  it("offers both to someone who can import", () => {
    render(<CrmToolLinks canImport />);
    expect(screen.getByRole("link", { name: "Do-not-contact" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Import leads" })).toBeTruthy();
  });
});
