import { expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { RequestTable } from "./request-table";

it("explains an empty queue after a successful read", () => {
  render(<RequestTable environment="development" rows={[]} total={0} emptyMessage="No development requests yet." />);
  expect(screen.getByText("No development requests yet.")).toBeInTheDocument();
});
