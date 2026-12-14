import { describe, expect, it } from "vitest";
import { presentedKey } from "./presented";

const h = (entries: Record<string, string>) => new Headers(entries);

describe("the key a connector request presents", () => {
  it("prefers the forwarded Authorization, which CloudFront's signing cannot overwrite", () => {
    expect(
      presentedKey(h({ "x-forwarded-authorization": "Bearer k1", authorization: "Bearer k2", "x-crm-key": "k3" })),
    ).toBe("k1");
  });

  it("falls back to Authorization (local dev), then x-crm-key", () => {
    expect(presentedKey(h({ authorization: "Bearer k2", "x-crm-key": "k3" }))).toBe("k2");
    expect(presentedKey(h({ "x-crm-key": " k3 " }))).toBe("k3");
  });

  it("ignores an Authorization that is not a Bearer (CloudFront's own SigV4 signature)", () => {
    expect(presentedKey(h({ authorization: "AWS4-HMAC-SHA256 Credential=AKIA/20261214/ap-south-1/lambda/aws4_request" }))).toBeNull();
    expect(presentedKey(h({ authorization: "AWS4-HMAC-SHA256 Credential=AKIA/20261214/ap-south-1/lambda/aws4_request", "x-crm-key": "k3" }))).toBe("k3");
  });

  it("returns null when nothing is presented", () => {
    expect(presentedKey(h({}))).toBeNull();
    expect(presentedKey(h({ "x-crm-key": "   " }))).toBeNull();
  });
});
