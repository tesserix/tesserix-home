// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { TenantLink } from "./tenant-link";

describe("TenantLink", () => {
  it("links a mark8ly tenant to the mark8ly tenants surface, searched by id", () => {
    render(<TenantLink productId="mark8ly" tenantId="tenant-7" />);

    const link = screen.getByRole("link");
    expect(link.getAttribute("href")).toMatch(/^\/mark8ly\/tenants/);
    expect(link.getAttribute("href")).toBe("/mark8ly/tenants?q=tenant-7");
    expect(link.getAttribute("href")).not.toMatch(/^\/admin\//);
  });

  it("url-encodes the tenant id in the search query", () => {
    render(<TenantLink productId="mark8ly" tenantId="a b&c" />);
    expect(screen.getByRole("link").getAttribute("href")).toBe(
      "/mark8ly/tenants?q=a%20b%26c",
    );
  });

  it("renders the tenant as plain text for a source with no tenant surface", () => {
    render(<TenantLink productId="unknown-product" tenantId="tenant-7" />);
    expect(screen.getByText("tenant-7")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("says so when the ticket carries no tenant", () => {
    // parseTicketDetail coerces a missing tenant_id to "", so this is a real
    // payload shape, not a defensive branch.
    render(<TenantLink productId="mark8ly" tenantId="" />);
    expect(screen.getByText("No tenant")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
  });
});
