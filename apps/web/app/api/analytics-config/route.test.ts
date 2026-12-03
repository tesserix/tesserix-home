import { afterEach, describe, expect, it } from "vitest";
import { GET, dynamic } from "./route";

const KEYS = ["POSTHOG_KEY", "POSTHOG_HOST"] as const;

afterEach(() => {
  for (const key of KEYS) delete process.env[key];
});

describe("GET /api/analytics-config", () => {
  it("is excluded from the static prerender so the pod env is read per request", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("returns the PostHog key and host from the runtime environment", async () => {
    process.env.POSTHOG_KEY = "phc_test";
    process.env.POSTHOG_HOST = "https://eu.i.posthog.com";
    await expect(GET().json()).resolves.toMatchObject({
      posthogKey: "phc_test",
      posthogHost: "https://eu.i.posthog.com",
    });
  });

  it("returns a null PostHog key when PostHog is not configured", async () => {
    await expect(GET().json()).resolves.toMatchObject({ posthogKey: null });
  });

  it("no longer serves OpenPanel config", async () => {
    await expect(GET().json()).resolves.not.toHaveProperty("clientId");
  });

  it("is never cached, so a key added after rollout is picked up", () => {
    expect(GET().headers.get("cache-control")).toContain("no-store");
  });
});
