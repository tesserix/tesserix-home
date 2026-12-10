import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { unsubscribe } = vi.hoisted(() => ({ unsubscribe: vi.fn() }));
vi.mock("@/lib/db/product-waitlist", () => ({ unsubscribeByToken: unsubscribe }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@aws-sdk/credential-provider-node", () => ({
  defaultProvider: () => async () => ({ accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" }),
}));

import { NextRequest } from "next/server";
import { GET } from "./route";

const PLATFORM = "https://abc.lambda-url.ap-south-1.on.aws";
const TOKEN = "0b6f8a52-1d2e-4c3b-9a8f-7e6d5c4b3a21";
const fetchMock = vi.fn();
const get = (query: string) => GET(new NextRequest(`http://site.test/api/waitlist/unsubscribe${query}`));

beforeEach(() => {
  unsubscribe.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("GET /api/waitlist/unsubscribe", () => {
  it("uses the database when SITE_WRITES is unset", async () => {
    unsubscribe.mockResolvedValue(true);
    expect((await get(`?token=${TOKEN}`)).status).toBe(200);
    expect(unsubscribe).toHaveBeenCalledWith(TOKEN);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe("SITE_WRITES=platform-api", () => {
    beforeEach(() => {
      vi.stubEnv("SITE_WRITES", "platform-api");
      vi.stubEnv("PLATFORM_API_ORIGIN", PLATFORM);
      vi.stubEnv("AWS_REGION", "ap-south-1");
    });

    it("proxies the token, signed, and renders the site's own page for the outcome", async () => {
      fetchMock.mockResolvedValue(new Response("<html>ok</html>", { status: 200 }));
      const res = await get(`?token=${TOKEN}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("You're unsubscribed");
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(`${PLATFORM}/v1/site/waitlist/unsubscribe?token=${TOKEN}`);
      expect(init.method).toBe("GET");
      expect(init.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
      expect(unsubscribe).not.toHaveBeenCalled();
    });

    it("encodes the token into the query", async () => {
      fetchMock.mockResolvedValue(new Response("", { status: 404 }));
      await get("?token=a%26b%3Dc");
      expect(fetchMock.mock.calls[0][0]).toBe(`${PLATFORM}/v1/site/waitlist/unsubscribe?token=a%26b%3Dc`);
    });

    it("an unknown token is the 404 page", async () => {
      fetchMock.mockResolvedValue(new Response("", { status: 404 }));
      const res = await get(`?token=${TOKEN}`);
      expect(res.status).toBe(404);
      expect(await res.text()).toContain("Nothing to unsubscribe");
    });

    it.each([
      ["a 5xx", () => fetchMock.mockResolvedValue(new Response("", { status: 500 }))],
      ["a 403", () => fetchMock.mockResolvedValue(new Response("", { status: 403 }))],
      ["a network failure", () => fetchMock.mockRejectedValue(new TypeError("fetch failed"))],
    ])("%s is the 500 page", async (_, arrange) => {
      arrange();
      const res = await get(`?token=${TOKEN}`);
      expect(res.status).toBe(500);
      expect(await res.text()).toContain("Something went wrong");
    });

    it("a missing token is the 400 page without calling platform-api", async () => {
      expect((await get("")).status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
