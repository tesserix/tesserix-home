import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fallbackProducts } from "@/lib/cms/fallback/products";

const { subscribe, getProducts } = vi.hoisted(() => ({ subscribe: vi.fn(), getProducts: vi.fn() }));
vi.mock("@/lib/db/product-waitlist", () => ({ subscribeToWaitlist: subscribe }));
vi.mock("@/lib/cms/products", async (importOriginal) => ({ ...(await importOriginal<object>()), getProducts }));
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
let platform: () => Promise<Response>;

const post = (body: unknown) =>
  POST(new Request("http://site.test/api/waitlist", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) as never);
const platformCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith(PLATFORM));

beforeEach(() => {
  subscribe.mockReset().mockResolvedValue(undefined);
  getProducts.mockReset().mockResolvedValue({
    ...fallbackProducts,
    newthing: { ...fallbackProducts.kora, slug: "newthing", title: "New Thing" },
  });
  fetchMock.mockReset().mockImplementation(async (url: string) =>
    url === SITEVERIFY ? json(200, { success: true, hostname: "site.example", action: "waitlist" }) : platform(),
  );
  vi.stubGlobal("fetch", fetchMock);
  platform = async () => json(201, { success: true, data: { recorded: true, duplicate: false } });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("POST /api/waitlist", () => {
  it("accepts a product the CMS publishes even when the static fallback does not know it", async () => {
    const res = await post({ productSlug: "newthing", email: "a@b.co" });
    expect(res.status).toBe(200);
    expect(subscribe).toHaveBeenCalledWith(expect.objectContaining({ productSlug: "newthing" }));
  });

  it("rejects a slug that is only an Object.prototype member", async () => {
    expect((await post({ productSlug: "constructor", email: "a@b.co" })).status).toBe(404);
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("rejects a slug no product has", async () => {
    expect((await post({ productSlug: "nope", email: "a@b.co" })).status).toBe(404);
    expect(subscribe).not.toHaveBeenCalled();
  });
});

describe("POST /api/waitlist, SITE_WRITES=platform-api", () => {
  beforeEach(() => {
    vi.stubEnv("SITE_WRITES", "platform-api");
    vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM);
    vi.stubEnv("AWS_REGION", "ap-south-1");
    vi.stubEnv("TURNSTILE_SECRET_KEY", "ts-secret");
    vi.stubEnv("SITE_FORM_SECRET", "form-secret");
    vi.stubEnv("SITE_ORIGIN", "https://site.example");
  });
  const guarded = (extra: Record<string, unknown> = {}) => ({
    productSlug: "newthing",
    email: "A@B.co",
    hp_field_x: "",
    formStamp: issueFormStamp(Date.now() - 10_000),
    turnstileToken: "tok",
    ...extra,
  });

  it("posts the signup, signed, to /v1/site/waitlist, omitting absent optional fields", async () => {
    const res = await post(guarded());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    const [[url, init]] = platformCalls();
    expect(url).toBe(`${PLATFORM}/v1/site/waitlist`);
    expect(JSON.parse(init.body)).toEqual({ productSlug: "newthing", email: "a@b.co", name: "" });
    expect(init.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(subscribe).not.toHaveBeenCalled();
  });

  it("keeps the CMS product check: an unknown product is 404 and nothing is called", async () => {
    expect((await post(guarded({ productSlug: "nope" }))).status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("an invalid Turnstile token is a 400 and platform-api is not called", async () => {
    fetchMock.mockImplementation(async () => json(200, { success: false }));
    expect((await post(guarded())).status).toBe(400);
    expect(platformCalls()).toHaveLength(0);
  });

  it("a filled honeypot answers success and calls nothing", async () => {
    const res = await post(guarded({ hp_field_x: "x" }));
    expect(await res.json()).toEqual({ success: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps platform-api failure to the existing 500 body", async () => {
    platform = async () => {
      throw new TypeError("fetch failed");
    };
    const res = await post(guarded());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Could not add you to the list. Please try again." });
  });
});
