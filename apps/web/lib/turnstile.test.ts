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

const sentForm = (call = 0) => new URLSearchParams(String(fetchMock.mock.calls[call][1].body));
const outcome = async (r: Response | null) => (r ? { status: r.status, error: (await r.json()).error as string } : null);
const HUMAN = /verify you're human/;
const LATER = /couldn't check your request right now/;

describe("verifyTurnstile", () => {
  it("posts secret, token and the CloudFront viewer IP to siteverify and accepts a matching verdict", async () => {
    verdict(OK);
    const headers = new Headers({ "cloudfront-viewer-address": "2001:db8::1:51234", "x-forwarded-for": "9.9.9.9" });
    expect(await verifyTurnstile("tok", "contact", headers)).toBeNull();
    expect(fetchMock.mock.calls[0][0]).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(Object.fromEntries(sentForm())).toEqual({
      secret: "ts-secret",
      response: "tok",
      remoteip: "2001:db8::1",
      idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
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
  ])("refuses a verdict that is %s as a failed human check", async (_, body) => {
    verdict(body);
    expect(await outcome(await verifyTurnstile("tok", "contact", new Headers()))).toEqual({ status: 400, error: expect.stringMatching(HUMAN) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses a missing token without calling Cloudflare", async () => {
    expect((await verifyTurnstile(undefined, "contact", new Headers()))?.status).toBe(400);
    expect((await verifyTurnstile("", "contact", new Headers()))?.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["a network error", () => fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"))],
    ["internal-error", () => fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: false, "error-codes": ["internal-error"] })))],
  ])("retries once after %s with the same idempotency_key, and passes on the retry", async (_, firstFails) => {
    firstFails();
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(OK)));
    expect(await verifyTurnstile("tok", "contact", new Headers())).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sentForm(1).get("idempotency_key")).toBe(sentForm(0).get("idempotency_key"));
  });

  it("fails closed with an honest try-later message when the retry fails too", async () => {
    verdict({ success: false, "error-codes": ["internal-error"] });
    expect(await outcome(await verifyTurnstile("tok", "contact", new Headers()))).toEqual({ status: 503, error: expect.stringMatching(LATER) });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails closed when Cloudflare is unreachable, and never logs the token or secret", async () => {
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));
    expect(await outcome(await verifyTurnstile("tok-SECRETISH", "contact", new Headers()))).toEqual({ status: 503, error: expect.stringMatching(LATER) });
    const logged = JSON.stringify([...log.warn.mock.calls, ...log.error.mock.calls]);
    expect(logged).not.toContain("tok-SECRETISH");
    expect(logged).not.toContain("ts-secret");
  });

  it("skips verification without a secret outside platform-api mode (GKE, local)", async () => {
    vi.stubEnv("TURNSTILE_SECRET_KEY", "");
    expect(await verifyTurnstile(undefined, "contact", new Headers())).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses without a secret in platform-api mode", async () => {
    vi.stubEnv("TURNSTILE_SECRET_KEY", "");
    vi.stubEnv("SITE_WRITES", "platform-api");
    expect((await verifyTurnstile("tok", "contact", new Headers()))?.status).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
