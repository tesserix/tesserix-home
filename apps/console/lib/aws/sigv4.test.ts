import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const creds = vi.hoisted(() => ({
  value: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret", sessionToken: "role-session" } as {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  },
}));
vi.mock("@aws-sdk/credential-provider-node", () => ({
  defaultProvider: () => async () => creds.value,
}));

const { signedHeaders, sigv4Enabled } = await import("./sigv4");

const URL_ = "https://abc.lambda-url.ap-south-1.on.aws/v1/tickets?limit=5";

beforeEach(() => vi.stubEnv("AWS_REGION", "ap-south-1"));
afterEach(() => vi.unstubAllEnvs());

describe("signedHeaders", () => {
  it("signs for lambda in AWS_REGION with the role's session token and body hash", async () => {
    const body = JSON.stringify({ status: "resolved" });
    const h = await signedHeaders(URL_, "PATCH", { "x-operator-token": "op-access" }, body);

    expect(h.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/ap-south-1\/lambda\/aws4_request, SignedHeaders=[^,]*x-operator-token[^,]*, Signature=[0-9a-f]{64}$/,
    );
    expect(h["x-amz-date"]).toMatch(/^\d{8}T\d{6}Z$/);
    expect(h["x-amz-security-token"]).toBe("role-session");
    expect(h["x-amz-content-sha256"]).toBe(createHash("sha256").update(body).digest("hex"));
    expect(h["x-operator-token"]).toBe("op-access");
    expect(h.authorization).toContain("x-amz-content-sha256");
  });

  it("omits the security token when the credentials have none", async () => {
    creds.value = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" };
    const h = await signedHeaders(URL_, "GET", {}, undefined);
    expect(h["x-amz-security-token"]).toBeUndefined();
    expect(h["x-amz-content-sha256"]).toBe(createHash("sha256").update("").digest("hex"));
  });

  it("refuses to sign without AWS_REGION", async () => {
    vi.stubEnv("AWS_REGION", "");
    await expect(signedHeaders(URL_, "GET", {}, undefined)).rejects.toThrow(/AWS_REGION/);
  });
});

describe("sigv4Enabled", () => {
  it("is on only for exactly 'true'", () => {
    vi.stubEnv("PLATFORM_API_SIGV4", "true");
    expect(sigv4Enabled()).toBe(true);
    vi.stubEnv("PLATFORM_API_SIGV4", "1");
    expect(sigv4Enabled()).toBe(false);
  });
});
