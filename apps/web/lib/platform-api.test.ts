import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@aws-sdk/credential-provider-node", () => ({
  defaultProvider: () => async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret", sessionToken: "site-role" }),
}));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { platformApiFetch, submitToPlatformApi } from "./platform-api";

const ORIGIN = "https://abc.lambda-url.ap-south-1.on.aws";
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("PLATFORM_API_ORIGIN", `${ORIGIN}/`);
  vi.stubEnv("AWS_REGION", "ap-south-1");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const envelope = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe("platformApiFetch", () => {
  it("signs a POST for lambda with a fresh Idempotency-Key and no operator token", async () => {
    fetchMock.mockResolvedValue(envelope(201, { success: true }));
    await platformApiFetch("POST", "/v1/site/contact", { a: 1 });
    await platformApiFetch("POST", "/v1/site/contact", { a: 1 });

    const [url, init] = fetchMock.mock.calls[0];
    const h = init.headers as Record<string, string>;
    expect(url).toBe(`${ORIGIN}/v1/site/contact`);
    expect(init.body).toBe('{"a":1}');
    expect(h.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/ap-south-1\/lambda\/aws4_request, SignedHeaders=[^,]*idempotency-key/);
    expect(h["x-amz-security-token"]).toBe("site-role");
    expect(h["x-amz-content-sha256"]).toBe(createHash("sha256").update('{"a":1}').digest("hex"));
    expect(h["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(h["x-operator-token"]).toBeUndefined();
    const second = fetchMock.mock.calls[1][1].headers as Record<string, string>;
    expect(second["idempotency-key"]).not.toBe(h["idempotency-key"]);
  });

  it("refuses without PLATFORM_API_ORIGIN", async () => {
    vi.stubEnv("PLATFORM_API_ORIGIN", "");
    await expect(platformApiFetch("GET", "/v1/x")).rejects.toThrow(/PLATFORM_API_ORIGIN/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("submitToPlatformApi", () => {
  const submit = async () => {
    const res = await submitToPlatformApi("/v1/site/contact", { a: 1 }, "Failed to process contact request", "[Contact]");
    return { status: res.status, body: await res.json() };
  };

  it("maps the 201 envelope (recorded or not) to {success:true}", async () => {
    fetchMock.mockResolvedValue(envelope(201, { success: true, data: { recorded: true, duplicate: false } }));
    expect(await submit()).toEqual({ status: 200, body: { success: true } });
  });

  it("maps a 400 envelope to the site's 400 body", async () => {
    fetchMock.mockResolvedValue(envelope(400, { success: false, error: { code: "bad_request", message: "Valid email is required" } }));
    expect(await submit()).toEqual({ status: 400, body: { error: "Valid email is required" } });
  });

  it.each([
    ["a 5xx", () => fetchMock.mockResolvedValue(envelope(503, { success: false }))],
    ["a 403 (misconfigured role)", () => fetchMock.mockResolvedValue(envelope(403, { success: false }))],
    ["a network failure", () => fetchMock.mockRejectedValue(new TypeError("fetch failed"))],
  ])("maps %s to the site's 500 body", async (_, arrange) => {
    arrange();
    expect(await submit()).toEqual({ status: 500, body: { error: "Failed to process contact request" } });
  });
});
