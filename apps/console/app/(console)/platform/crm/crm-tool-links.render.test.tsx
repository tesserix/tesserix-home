import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { CrmToolLinks } from "./crm-tool-links";

describe("CrmToolLinks", () => {
  it("offers nothing to a CRM editor", () => {
    const { container } = render(<CrmToolLinks canImport={false} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("offers Import to someone who can import", () => {
    render(<CrmToolLinks canImport />);
    expect(screen.getByRole("link", { name: "Import" })).toHaveAttribute("href", "/platform/crm-import");
    // Do-not-contact is a CRM tab now, not a header link.
    expect(screen.queryByRole("link", { name: "Do-not-contact" })).toBeNull();
  });
});
