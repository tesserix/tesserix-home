import { expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { Login } from "./login";

it("offers only Google for vending operators and lets them retry a failed login", () => {
  render(<Login google failed />);
  expect(screen.getByRole("link", { name: "Continue with Google" })).toHaveAttribute(
    "href", "https://questionnaire.tesserix.app/auth/vending-machine-checklist/callback?start=1",
  );
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("Google");
});
