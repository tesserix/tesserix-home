import { expect, it } from "vitest";
import { vendingIdentity } from "./vending-auth";

it("accepts only verified ID tokens for the two vending operators", () => {
  const claims = { token_use: "id", email_verified: true, sub: "abc", email: "samyak.rout@gmail.com" };
  expect(vendingIdentity(claims)).toBe("abc");
  expect(vendingIdentity({ ...claims, email: "sampurna.rout@gmail.com" })).toBe("abc");
  expect(vendingIdentity({ ...claims, email: "other@gmail.com" })).toBeNull();
  expect(vendingIdentity({ ...claims, email_verified: false })).toBeNull();
  expect(vendingIdentity({ ...claims, token_use: "access" })).toBeNull();
});
