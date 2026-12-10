import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/lib/db/tesserix", () => ({ tesserixQuery: query }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@aws-sdk/credential-provider-node", () => ({
  defaultProvider: () => async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" }),
}));

import { issueFormStamp } from "@/lib/form-guard";
import { POST } from "./route";

const PLATFORM = "https://abc.lambda-url.ap-south-1.on.aws";
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const fetchMock = vi.fn();
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

let turnstile: Record<string, unknown>;
let platform: () => Promise<Response>;

const VALID = { firstName: "Ada", lastName: "Lovelace", email: "Ada@Example.com", message: "Hello" };
const post = (body: unknown, headers: Record<string, string> = {}) =>
  POST(
    new Request("http://site.test/api/contact", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }) as never,
  );
const guarded = (extra: Record<string, unknown> = {}) => ({
  ...VALID,
  hp_field_x: "",
  formStamp: issueFormStamp(Date.now() - 10_000),
  turnstileToken: "tok",
  ...extra,
});
const platformCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith(PLATFORM));

beforeEach(() => {
  query.mockReset().mockResolvedValue({ rows: [] });
  fetchMock.mockReset().mockImplementation(async (url: string) =>
    url === SITEVERIFY ? json(200, turnstile) : platform(),
  );
  vi.stubGlobal("fetch", fetchMock);
  turnstile = { success: true, hostname: "site.example", action: "contact" };
  platform = async () => json(201, { success: true, data: { recorded: true, duplicate: false } });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("POST /api/contact, SITE_WRITES unset (GKE)", () => {
  it("writes the lead to the database as today and calls nothing else", async () => {
    const res = await post(VALID);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("INSERT INTO leads"), [
      "ada@example.com",
      "Ada Lovelace",
      null,
      "[contact-form] Hello",
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns the existing 400 and 500 bodies", async () => {
    expect(await (await post({ ...VALID, firstName: "" })).json()).toEqual({ error: "First name is required" });
    query.mockRejectedValue(new Error("db down"));
    const res = await post(VALID);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to process contact request" });
  });
});

describe("POST /api/contact, SITE_WRITES=platform-api (AWS)", () => {
  beforeEach(() => {
    vi.stubEnv("SITE_WRITES", "platform-api");
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM);
    vi.stubEnv("AWS_REGION", "ap-south-1");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "ts-secret");
    vi.stubEnv("SITE_FORM_SECRET", "form-secret");
    vi.stubEnv("SITE_ORIGIN", "https://site.example");
  });

  it("verifies Turnstile, then posts the parsed form, signed, to /v1/site/contact", async () => {
    const res = await post(guarded(), { "cloudfront-viewer-address": "1.2.3.4:443" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(fetchMock.mock.calls[0][0]).toBe(SITEVERIFY);
    const [[url, init]] = platformCalls();
    expect(url).toBe(`${PLATFORM}/v1/site/contact`);
    expect(JSON.parse(init.body)).toEqual({
      firstName: "Ada",
      lastName: "Lovelace",
      email: "ada@example.com",
      company: "",
      interest: "",
      message: "Hello",
    });
    expect(init.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(query).not.toHaveBeenCalled();
  });

  it("ignores a client-supplied Idempotency-Key and sends its own", async () => {
    await post(guarded({ "Idempotency-Key": "client" }), { "idempotency-key": "client-chosen" });
    const key = platformCalls()[0][1].headers["idempotency-key"];
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    expect(key).not.toBe("client-chosen");
  });

  it.each([
    ["missing", { turnstileToken: undefined }],
    ["rejected", {}],
  ])("a %s Turnstile token is a 400 and platform-api is not called", async (name, extra) => {
    if (name === "rejected") turnstile = { success: false, "error-codes": ["invalid-input-response"] };
    const res = await post(guarded(extra));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: expect.any(String) });
    expect(platformCalls()).toHaveLength(0);
  });

  it("fails closed when TURNSTILE_SECRET_KEY is unset", async () => {
    vi.stubEnv("TURNSTILE_SECRET_KEY", "");
    expect((await post(guarded())).status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["the honeypot is filled", () => ({ hp_field_x: "https://spam.example" })],
    ["the form was filled in under 3 s", () => ({ formStamp: issueFormStamp(Date.now() - 500) })],
  ])("answers the normal success body when %s, calling nothing", async (_, extra) => {
    const res = await post(guarded(extra()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("maps a platform-api 400 to the site's 400 body", async () => {
    platform = async () => json(400, { success: false, error: { code: "bad_request", message: "Valid email is required" } });
    const res = await post(guarded());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Valid email is required" });
  });

  it("maps a platform-api 5xx to the site's 500 body", async () => {
    platform = async () => json(502, { success: false });
    const res = await post(guarded());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Failed to process contact request" });
  });

  it("still refuses invalid input itself, before spending the Turnstile token", async () => {
    const res = await post(guarded({ message: "" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Message is required" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
