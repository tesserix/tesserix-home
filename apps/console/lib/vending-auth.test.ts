import { expect, it } from "vitest";
import { vendingIdentity } from "./vending-auth";

it("accepts only verified ID tokens for the approved vending operators", () => {
  const claims = { identities: [{ providerName: "Google" }], token_use: "id", email_verified: true, sub: "abc", email: "samyak.rout@gmail.com" };
  expect(vendingIdentity(claims)).toBe("abc");
  expect(vendingIdentity({ ...claims, identities: undefined })).toBeNull();
  expect(vendingIdentity({ ...claims, identities: [{ providerName: "Other" }] })).toBeNull();
  expect(vendingIdentity({ ...claims, email: "sampurnarout@gmail.com" })).toBe("abc");
  expect(vendingIdentity({ ...claims, email: "Sampurnarout@gmail.com" })).toBe("abc");
  expect(vendingIdentity({ ...claims, email: "sampurna.rout@gmail.com" })).toBeNull();
  expect(vendingIdentity({ ...claims, email: "Subratkrout@gmail.com" })).toBe("abc");
  expect(vendingIdentity({ ...claims, email: "subratkrout@gmail.com", email_verified: false })).toBeNull();
  expect(vendingIdentity({ ...claims, email: "other@gmail.com" })).toBeNull();
  expect(vendingIdentity({ ...claims, email_verified: false })).toBeNull();
  expect(vendingIdentity({ ...claims, token_use: "access" })).toBeNull();
});
