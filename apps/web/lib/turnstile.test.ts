import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: log }));

import { verifyTurnstile } from "./turnstile";

const fetchMock = vi.fn();
const verdict = (body: Record<string, unknown>) =>
  fetchMock.mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }));
const OK = { success: true, hostname: "site.example", action: "contact" };

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("TURNSTILE_SECRET_KEY", "ts-secret");
  vi.stubEnv("SITE_ORIGIN", "https://site.example");
  Object.values(log).forEach((f) => f.mockReset());
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const sentForm = () => new URLSearchParams(String(fetchMock.mock.calls[0][1].body));

describe("verifyTurnstile", () => {
  it("posts secret, token and the CloudFront viewer IP to siteverify and accepts a matching verdict", async () => {
    verdict(OK);
    const headers = new Headers({ "cloudfront-viewer-address": "2001:db8::1:51234", "x-forwarded-for": "9.9.9.9" });
    expect(await verifyTurnstile("tok", "contact", headers)).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(Object.fromEntries(sentForm())).toEqual({ secret: "ts-secret", response: "tok", remoteip: "2001:db8::1" });
  });

  it("falls back to the first x-forwarded-for address", async () => {
    verdict(OK);
    await verifyTurnstile("tok", "contact", new Headers({ "x-forwarded-for": "1.2.3.4, 10.0.0.1" }));
    expect(sentForm().get("remoteip")).toBe("1.2.3.4");
  });

  it.each([
    ["unsuccessful", { ...OK, success: false, "error-codes": ["invalid-input-response"] }],
    ["for another hostname", { ...OK, hostname: "evil.example" }],
    ["for another action", { ...OK, action: "waitlist" }],
  ])("refuses a verdict that is %s", async (_, body) => {
    verdict(body);
    expect(await verifyTurnstile("tok", "contact", new Headers())).toBe(false);
  });

  it("refuses a missing token without calling Cloudflare", async () => {
    expect(await verifyTurnstile(undefined, "contact", new Headers())).toBe(false);
    expect(await verifyTurnstile("", "contact", new Headers())).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed when Cloudflare is unreachable, and never logs the token or secret", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    expect(await verifyTurnstile("tok-SECRETISH", "contact", new Headers())).toBe(false);
    const logged = JSON.stringify([...log.warn.mock.calls, ...log.error.mock.calls]);
    expect(logged).not.toContain("tok-SECRETISH");
    expect(logged).not.toContain("ts-secret");
  });

  it("skips verification without a secret outside platform-api mode (GKE, local)", async () => {
    vi.stubEnv("TURNSTILE_SECRET_KEY", "");
    expect(await verifyTurnstile(undefined, "contact", new Headers())).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses without a secret in platform-api mode", async () => {
    vi.stubEnv("TURNSTILE_SECRET_KEY", "");
    vi.stubEnv("SITE_WRITES", "platform-api");
    expect(await verifyTurnstile("tok", "contact", new Headers())).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
