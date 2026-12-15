import { describe, expect, it } from "vitest";
import { organisationNameFromEmail } from "./follow-up";

describe("organisationNameFromEmail", () => {
  it("uses the domain for a business address", () => {
    expect(organisationNameFromEmail("priya@acme.in")).toBe("acme.in");
  });

  it.each(["gmail.com", "yahoo.com", "outlook.com", "hotmail.com", "icloud.com", "proton.me", "rediffmail.com"])(
    "keeps the full address for free-mail %s",
    (domain) => {
      expect(organisationNameFromEmail(`sam@${domain}`)).toBe(`sam@${domain}`);
    },
  );

  it("is case-insensitive on the domain and keeps the address verbatim", () => {
    expect(organisationNameFromEmail("Sam@GMail.com")).toBe("Sam@GMail.com");
    expect(organisationNameFromEmail("a@ACME.in")).toBe("acme.in");
  });

  it("falls back to the input when there is no domain", () => {
    expect(organisationNameFromEmail("nonsense")).toBe("nonsense");
  });
});
